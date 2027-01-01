import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as Scope from 'effect/Scope';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { createInitialCatalogState, projectCatalogView } from '../catalog/catalog-reducer';
import type { CatalogSnapshotView } from '../catalog/types';
import type { GraphSharedConfigV3 } from '../config/graph-config';
import type { PerGraphLocalState } from '../config/local-config';
import {
  evaluateSharedSchemaReadiness,
  evaluateSourceSchemaReadiness,
  type SourceSchemaReadinessMap,
} from '../config/validator';
import { redactText } from '../dev/redact';
import {
  SOURCE_IDS,
  type GraphLifecycleState,
  type GraphSchemaCatalog,
  type SourceId,
  type SourceLifecycleState,
  type UserFacingError,
} from '../domain/types';
import { redactDescriptor, type ErrorDescriptor } from '../i18n/descriptors';
import { DEFAULT_LOCALE, resolveLocale, type SupportedLocale } from '../i18n/locale';
import type { CapturedEditorContext } from '../logseq/reference-inserter';
import {
  createInitialLegacySchemaCleanupSessionState,
  type LegacySchemaCleanupSessionState,
} from '../migration/legacy-schema-audit';
import {
  createInitialZoteroMigrationSessionState,
  type ZoteroMigrationSessionState,
} from '../migration/legacy-zotero-domain';
import {
  createInitialGraphLifecycleState,
  createInitialSourceLifecycleState,
  reduceGraphLifecycle,
  reduceSourceLifecycle,
  type GraphLifecycleEvent,
  type SourceLifecycleEvent,
} from './fsm';
import type { ActiveMainOperation } from './write-lane';

export type SettingsTabId = 'sync' | 'readwise' | 'zotero' | 'schema';

export type UiSurfaceState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'panel'; readonly initialTab: SettingsTabId }
  | {
      readonly kind: 'import_picker';
      readonly sourceId: SourceId;
      readonly editorContext: CapturedEditorContext | null;
    };

export interface ControllerSnapshot {
  readonly graph: GraphLifecycleState;
  readonly sources: Readonly<Record<SourceId, SourceLifecycleState>>;
  readonly locale: SupportedLocale;
  readonly graphConfig: GraphSharedConfigV3 | null;
  readonly configPageUuid: string | null;
  readonly localState: PerGraphLocalState | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly sharedSchemaReady?: boolean;
  readonly sourceSchemaReadiness: SourceSchemaReadinessMap;
  readonly catalogs: Readonly<Record<SourceId, CatalogSnapshotView>>;
  readonly uiSurface: UiSurfaceState;
  readonly activeMainOp: ActiveMainOperation | null;
  readonly zoteroMigration: ZoteroMigrationSessionState;
  readonly legacySchemaCleanup: LegacySchemaCleanupSessionState;
}

export type ControllerListener = (snapshot: ControllerSnapshot) => void;

export type GraphStatePatch = Partial<
  Pick<
    ControllerSnapshot,
    | 'graphConfig'
    | 'configPageUuid'
    | 'localState'
    | 'schemaCatalog'
    | 'catalogs'
    | 'uiSurface'
    | 'activeMainOp'
    | 'zoteroMigration'
    | 'legacySchemaCleanup'
  >
>;

export interface SessionStoreShape {
  readonly snapshotRef: SubscriptionRef.SubscriptionRef<ControllerSnapshot>;
  readonly getSnapshot: () => ControllerSnapshot;
  readonly subscribe: (listener: ControllerListener) => () => void;
  readonly dispatchGraph: (event: GraphLifecycleEvent) => ControllerSnapshot;
  readonly dispatchSource: (sourceId: SourceId, event: SourceLifecycleEvent) => ControllerSnapshot;
  readonly resetAllSources: () => ControllerSnapshot;
  readonly patch: (partial: GraphStatePatch) => ControllerSnapshot;
  readonly setUiSurface: (uiSurface: UiSurfaceState) => ControllerSnapshot;
  readonly setCatalogView: (sourceId: SourceId, catalog: CatalogSnapshotView) => ControllerSnapshot;
  readonly resetForBoot: (
    catalogs: Readonly<Record<SourceId, CatalogSnapshotView>>,
    isGraphChanged: boolean,
  ) => ControllerSnapshot;
  readonly refreshLocale: () => Effect.Effect<SupportedLocale>;
  readonly makeError: (
    code: string,
    descriptor: ErrorDescriptor,
    recoverable: boolean,
    nowMs: number,
    secrets?: readonly string[],
    rawDetail?: string,
  ) => UserFacingError;
  readonly dispose: () => void;
}

