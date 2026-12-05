import '@logseq/libs';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';

export interface PluginInitResult {
  isDbGraph: boolean;
  devProbeRegistered: boolean;
}

export async function initializePlugin(sdk: ILSPluginUser = logseq): Promise<PluginInitResult> {
  const isDbGraph = Boolean(await sdk.App.checkCurrentIsDbGraph());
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

  return { isDbGraph, devProbeRegistered };
}

export function bootstrapPlugin(sdk: ILSPluginUser | undefined = globalThis.logseq): Promise<void> | undefined {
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
