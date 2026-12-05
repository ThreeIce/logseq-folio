import '@logseq/libs';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { PluginController, type ControllerSnapshot } from './runtime/controller';
import { mountPluginUI } from './ui/bridge';

export interface PluginInitResult {
  readonly isDbGraph: boolean;
  readonly devProbeRegistered: boolean;
  readonly controller: PluginController;
  readonly snapshot: ControllerSnapshot;
}

let activeController: PluginController | null = null;
let activeUiDispose: (() => void) | null = null;

export function getActiveController(): PluginController | null {
  return activeController;
}

export async function initializePlugin(sdk: ILSPluginUser = logseq): Promise<PluginInitResult> {
  if (activeUiDispose) {
    activeUiDispose();
    activeUiDispose = null;
  }
  if (activeController) {
    activeController.dispose();
  }

  const controller = new PluginController({ sdk });
  activeController = controller;
  const disposeUi = mountPluginUI(sdk, controller);
  activeUiDispose = disposeUi;

  sdk.App.registerCommandPalette(
    {
      key: 'logseq-folio-sync-now',
      label: 'Logseq Folio: Sync Now',
    },
    async () => {
      await controller.triggerSync('manual');
    },
  );

  let devProbeRegistered = false;
  if (import.meta.env.DEV || import.meta.env.VITE_FOLIO_DEV_PROBE === 'true') {
    sdk.App.registerCommandPalette(
      {
        key: 'logseq-folio-dev-smoke-probe',
        label: 'Logseq Folio [Dev]: Run Phase-0 Smoke Probe',
      },
      async () => {
        const { runPhase0SmokeProbe } = await import('./dev/smoke-probe');
        await runPhase0SmokeProbe(sdk);
      },
    );
    devProbeRegistered = true;
  }

  const offGraphChanged =
    typeof sdk.App.onCurrentGraphChanged === 'function'
      ? sdk.App.onCurrentGraphChanged(() => {
          void controller.handleGraphChanged();
        })
      : undefined;

  if (typeof sdk.beforeunload === 'function') {
    sdk.beforeunload(async () => {
      if (typeof offGraphChanged === 'function') {
        offGraphChanged();
      }
      disposeUi();
      if (activeUiDispose === disposeUi) {
        activeUiDispose = null;
      }
      controller.dispose();
      if (activeController === controller) {
        activeController = null;
      }
    });
  }

  const snapshot = await controller.boot();
  const isDbGraph = snapshot.lifecycle.status !== 'unsupported_graph';

  return { isDbGraph, devProbeRegistered, controller, snapshot };
}

export function bootstrapPlugin(
  sdk: ILSPluginUser | undefined = globalThis.logseq,
): Promise<void> | undefined {
  if (!sdk || typeof sdk.ready !== 'function') {
    return undefined;
  }
  return sdk.ready(() => {
    void initializePlugin(sdk);
  });
}

void bootstrapPlugin()?.catch((error: unknown) => {
  console.error('[logseq-folio] plugin bootstrap failed:', error);
});
