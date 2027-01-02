import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import { createDefaultGraphLocalState, type PerGraphLocalState } from '../../src/config/local-config';
import {
  evaluateSourceSchemaReadiness,
  type SourceSchemaReadinessMap,
} from '../../src/config/validator';
import {
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  TAG_SPECS,
} from '../../src/domain/schema-specs';
import type {
  GraphSchemaCatalog,
  SnapshotPropertySchema,
  SnapshotTagSchema,
  SourceId,
  SourceLifecycleState,
  UserFacingError,
} from '../../src/domain/types';
import { createInitialLegacySchemaCleanupSessionState } from '../../src/migration/legacy-schema-audit';
import { createInitialZoteroMigrationSessionState } from '../../src/migration/legacy-zotero-domain';
import type {
  ControllerListener,
  ControllerSnapshot,
  FolioController,
  OpenImportPickerResult,
} from '../../src/runtime/folio-controller';
import {
  SOURCE_IMPORT_COMMAND_SPECS,
  mountDynamicImportSlashCommands,
} from '../../src/ui/slash-commands';

function makeError(message: string): UserFacingError {
  return {
    code: 'CONFIG_INVALID',
    descriptor: { kind: 'raw', detail: message },
    recoverable: true,
    occurredAt: '2027-01-01T00:00:00.000Z',
  };
}

function makeCatalog(options?: {
  readonly includeShared?: boolean;
  readonly includeReadwise?: boolean;
  readonly includeZotero?: boolean;
  readonly sharedTagMissing?: boolean;
}): GraphSchemaCatalog {
  const includeShared = options?.includeShared ?? true;
  const includeReadwise = options?.includeReadwise ?? true;
  const includeZotero = options?.includeZotero ?? true;

  const propertiesByIdent = new Map<string, SnapshotPropertySchema>();
  const tagsByIdent = new Map<string, SnapshotTagSchema>();
  let entityId = 1;

  const addProp = (
    ident: string,
    title: string,
    type: SnapshotPropertySchema['type'],
    cardinality: SnapshotPropertySchema['cardinality'],
  ) => {
    propertiesByIdent.set(ident, {
      entityId: entityId++,
      uuid: `prop-${entityId}`,
      ident,
      title,
      type,
      cardinality,
      classes: [],
    });
  };

  if (includeShared) {
    for (const spec of Object.values(INTERNAL_PROPS)) {
      addProp(spec.ident, spec.key, spec.type, spec.cardinality);
    }
    for (const key of [
      'title',
      'author',
      'source-url',
      'publication',
      'summary',
      'published-date',
      'saved-at',
      'doi',
      'isbn',
      'citation-key',
      'folio-sources',
    ] as const) {
      const target = DEFAULT_PROP_TARGETS[key];
      addProp(target.ident, target.displayName, target.type, target.cardinality);
    }
    for (const [slot, spec] of Object.entries(TAG_SPECS)) {
      if (options?.sharedTagMissing && slot === 'reference') {
        continue;
      }
      tagsByIdent.set(spec.defaultIdent, {
        entityId: entityId++,
        uuid: `tag-${entityId}`,
        ident: spec.defaultIdent,
        title: spec.defaultName,
        extendsIdents: [],
        propertyIdents: [],
      });
    }
  }

  if (includeReadwise) {
    for (const key of ['tags', 'reader-url'] as const) {
      const target = DEFAULT_PROP_TARGETS[key];
      addProp(target.ident, target.displayName, target.type, target.cardinality);
    }
  }

  if (includeZotero) {
    for (const key of ['tags', 'collections', 'zotero-url'] as const) {
      const target = DEFAULT_PROP_TARGETS[key];
      addProp(target.ident, target.displayName, target.type, target.cardinality);
    }
  }

  return { propertiesByIdent, tagsByIdent };
}

function deriveReadiness(
  graphConfig: GraphSharedConfigV3 | null,
  schemaCatalog: GraphSchemaCatalog | null,
): SourceSchemaReadinessMap {
  return {
    'readwise-reader': evaluateSourceSchemaReadiness(
      'readwise-reader',
      graphConfig,
      schemaCatalog,
    ),
    zotero: evaluateSourceSchemaReadiness('zotero', graphConfig, schemaCatalog),
  };
}

