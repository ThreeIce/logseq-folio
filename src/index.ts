import '@logseq/libs';
import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { makeDefaultCatalogStorage } from './catalog/storage';
import { redactError } from './dev/redact';
import { SOURCE_IDS } from './domain/types';
import { getMessages } from './i18n/dictionary';
import {
  createPluginController,
  type ControllerSnapshot,
  type FolioController,
} from './runtime/folio-controller';
import { createReadwiseSourceAdapter } from './sources/readwise/adapter';
import { createReadwiseCatalogDriver } from './sources/readwise/catalog-driver';
import { ReaderHttpClient } from './sources/readwise/http-client';
import { createSourceRegistry } from './sources/registry';
import { createZoteroSourceAdapter } from './sources/zotero/adapter';
import { createZoteroCatalogDriver } from './sources/zotero/catalog-driver';
import { ZoteroHttpClient } from './sources/zotero/http-client';
import { mountPluginUI, registerLocalizedCommandPalette } from './ui/bridge';

export interface PluginInitResult {
  readonly isDbGraph: boolean;
  readonly devProbeRegistered: boolean;
  readonly controller: FolioController;
  readonly snapshot: ControllerSnapshot;
}

let activeController: FolioController | null = null;
let activeUiDispose: (() => void) | null = null;

export function getActiveController(): FolioController | null {
  return activeController;
}

export async function initializePlugin(sdk: ILSPluginUser = logseq): Promise<PluginInitResult> {
  if (activeUiDispose) {
    activeUiDispose();
    activeUiDispose = null;
  }
  if (activeController) {
    await activeController.dispose();
  }

  const catalogStorage = makeDefaultCatalogStorage();
  const configuredReadwiseBaseUrl =
    import.meta.env.DEV || import.meta.env.VITE_FOLIO_DEV_PROBE === 'true'
      ? (import.meta.env.VITE_FOLIO_READWISE_BASE_URL as string | undefined)?.trim()
      : undefined;
  const readerClient = new ReaderHttpClient(
    configuredReadwiseBaseUrl ? { baseUrl: configuredReadwiseBaseUrl } : undefined,
  );
  const catalogDriver = createReadwiseCatalogDriver(readerClient, catalogStorage);
  const readwiseAdapter = createReadwiseSourceAdapter(readerClient, {
    catalog: catalogDriver,
  });
  const configuredZoteroBaseUrl =
    import.meta.env.DEV || import.meta.env.VITE_FOLIO_DEV_PROBE === 'true'
      ? (import.meta.env.VITE_FOLIO_ZOTERO_BASE_URL as string | undefined)?.trim()
      : undefined;
  const zoteroClient = new ZoteroHttpClient(
    configuredZoteroBaseUrl ? { baseUrl: configuredZoteroBaseUrl } : undefined,
  );
  const zoteroCatalogDriver = createZoteroCatalogDriver(zoteroClient, catalogStorage);
  const zoteroAdapter = createZoteroSourceAdapter(zoteroClient, {
    catalog: zoteroCatalogDriver,
  });
  const sourceRegistry = createSourceRegistry([readwiseAdapter, zoteroAdapter]);

  const controller = createPluginController({
    sdk,
    sourceRegistry,
    catalogStorageShape: catalogStorage,
  });
  activeController = controller;
  const disposeUi = mountPluginUI(sdk, controller);
  const disposeSyncCommand = registerLocalizedCommandPalette(
    sdk,
    controller,
    'logseq-folio-sync-now',
    (locale) => getMessages(locale).commands.syncNow,
    async () => {
      const current = controller.getSnapshot();
      for (const sourceId of SOURCE_IDS) {
        if (current.sources[sourceId].status !== 'disconnected') {
          await controller.triggerSync(sourceId, 'manual');
        }
      }
    },
  );
  const disposeAllUi = () => {
    disposeSyncCommand();
    disposeUi();
  };
  activeUiDispose = disposeAllUi;

  if (typeof sdk.Editor?.registerSlashCommand === 'function') {
    const registerImportSlashCommand = (
      command: string,
      sourceId: 'readwise-reader' | 'zotero',
      settingsTab: 'readwise' | 'zotero',
    ) => {
      sdk.Editor.registerSlashCommand(command, async (event) => {
        const result = await controller.openImportPicker(
          sourceId,
          typeof event?.uuid === 'string' ? event.uuid : undefined,
        );
        if (!result.ok) {
          if (typeof sdk.UI?.showMsg === 'function') {
            await Promise.resolve(sdk.UI.showMsg(result.message, 'warning')).catch(() => undefined);
          }
          if (result.reason === 'not_initialized' || result.reason === 'invalid_config') {
            controller.openSettingsPanel('schema');
          } else if (
            result.reason === 'token_invalidated' ||
            result.reason === 'disabled' ||
            result.reason === 'source_schema_invalid'
          ) {
            controller.openSettingsPanel(settingsTab);
          }
        }
      });
    };
    registerImportSlashCommand('import from readwise', 'readwise-reader', 'readwise');
    registerImportSlashCommand('import from zotero', 'zotero', 'zotero');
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
    sdk.App.registerCommandPalette(
      {
        key: 'logseq-folio-dev-v4-namespace-probe',
        label: 'Logseq Folio [Dev]: Run v4 Namespace Probe',
      },
      async () => {
        const { runV4NamespaceProbe } = await import('./dev/smoke-probe');
        await runV4NamespaceProbe(sdk);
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
      disposeAllUi();
      if (activeUiDispose === disposeAllUi) {
        activeUiDispose = null;
      }
      await controller.dispose();
      if (activeController === controller) {
        activeController = null;
      }
    });
  }

  const snapshot = await controller.boot();
  const isDbGraph = snapshot.graph.status !== 'unsupported_graph';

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
