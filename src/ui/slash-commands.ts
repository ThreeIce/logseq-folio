import type { CommandUnregister, ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import type { SourceId } from '../domain/types';
import type { FolioController } from '../runtime/folio-controller';
import { isSourceImportAvailable } from '../runtime/import-availability';
import type { ControllerSnapshot, SettingsTabId } from '../runtime/session-store';

export interface SourceImportCommandSpec {
  readonly sourceId: SourceId;
  readonly commandName: string;
  readonly settingsTab: Extract<SettingsTabId, 'readwise' | 'zotero'>;
}

export const SOURCE_IMPORT_COMMAND_SPECS: readonly SourceImportCommandSpec[] = [
  {
    sourceId: 'readwise-reader',
    commandName: 'import from readwise',
    settingsTab: 'readwise',
  },
  {
    sourceId: 'zotero',
    commandName: 'import from zotero',
    settingsTab: 'zotero',
  },
];

export interface MountDynamicImportSlashCommandsOptions {
  readonly sdk: ILSPluginUser;
  readonly controller: FolioController;
  readonly hasSourceAdapter: (sourceId: SourceId) => boolean;
}

export function mountDynamicImportSlashCommands(
  options: MountDynamicImportSlashCommandsOptions,
): () => void {
  const { sdk, controller, hasSourceAdapter } = options;
  if (typeof sdk.Editor?.registerSlashCommand !== 'function') {
    return () => undefined;
  }

  let disposed = false;
  const registered = new Map<SourceId, CommandUnregister | null>();

  const unregisterCommand = (sourceId: SourceId) => {
    if (!registered.has(sourceId)) {
      return;
    }
    const unregister = registered.get(sourceId);
    registered.delete(sourceId);
    if (typeof unregister === 'function') {
      try {
        unregister();
      } catch {
        return;
      }
    }
  };

  const createHandler =
    (spec: SourceImportCommandSpec) => async (event?: { uuid?: string }) => {
      const result = await controller.openImportPicker(
        spec.sourceId,
        typeof event?.uuid === 'string' ? event.uuid : undefined,
      );
      if (!result.ok) {
        if (typeof sdk.UI?.showMsg === 'function') {
          await Promise.resolve(sdk.UI.showMsg(result.message, 'warning')).catch(
            () => undefined,
          );
        }
        if (result.reason === 'not_initialized' || result.reason === 'invalid_config') {
          controller.openSettingsPanel('schema');
        } else if (
          result.reason === 'token_invalidated' ||
          result.reason === 'disabled' ||
          result.reason === 'source_schema_invalid'
        ) {
          controller.openSettingsPanel(spec.settingsTab);
        }
      }
    };

  const reconcile = (snapshot: ControllerSnapshot) => {
    if (disposed) {
      return;
    }
    for (const spec of SOURCE_IMPORT_COMMAND_SPECS) {
      const available = isSourceImportAvailable(
        snapshot,
        spec.sourceId,
        hasSourceAdapter(spec.sourceId),
      );
      const isRegistered = registered.has(spec.sourceId);
      if (available && !isRegistered) {
        const maybeUnregister = sdk.Editor.registerSlashCommand(
          spec.commandName,
          createHandler(spec),
        );
        if ((maybeUnregister as unknown) !== false) {
          registered.set(
            spec.sourceId,
            typeof maybeUnregister === 'function' ? maybeUnregister : null,
          );
        }
      } else if (!available && isRegistered) {
        unregisterCommand(spec.sourceId);
      }
    }
  };

  reconcile(controller.getSnapshot());
  const unsubscribe = controller.subscribe(reconcile);

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    unsubscribe();
    for (const sourceId of Array.from(registered.keys())) {
      unregisterCommand(sourceId);
    }
  };
}