function makeLocalState(overrides?: {
  readonly readwiseEnabled?: boolean;
  readonly readwiseToken?: string;
  readonly zoteroEnabled?: boolean;
  readonly zoteroApiKey?: string;
}): PerGraphLocalState {
  const base = createDefaultGraphLocalState();
  return {
    sources: {
      'readwise-reader': {
        ...base.sources['readwise-reader'],
        enabled: overrides?.readwiseEnabled ?? true,
        accessToken: overrides?.readwiseToken ?? 'rw_token_valid',
      },
      zotero: {
        ...base.sources.zotero,
        enabled: overrides?.zoteroEnabled ?? true,
        apiKey: overrides?.zoteroApiKey ?? 'zot_key_valid',
      },
    },
  };
}

function makeEmptyCatalogView() {
  return {
    freshness: { kind: 'empty' as const },
    entries: [],
    includesPureFeed: false,
    lastSyncedAt: null,
  };
}

function makeSnapshot(overrides?: {
  readonly graph?: ControllerSnapshot['graph'];
  readonly sources?: Partial<Record<SourceId, SourceLifecycleState>>;
  readonly graphConfig?: GraphSharedConfigV3 | null;
  readonly configPageUuid?: string | null;
  readonly localState?: PerGraphLocalState | null;
  readonly schemaCatalog?: GraphSchemaCatalog | null;
}): ControllerSnapshot {
  const graphConfig =
    overrides && 'graphConfig' in overrides
      ? (overrides.graphConfig ?? null)
      : createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
  const schemaCatalog =
    overrides && 'schemaCatalog' in overrides
      ? (overrides.schemaCatalog ?? null)
      : makeCatalog();
  const localState =
    overrides && 'localState' in overrides
      ? (overrides.localState ?? null)
      : makeLocalState();
  const configPageUuid =
    overrides && 'configPageUuid' in overrides
      ? (overrides.configPageUuid ?? null)
      : 'cfg-page-1';

  return {
    graph: overrides?.graph ?? {
      status: 'ready',
      graphKey: 'graph-u5',
      configPageUuid: 'cfg-page-1',
    },
    sources: {
      'readwise-reader': overrides?.sources?.['readwise-reader'] ?? {
        status: 'idle',
        nextPollAt: null,
        lastReport: null,
      },
      zotero: overrides?.sources?.zotero ?? {
        status: 'idle',
        nextPollAt: null,
        lastReport: null,
      },
    },
    locale: 'en',
    graphConfig,
    configPageUuid,
    localState,
    schemaCatalog,
    sourceSchemaReadiness: deriveReadiness(graphConfig, schemaCatalog),
    catalogs: {
      'readwise-reader': makeEmptyCatalogView(),
      zotero: makeEmptyCatalogView(),
    },
    uiSurface: { kind: 'closed' },
    activeMainOp: null,
    zoteroMigration: createInitialZoteroMigrationSessionState(),
    legacySchemaCleanup: createInitialLegacySchemaCleanupSessionState(),
  };
}

