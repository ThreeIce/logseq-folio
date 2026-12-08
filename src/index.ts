import '@logseq/libs';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { redactError } from './dev/redact';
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

  if (typeof sdk.Editor?.registerSlashCommand === 'function') {
    sdk.Editor.registerSlashCommand('import from readwise', async (event) => {
      const result = await controller.openImportPicker(
        typeof event?.uuid === 'string' ? event.uuid : undefined,
      );
      if (!result.ok) {
        if (typeof sdk.UI?.showMsg === 'function') {
          await Promise.resolve(sdk.UI.showMsg(result.message, 'warning')).catch(() => undefined);
        }
        if (result.reason === 'token_invalidated' || result.reason === 'not_initialized') {
          controller.openSettingsPanel('readwise');
        } else if (result.reason === 'invalid_config') {
          controller.openSettingsPanel('sync');
        }
      }
    });
  }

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
    sdk.App.registerCommandPalette(
      {
        key: 'logseq-folio-dev-v2-probe',
        label: 'Logseq Folio [Dev]: Run v2 Import Contract Probe',
      },
      async () => {
        const { runV2ImportContractProbe } = await import('./dev/smoke-probe');
        await runV2ImportContractProbe(sdk);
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
  console.error('[logseq-folio] plugin bootstrap failed:', redactError(error));
});
