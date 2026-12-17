import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FiberHandle from 'effect/FiberHandle';
import * as Scope from 'effect/Scope';
import * as SubscriptionRef from 'effect/SubscriptionRef';
import { createInitialCatalogState, projectCatalogView } from '../catalog/catalog-reducer';
import type { CatalogSnapshotView } from '../catalog/types';
import type { GraphSharedConfigV2 } from '../config/graph-config';
import type { PerGraphLocalState } from '../config/local-config';
import type {
  GraphSchemaCatalog,
  PluginLifecycleState,
  SyncReport,
  UserFacingError,
} from '../domain/types';
import { redactDescriptor, type ErrorDescriptor } from '../i18n/descriptors';
import { DEFAULT_LOCALE, resolveLocale, type SupportedLocale } from '../i18n/locale';
import type { CapturedEditorContext } from '../logseq/reference-inserter';
import { redactText } from '../dev/redact';
import { createInitialLifecycleState, reduceLifecycleState, type LifecycleEvent } from './fsm';

export type SettingsTabId = 'sync' | 'readwise' | 'schema';

export type UiSurfaceState =
  | { readonly kind: 'closed' }
  | { readonly kind: 'panel'; readonly initialTab: SettingsTabId }
  | { readonly kind: 'import_picker'; readonly editorContext: CapturedEditorContext | null };

export interface ControllerSnapshot {
  readonly lifecycle: PluginLifecycleState;
  readonly locale: SupportedLocale;
  readonly graphKey: string | null;
  readonly graphConfig: GraphSharedConfigV2 | null;
  readonly configPageUuid: string | null;
  readonly localState: PerGraphLocalState | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly lastReport: SyncReport | null;
  readonly catalog: CatalogSnapshotView;
  readonly uiSurface: UiSurfaceState;
}

export type ControllerListener = (snapshot: ControllerSnapshot) => void;

export type GraphStatePatch = Partial<
  Pick<
    ControllerSnapshot,
    | 'graphKey'
    | 'graphConfig'
    | 'configPageUuid'
    | 'localState'
    | 'schemaCatalog'
    | 'catalog'
    | 'uiSurface'
  >
>;

export interface SessionStoreShape {
  readonly snapshotRef: SubscriptionRef.SubscriptionRef<ControllerSnapshot>;
  readonly getSnapshot: () => ControllerSnapshot;
  readonly subscribe: (listener: ControllerListener) => () => void;
  readonly dispatch: (event: LifecycleEvent) => ControllerSnapshot;
  readonly patch: (partial: GraphStatePatch) => ControllerSnapshot;
  readonly setUiSurface: (uiSurface: UiSurfaceState) => ControllerSnapshot;
  readonly setCatalogView: (catalog: CatalogSnapshotView) => ControllerSnapshot;
  readonly resetForBoot: (
    catalog: CatalogSnapshotView,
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

export function createEmptyCatalogView(): CatalogSnapshotView {
  return projectCatalogView(createInitialCatalogState(false));
}

function deriveLastReport(lifecycle: PluginLifecycleState): SyncReport | null {
  return 'lastReport' in lifecycle ? lifecycle.lastReport : null;
}

export function makeSessionStore(
  sdk: ILSPluginUser,
): Effect.Effect<SessionStoreShape, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const localeHandle = yield* FiberHandle.make<SupportedLocale, never>();
    const initialLifecycle = createInitialLifecycleState();
    const initialSnapshot: ControllerSnapshot = {
      lifecycle: initialLifecycle,
      locale: DEFAULT_LOCALE,
      graphKey: null,
      graphConfig: null,
      configPageUuid: null,
      localState: null,
      schemaCatalog: null,
      lastReport: deriveLastReport(initialLifecycle),
      catalog: createEmptyCatalogView(),
      uiSurface: { kind: 'closed' },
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
      const raw = updater(currentSnapshot);
      const next: ControllerSnapshot = {
        ...raw,
        lastReport: deriveLastReport(raw.lifecycle),
      };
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
      if (currentSnapshot.uiSurface.kind !== 'closed') {
        const closedSnapshot: ControllerSnapshot = {
          ...currentSnapshot,
          uiSurface: { kind: 'closed' },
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

    const dispatch = (event: LifecycleEvent): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        lifecycle: reduceLifecycleState(prev.lifecycle, event),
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

    const setCatalogView = (catalog: CatalogSnapshotView): ControllerSnapshot =>
      commit((prev) => ({
        ...prev,
        catalog,
      }));

    const resetForBoot = (
      catalog: CatalogSnapshotView,
      isGraphChanged: boolean,
    ): ControllerSnapshot => {
      const resetWith = (type: 'GRAPH_CHANGED' | 'BOOT_START') =>
        commit((prev) => ({
          ...prev,
          lifecycle: reduceLifecycleState(prev.lifecycle, { type, graphKey: null }),
          graphKey: null,
          graphConfig: null,
          configPageUuid: null,
          localState: null,
          schemaCatalog: null,
          catalog,
          uiSurface: { kind: 'closed' },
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
      dispatch,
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