function createMockHarness(initial: ControllerSnapshot) {
  let snapshot = initial;
  const listeners = new Set<ControllerListener>();
  const activeCommands = new Map<
    string,
    (event?: { uuid?: string }) => Promise<void> | void
  >();
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  const unregisterSpies = new Map<string, ReturnType<typeof vi.fn>>();
  const showMsg = vi.fn(async () => undefined);
  const openImportPicker = vi.fn<
    (sourceId: SourceId, eventUuid?: string) => Promise<OpenImportPickerResult>
  >(async () => ({ ok: true }));
  const openSettingsPanel = vi.fn();

  const sdk = {
    Editor: {
      registerSlashCommand: vi.fn(
        (
          command: string,
          handler: (event?: { uuid?: string }) => Promise<void> | void,
        ) => {
          registerCalls.push(command);
          activeCommands.set(command, handler);
          const unregister = vi.fn(() => {
            unregisterCalls.push(command);
            activeCommands.delete(command);
          });
          unregisterSpies.set(command, unregister);
          return unregister;
        },
      ),
    },
    UI: {
      showMsg,
    },
  } as unknown as ILSPluginUser;

  const controller = {
    getSnapshot: () => snapshot,
    subscribe: (listener: ControllerListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openImportPicker,
    openSettingsPanel,
  } as unknown as FolioController;

  const emit = (next: ControllerSnapshot) => {
    snapshot = next;
    for (const listener of Array.from(listeners)) {
      listener(snapshot);
    }
  };

  return {
    sdk,
    controller,
    activeCommands,
    registerCalls,
    unregisterCalls,
    unregisterSpies,
    showMsg,
    openImportPicker,
    openSettingsPanel,
    emit,
    listenerCount: () => listeners.size,
  };
}

describe('mountDynamicImportSlashCommands', () => {
  it('exposes command specs for readwise-reader and zotero', () => {
    expect(SOURCE_IMPORT_COMMAND_SPECS).toEqual([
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
    ]);
  });

  it('keeps commands unregistered across uninitialized, unsupported_graph, booting, invalid_config, disabled, and empty token states', () => {
    const cases: ControllerSnapshot[] = [
      makeSnapshot({
        graph: { status: 'uninitialized', graphKey: 'g1', lastError: null },
        graphConfig: null,
        configPageUuid: null,
        schemaCatalog: null,
      }),
      makeSnapshot({
        graph: {
          status: 'unsupported_graph',
          graphKey: 'g1',
          reason: 'not_db_graph',
        },
        graphConfig: null,
        configPageUuid: null,
        schemaCatalog: null,
      }),
      makeSnapshot({
        graph: { status: 'booting', graphKey: null },
        graphConfig: null,
        configPageUuid: null,
        schemaCatalog: null,
      }),
      makeSnapshot({
        graph: {
          status: 'invalid_config',
          graphKey: 'g1',
          configPageUuid: 'cfg-page-1',
          error: makeError('Shared schema missing'),
        },
        schemaCatalog: makeCatalog({ sharedTagMissing: true }),
      }),
      makeSnapshot({
        localState: makeLocalState({ readwiseEnabled: false, zoteroEnabled: false }),
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'disabled',
            lastError: null,
          },
          zotero: {
            status: 'disconnected',
            reason: 'disabled',
            lastError: null,
          },
        },
      }),
      makeSnapshot({
        localState: makeLocalState({ readwiseToken: '   ', zoteroApiKey: '' }),
      }),
    ];

    for (const snapshot of cases) {
      const harness = createMockHarness(snapshot);
      const dispose = mountDynamicImportSlashCommands({
        sdk: harness.sdk,
        controller: harness.controller,
        hasSourceAdapter: () => true,
      });
      expect(harness.activeCommands.size).toBe(0);
      expect(harness.registerCalls).toEqual([]);
      dispose();
    }
  });

  it('registers only the active source when only one source is available or adapter exists', () => {
    const harness = createMockHarness(
      makeSnapshot({
        schemaCatalog: makeCatalog({ includeReadwise: true, includeZotero: false }),
        localState: makeLocalState({ readwiseEnabled: true, zoteroEnabled: false }),
        sources: {
          zotero: {
            status: 'disconnected',
            reason: 'schema_uninitialized',
            lastError: null,
          },
        },
      }),
    );

    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from readwise']);
    dispose();

    const missingAdapterHarness = createMockHarness(makeSnapshot());
    const disposeMissing = mountDynamicImportSlashCommands({
      sdk: missingAdapterHarness.sdk,
      controller: missingAdapterHarness.controller,
      hasSourceAdapter: (sourceId) => sourceId === 'zotero',
    });

    expect(Array.from(missingAdapterHarness.activeCommands.keys())).toEqual([
      'import from zotero',
    ]);
    disposeMissing();
  });

  it('keeps commands registered with zero churn during syncing, queued, and importing transitions', () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(harness.registerCalls).toEqual(['import from readwise', 'import from zotero']);
    expect(harness.unregisterCalls).toEqual([]);

    harness.emit(
      makeSnapshot({
        sources: {
          'readwise-reader': {
            status: 'queued',
            trigger: 'manual',
            lastReport: null,
          },
          zotero: {
            status: 'syncing',
            run: {
              runId: 'run-1',
              trigger: 'manual',
              phase: 'fetching_remote',
              startedAt: '2027-01-01T00:00:00.000Z',
              processedDocs: 1,
              totalDocs: 5,
              cancellable: true,
            },
            lastReport: null,
          },
        },
      }),
    );

    harness.emit(
      makeSnapshot({
        sources: {
          'readwise-reader': {
            status: 'importing',
            activeImport: {
              importId: 'imp-1',
              remoteDocId: 'doc-1',
              title: 'Essay',
              phase: 'writing_graph',
              startedAt: '2027-01-01T00:00:00.000Z',
            },
            lastReport: null,
          },
          zotero: {
            status: 'idle',
            nextPollAt: null,
            lastReport: null,
          },
        },
      }),
    );

    expect(harness.registerCalls).toEqual(['import from readwise', 'import from zotero']);
    expect(harness.unregisterCalls).toEqual([]);
    expect(harness.activeCommands.size).toBe(2);
    dispose();
  });

  it('unregisters only the affected source on disable, token_invalidated, empty/invalid key save, and single-source schema invalidation', () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(harness.activeCommands.size).toBe(2);

    // Disable readwise
    harness.emit(
      makeSnapshot({
        localState: makeLocalState({ readwiseEnabled: false, zoteroEnabled: true }),
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'disabled',
            lastError: null,
          },
        },
      }),
    );
    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from zotero']);

    // Re-enable readwise, then invalidate token
    harness.emit(makeSnapshot());
    expect(harness.activeCommands.size).toBe(2);

    harness.emit(
      makeSnapshot({
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'token_invalidated',
            lastError: makeError('401 Unauthorized'),
          },
        },
      }),
    );
    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from zotero']);

    // Empty token save for zotero
    harness.emit(
      makeSnapshot({
        localState: makeLocalState({ readwiseToken: 'rw_ok', zoteroApiKey: '  ' }),
      }),
    );
    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from readwise']);

    // Single-source schema invalid for readwise while zotero stays healthy
    harness.emit(
      makeSnapshot({
        schemaCatalog: makeCatalog({ includeReadwise: false, includeZotero: true }),
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'schema_uninitialized',
            lastError: makeError('Readwise schema missing'),
          },
        },
      }),
    );
    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from zotero']);

    dispose();
  });

  it('unregisters all commands when shared schema becomes invalid and re-registers on recovery', () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(harness.activeCommands.size).toBe(2);

    harness.emit(
      makeSnapshot({
        graph: {
          status: 'invalid_config',
          graphKey: 'graph-u5',
          configPageUuid: 'cfg-page-1',
          error: makeError('Reference tag missing'),
        },
        schemaCatalog: makeCatalog({ sharedTagMissing: true }),
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'shared_schema_paused',
            lastError: null,
          },
          zotero: {
            status: 'disconnected',
            reason: 'shared_schema_paused',
            lastError: null,
          },
        },
      }),
    );

    expect(harness.activeCommands.size).toBe(0);

    harness.emit(makeSnapshot());
    expect(Array.from(harness.activeCommands.keys()).sort()).toEqual([
      'import from readwise',
      'import from zotero',
    ]);
    expect(harness.registerCalls).toEqual([
      'import from readwise',
      'import from zotero',
      'import from readwise',
      'import from zotero',
    ]);
    dispose();
  });

  it('immediately unregisters on graph switch booting and re-registers according to the new graph', () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(harness.activeCommands.size).toBe(2);

    harness.emit(
      makeSnapshot({
        graph: { status: 'booting', graphKey: 'graph-b' },
        graphConfig: null,
        configPageUuid: null,
        schemaCatalog: null,
        localState: null,
      }),
    );
    expect(harness.activeCommands.size).toBe(0);

    harness.emit(
      makeSnapshot({
        graph: {
          status: 'ready',
          graphKey: 'graph-b',
          configPageUuid: 'cfg-page-b',
        },
        configPageUuid: 'cfg-page-b',
        schemaCatalog: makeCatalog({ includeReadwise: false, includeZotero: true }),
        localState: makeLocalState({ readwiseEnabled: false, zoteroEnabled: true }),
        sources: {
          'readwise-reader': {
            status: 'disconnected',
            reason: 'schema_uninitialized',
            lastError: null,
          },
        },
      }),
    );
    expect(Array.from(harness.activeCommands.keys())).toEqual(['import from zotero']);
    dispose();
  });

  it('cleans up all commands on dispose, prevents re-registration afterward, and survives non-function/throwing unregister', () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    expect(harness.listenerCount()).toBe(1);
    harness.unregisterSpies.get('import from readwise')?.mockImplementationOnce(() => {
      throw new Error('host already torn down');
    });

    dispose();
    expect(harness.listenerCount()).toBe(0);
    expect(harness.unregisterSpies.get('import from readwise')).toHaveBeenCalledTimes(1);
    expect(harness.unregisterSpies.get('import from zotero')).toHaveBeenCalledTimes(1);
    expect(harness.activeCommands.has('import from zotero')).toBe(false);

    // Calling dispose again is a no-op
    dispose();
    expect(harness.unregisterSpies.get('import from zotero')).toHaveBeenCalledTimes(1);

    // Subsequent snapshot updates must not re-register
    harness.emit(makeSnapshot());
    expect(harness.registerCalls).toEqual(['import from readwise', 'import from zotero']);

    // Non-function return from registerSlashCommand is handled cleanly
    const noUnregSdk = {
      Editor: {
        registerSlashCommand: vi.fn(() => false as const),
      },
    } as unknown as ILSPluginUser;
    const disposeNoUnreg = mountDynamicImportSlashCommands({
      sdk: noUnregSdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });
    expect(() => disposeNoUnreg()).not.toThrow();
  });

  it('shows warning toast and opens the expected settings tab as defensive race fallback', async () => {
    const harness = createMockHarness(makeSnapshot());
    const dispose = mountDynamicImportSlashCommands({
      sdk: harness.sdk,
      controller: harness.controller,
      hasSourceAdapter: () => true,
    });

    const rwHandler = harness.activeCommands.get('import from readwise')!;
    const zotHandler = harness.activeCommands.get('import from zotero')!;

    harness.openImportPicker.mockResolvedValueOnce({
      ok: false,
      reason: 'not_initialized',
      descriptor: { code: 'SCHEMA_UNINITIALIZED' } as never,
      message: 'Please initialize schema',
    });
    await rwHandler({ uuid: 'blk-1' });
    expect(harness.openImportPicker).toHaveBeenLastCalledWith('readwise-reader', 'blk-1');
    expect(harness.showMsg).toHaveBeenLastCalledWith('Please initialize schema', 'warning');
    expect(harness.openSettingsPanel).toHaveBeenLastCalledWith('schema');

    harness.openImportPicker.mockResolvedValueOnce({
      ok: false,
      reason: 'invalid_config',
      descriptor: { code: 'CONFIG_INVALID' } as never,
      message: 'Invalid shared config',
    });
    await zotHandler({ uuid: 'blk-2' });
    expect(harness.openSettingsPanel).toHaveBeenLastCalledWith('schema');

    for (const reason of [
      'token_invalidated',
      'disabled',
      'source_schema_invalid',
    ] as const) {
      harness.openImportPicker.mockResolvedValueOnce({
        ok: false,
        reason,
        descriptor: { code: 'CONFIG_INVALID' } as never,
        message: `Fallback ${reason}`,
      });
      await zotHandler({ uuid: `blk-${reason}` });
      expect(harness.showMsg).toHaveBeenLastCalledWith(`Fallback ${reason}`, 'warning');
      expect(harness.openSettingsPanel).toHaveBeenLastCalledWith('zotero');
    }

    dispose();
  });
});