function createEmptyCatalogView(): CatalogSnapshotView {
  return projectCatalogView(createInitialCatalogState(false));
}

function createInitialSourcesMap(): Readonly<Record<SourceId, SourceLifecycleState>> {
  const map = {} as Record<SourceId, SourceLifecycleState>;
  for (const sourceId of SOURCE_IDS) {
    map[sourceId] = createInitialSourceLifecycleState();
  }
  return map;
}

function deriveSourceSchemaReadinessMap(
  graphConfig: GraphSharedConfigV3 | null,
  schemaCatalog: GraphSchemaCatalog | null,
): SourceSchemaReadinessMap {
  return {
    'readwise-reader': evaluateSourceSchemaReadiness('readwise-reader', graphConfig, schemaCatalog),
    zotero: evaluateSourceSchemaReadiness('zotero', graphConfig, schemaCatalog),
  };
}

export function createEmptyCatalogsMap(): Readonly<Record<SourceId, CatalogSnapshotView>> {
  const map = {} as Record<SourceId, CatalogSnapshotView>;
  for (const sourceId of SOURCE_IDS) {
    map[sourceId] = createEmptyCatalogView();
  }
  return map;
}

export function makeSessionStore(
  sdk: ILSPluginUser,
): Effect.Effect<SessionStoreShape, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const localeHandle = yield* FiberHandle.make<SupportedLocale, never>();
    const initialSnapshot: ControllerSnapshot = {
      graph: createInitialGraphLifecycleState(),
      sources: createInitialSourcesMap(),
      locale: DEFAULT_LOCALE,
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: null,
      sharedSchemaReady: false,
      sourceSchemaReadiness: deriveSourceSchemaReadinessMap(null, null),
      catalogs: createEmptyCatalogsMap(),
      uiSurface: { kind: 'closed' },
      activeMainOp: null,
      zoteroMigration: createInitialZoteroMigrationSessionState(),
      legacySchemaCleanup: createInitialLegacySchemaCleanupSessionState(),
    };

    const snapshotRef = yield* SubscriptionRef.make<ControllerSnapshot>(initialSnapshot);
    const listeners = new Set<ControllerListener>();
    let currentSnapshot = initialSnapshot;
    let disposed = false;

    const commit = (
      updater: (prev: ControllerSnapshot) => ControllerSnapshot,
    ): ControllerSnapshot => {
      if (disposed) {
        return currentSnapshot;
      }
      const rawNext = updater(currentSnapshot);
      const next =
        rawNext.graphConfig !== currentSnapshot.graphConfig ||
        rawNext.schemaCatalog !== currentSnapshot.schemaCatalog
          ? {
              ...rawNext,
              sharedSchemaReady:
                rawNext.graphConfig !== null && rawNext.schemaCatalog !== null
                  ? evaluateSharedSchemaReadiness(rawNext.graphConfig, rawNext.schemaCatalog).ready
                  : false,
              sourceSchemaReadiness: deriveSourceSchemaReadinessMap(
                rawNext.graphConfig,
                rawNext.schemaCatalog,
              ),
            }
          : rawNext;
      currentSnapshot = next;
      Effect.runSync(SubscriptionRef.set(snapshotRef, next));
      for (const listener of listeners) {
        listener(next);
      }
      return next;
    };

    const dispose = (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      listeners.clear();
      if (
        currentSnapshot.uiSurface.kind !== 'closed' ||
        currentSnapshot.activeMainOp !== null ||
        currentSnapshot.zoteroMigration.status === 'running' ||
        currentSnapshot.legacySchemaCleanup.status !== 'idle'
      ) {
        const closedSnapshot: ControllerSnapshot = {
          ...currentSnapshot,
          uiSurface: { kind: 'closed' },
          activeMainOp: null,
          zoteroMigration:
            currentSnapshot.zoteroMigration.status === 'running'
              ? {
                  ...currentSnapshot.zoteroMigration,
                  status: 'idle',
                  progress: null,
                }
              : currentSnapshot.zoteroMigration,
          legacySchemaCleanup:
            currentSnapshot.legacySchemaCleanup.status !== 'idle'
              ? {
                  ...currentSnapshot.legacySchemaCleanup,
                  status: 'idle',
                }
              : currentSnapshot.legacySchemaCleanup,
        };
        currentSnapshot = closedSnapshot;
        Effect.runSync(SubscriptionRef.set(snapshotRef, closedSnapshot));
      }
    };

    yield* Scope.addFinalizer(scope, Effect.sync(dispose));

    const getSnapshot = (): ControllerSnapshot => currentSnapshot;

    const subscribe = (listener: ControllerListener): (() => void) => {
      if (disposed) {
        return () => undefined;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };

    const dispatchGraph = (event: GraphLifecycleEvent): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        graph: reduceGraphLifecycle(prev.graph, event),
      }));

    const dispatchSource = (
      sourceId: SourceId,
      event: SourceLifecycleEvent,
    ): ControllerSnapshot =>
      commit((prev) => {
        const prevSource = prev.sources[sourceId];
        const nextSource = reduceSourceLifecycle(prevSource, event);
        if (nextSource === prevSource) {
          return prev;
        }
        return {
          ...prev,
          sources: {
            ...prev.sources,
            [sourceId]: nextSource,
          },
        };
      });

    const resetAllSources = (): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        sources: createInitialSourcesMap(),
      }));

    const patch = (partial: GraphStatePatch): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        ...partial,
      }));

    const setUiSurface = (uiSurface: UiSurfaceState): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        uiSurface,
      }));

    const setCatalogView = (
      sourceId: SourceId,
      catalog: CatalogSnapshotView,
    ): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        catalogs: {
          ...prev.catalogs,
          [sourceId]: catalog,
        },
      }));

    const resetForBoot = (
      catalogs: Readonly<Record<SourceId, CatalogSnapshotView>>,
      isGraphChanged: boolean,
    ): ControllerSnapshot => {
      const resetWith = (type: 'GRAPH_CHANGED' | 'BOOT_START') =>
        commit((prev) => ({
          ...prev,
          graph: reduceGraphLifecycle(prev.graph, { type, graphKey: null }),
          sources: createInitialSourcesMap(),
          graphConfig: null,
          configPageUuid: null,
          localState: null,
          schemaCatalog: null,
          catalogs,
          uiSurface: { kind: 'closed' },
          activeMainOp: null,
          zoteroMigration: createInitialZoteroMigrationSessionState(),
          legacySchemaCleanup: createInitialLegacySchemaCleanupSessionState(),
        }));
      if (isGraphChanged) {
        resetWith('GRAPH_CHANGED');
      }
      return resetWith('BOOT_START');
    };

    const refreshLocale = (): Effect.Effect<SupportedLocale> =>
      Effect.gen(function* () {
        if (disposed || typeof sdk.App?.getUserConfigs !== 'function') {
          return currentSnapshot.locale;
        }
        const fiber = yield* FiberHandle.run(
          localeHandle,
          Effect.gen(function* () {
            const configs = yield* Effect.tryPromise(() =>
              Promise.resolve(sdk.App.getUserConfigs()),
            ).pipe(Effect.catch(() => Effect.succeed(undefined)));
            if (!disposed && configs !== undefined) {
              const nextLocale = resolveLocale(configs?.preferredLanguage);
              if (nextLocale !== currentSnapshot.locale) {
                commit((prev) => ({ ...prev, locale: nextLocale }));
              }
            }
            return currentSnapshot.locale;
          }),
        );
        const exit = yield* Fiber.await(fiber);
        return Exit.isSuccess(exit) ? exit.value : currentSnapshot.locale;
      });

    const makeError = (
      code: string,
      descriptor: ErrorDescriptor,
      recoverable: boolean,
      nowMs: number,
      secrets: readonly string[] = [],
      rawDetail?: string,
    ): UserFacingError => ({
      code,
      descriptor: redactDescriptor(descriptor, secrets),
      ...(rawDetail !== undefined ? { rawDetail: redactText(rawDetail, secrets) } : {}),
      recoverable,
      occurredAt: new Date(nowMs).toISOString(),
    });

    return {
      snapshotRef,
      getSnapshot,
      subscribe,
      dispatchGraph,
      dispatchSource,
      resetAllSources,
      patch,
      setUiSurface,
      setCatalogView,
      resetForBoot,
      refreshLocale,
      makeError,
      dispose,
    };
  });
}
