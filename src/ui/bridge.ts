import type { CommandUnregister, ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { h, render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { redactError } from '../dev/redact';
import {
  SOURCE_IDS,
  type GraphLifecycleState,
  type SourceId,
  type SourceLifecycleState,
} from '../domain/types';
import { getMessages } from '../i18n/dictionary';
import { DEFAULT_LOCALE, type SupportedLocale } from '../i18n/locale';
import type {
  ActiveMainOperation,
  FolioController,
  UiSurfaceState,
} from '../runtime/folio-controller';
import { App } from './App';
import { mergeDuplicateConflicts } from './DuplicateConflictList';
import { ImportPicker } from './ImportPicker';
import { openLogseqNodeRef, type OpenNodeRefHandler } from './node-navigation';

export type ToolbarBadgeStatus =
  | 'disabled'
  | 'enabled'
  | 'syncing'
  | 'warning'
  | 'error'
  | 'unsupported_graph';

export interface ToolbarBadgeState {
  readonly status: ToolbarBadgeStatus;
  readonly tooltip: string;
}

const HOST_THEME_CSS_PROP_MAP: readonly (readonly [string, string])[] = [
  ['--ls-primary-background-color', '--folio-bg-page'],
  ['--ls-primary-background-color', '--folio-bg-input'],
  ['--ls-secondary-background-color', '--folio-bg-sidebar'],
  ['--ls-secondary-background-color', '--folio-bg-footer'],
  ['--ls-tertiary-background-color', '--folio-bg-hover'],
  ['--ls-quaternary-background-color', '--folio-bg-active'],
  ['--ls-border-color', '--folio-border'],
  ['--ls-border-color', '--folio-border-strong'],
  ['--ls-link-text-color', '--folio-accent'],
  ['--ls-selection-background-color', '--folio-mark-bg'],
  ['--ls-error-text-color', '--folio-danger-fg'],
];

interface HostFontCssPropSpec {
  readonly folioProp: '--folio-font-sans' | '--folio-font-mono';
  readonly candidates: readonly [string, ...string[]];
  readonly fallback: string;
}

const HOST_FONT_CSS_PROP_SPECS: readonly HostFontCssPropSpec[] = [
  {
    folioProp: '--folio-font-sans',
    candidates: ['--ls-font-family', '--ls-ui-font-family', '--font-sans'],
    fallback:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
  },
  {
    folioProp: '--folio-font-mono',
    candidates: ['--ls-code-font-family', '--ct-code-font-family', '--font-mono'],
    fallback: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
];

const INVALID_HOST_FONT_VALUES = new Set([
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
  'none',
  'normal',
]);

const HOST_THEME_CSS_PROPS: string[] = Array.from(
  new Set([
    ...HOST_THEME_CSS_PROP_MAP.map(([hostProp]) => hostProp),
    ...HOST_FONT_CSS_PROP_SPECS.flatMap(({ candidates }) => candidates),
  ]),
);

const HOST_TOOLBAR_STYLE = `
.logseq-folio-toolbar-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
}
.logseq-folio-toolbar-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.logseq-folio-dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  border: 1.5px solid var(--ls-primary-background-color, #ffffff);
}
.logseq-folio-dot--disabled {
  background: #a1a1aa;
}
.logseq-folio-dot--enabled {
  background: #16a34a;
}
.logseq-folio-dot--syncing {
  background: #52525b;
  animation: logseq-folio-pulse 1s ease-in-out infinite;
}
.logseq-folio-dot--warning {
  background: #d97706;
}
.logseq-folio-dot--error {
  background: #dc2626;
}
.logseq-folio-dot--unsupported_graph {
  background: #ca8a04;
}
@keyframes logseq-folio-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}
`;

export function getToolbarBadgeState(
  graph: GraphLifecycleState,
  sources: Readonly<Record<SourceId, SourceLifecycleState>>,
  locale: SupportedLocale = DEFAULT_LOCALE,
  activeMainOp: ActiveMainOperation | null = null,
): ToolbarBadgeState {
  const messages = getMessages(locale);
  const { toolbar } = messages;

  if (graph.status === 'unsupported_graph') {
    return {
      status: 'unsupported_graph',
      tooltip: toolbar.unsupportedGraph,
    };
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'syncing') {
      return {
        status: 'syncing',
        tooltip: toolbar.syncingSource(
          messages.app.sources[sourceId],
          source.run.processedDocs,
          source.run.totalDocs,
        ),
      };
    }
    if (source.status === 'importing') {
      return {
        status: 'syncing',
        tooltip: toolbar.importingSource(
          messages.app.sources[sourceId],
          source.activeImport.title,
        ),
      };
    }
  }

  if (activeMainOp?.kind === 'migration') {
    return {
      status: 'syncing',
      tooltip: toolbar.migratingZotero,
    };
  }

  if (activeMainOp?.kind === 'legacy_schema_cleanup') {
    return {
      status: 'syncing',
      tooltip: toolbar.cleaningLegacySchema,
    };
  }

  if (activeMainOp?.kind === 'schema_save') {
    return {
      status: 'syncing',
      tooltip: toolbar.savingSchema,
    };
  }

  if (graph.status === 'initializing' || activeMainOp?.kind === 'schema_init') {
    return {
      status: 'syncing',
      tooltip: toolbar.initializing,
    };
  }

  if (graph.status === 'invalid_config') {
    return {
      status: 'error',
      tooltip: toolbar.invalidConfig,
    };
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (
      source.status === 'disconnected' &&
      (source.reason === 'token_invalidated' ||
        (source.reason === 'schema_uninitialized' && source.lastError !== null))
    ) {
      return {
        status: 'error',
        tooltip: toolbar.disabledError,
      };
    }
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status !== 'disconnected' && source.lastReport?.status === 'failed') {
      return {
        status: 'error',
        tooltip: toolbar.lastSyncFailed,
      };
    }
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'disconnected') {
      continue;
    }
    const mergedDuplicates = mergeDuplicateConflicts(
      source.lastReport?.duplicateConflicts,
      source.importDuplicateConflicts,
    );
    if (
      source.lastReport?.status === 'partial_failure' ||
      mergedDuplicates.some((conflict) => conflict.kind === 'page')
    ) {
      return {
        status: 'error',
        tooltip: toolbar.partialFailure,
      };
    }
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'disconnected') {
      continue;
    }
    const mergedDuplicates = mergeDuplicateConflicts(
      source.lastReport?.duplicateConflicts,
      source.importDuplicateConflicts,
    );
    if (mergedDuplicates.length > 0 || (source.lastReport?.warnings.length ?? 0) > 0) {
      return {
        status: 'warning',
        tooltip: toolbar.warning,
      };
    }
  }

  if (graph.status === 'booting') {
    return {
      status: 'disabled',
      tooltip: toolbar.booting,
    };
  }

  if (graph.status === 'uninitialized') {
    return {
      status: 'disabled',
      tooltip: graph.configPageUuid ? toolbar.pendingSchemaInit : toolbar.uninitialized,
    };
  }

  for (const sourceId of SOURCE_IDS) {
    const source = sources[sourceId];
    if (source.status === 'idle' || source.status === 'queued') {
      return {
        status: 'enabled',
        tooltip: toolbar.enabled,
      };
    }
  }

  return {
    status: 'disabled',
    tooltip: toolbar.disabledIdle,
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildToolbarTemplate(badge: ToolbarBadgeState): string {
  const safeTooltip = escapeHtmlAttr(badge.tooltip);
  return `<a class="button logseq-folio-toolbar-btn" data-on-click="openFolioPanel" title="${safeTooltip}" aria-label="${safeTooltip}"><span class="logseq-folio-toolbar-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" stroke-linejoin="miter"><path d="M5 3H19V18H5V3Z"/><path d="M5 18V21H19"/><line x1="8.5" y1="3" x2="8.5" y2="18"/><path d="M13 3V10.5L15 9L17 10.5V3" fill="currentColor" stroke="none"/></svg></span><span class="logseq-folio-dot logseq-folio-dot--${badge.status}"></span></a>`;
}

function applyThemeMode(mode: unknown): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  document.documentElement.dataset.theme = mode === 'dark' ? 'dark' : 'light';
}

function parseHostFontValue(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (INVALID_HOST_FONT_VALUES.has(trimmed.toLowerCase())) {
    return null;
  }
  if (/[;{}]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function resolveHostFontStack(
  values: Record<string, string | undefined> | null,
  spec: HostFontCssPropSpec,
): string | null {
  for (const candidate of spec.candidates) {
    const resolved = parseHostFontValue(values?.[candidate]);
    if (resolved !== null) {
      return `${resolved}, ${spec.fallback}`;
    }
  }
  return null;
}

function applyResolvedThemeTokens(values: Record<string, string | undefined> | null): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  const style = document.documentElement.style;
  for (const [hostProp, folioProp] of HOST_THEME_CSS_PROP_MAP) {
    const raw = values?.[hostProp];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length > 0) {
      style.setProperty(folioProp, trimmed);
    } else {
      style.removeProperty(folioProp);
    }
  }
  for (const spec of HOST_FONT_CSS_PROP_SPECS) {
    const fontStack = resolveHostFontStack(values, spec);
    if (fontStack !== null) {
      style.setProperty(spec.folioProp, fontStack);
    } else {
      style.removeProperty(spec.folioProp);
    }
  }
}

function RootSurface(props: {
  readonly controller: FolioController;
  readonly focusToken: number;
  readonly onOpenExternalLink?: (url: string) => void;
  readonly onOpenNodeRef?: OpenNodeRefHandler;
}) {
  const { controller, focusToken, onOpenExternalLink, onOpenNodeRef } = props;
  const [surface, setSurface] = useState<UiSurfaceState>(() => controller.getSnapshot().uiSurface);

  useEffect(() => {
    setSurface(controller.getSnapshot().uiSurface);
    return controller.subscribe((snapshot) => {
      setSurface(snapshot.uiSurface);
    });
  }, [controller]);

  if (surface.kind === 'closed') {
    return null;
  }
  if (surface.kind === 'panel') {
    return h(App, {
      controller,
      initialTab: surface.initialTab,
      onClose: () => controller.closeUiSurface(),
      onOpenExternalLink,
      onOpenNodeRef,
    });
  }
  return h(ImportPicker, {
    key: surface.sourceId,
    controller,
    sourceId: surface.sourceId,
    focusToken,
    onOpenSettings: (tab) => controller.openSettingsPanel(tab),
    onOpenNodeRef,
  });
}

function syncDocumentLang(locale: SupportedLocale): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  document.documentElement.lang = locale;
}

export function registerLocalizedCommandPalette(
  sdk: ILSPluginUser,
  controller: FolioController,
  key: string,
  getLabel: (locale: SupportedLocale) => string,
  action: () => void | Promise<void>,
): () => void {
  if (typeof sdk.App?.registerCommandPalette !== 'function') {
    return () => undefined;
  }

  let currentLocale = controller.getSnapshot().locale;
  let unregister: CommandUnregister | false | undefined = sdk.App.registerCommandPalette(
    {
      key,
      label: getLabel(currentLocale),
    },
    action,
  );

  const unsubscribe = controller.subscribe((snapshot) => {
    if (snapshot.locale === currentLocale) {
      return;
    }
    currentLocale = snapshot.locale;
    if (typeof unregister === 'function') {
      unregister();
    }
    unregister = sdk.App.registerCommandPalette(
      {
        key,
        label: getLabel(currentLocale),
      },
      action,
    );
  });

  return () => {
    unsubscribe();
    if (typeof unregister === 'function') {
      unregister();
    }
    unregister = false;
  };
}

export function mountPluginUI(sdk: ILSPluginUser, controller: FolioController): () => void {
  let disposed = false;
  let themeSyncSeq = 0;

  const openPanel = () => {
    const initialTab = controller.getSnapshot().graph.status === 'uninitialized' ? 'schema' : 'sync';
    controller.openSettingsPanel(initialTab);
  };

  const syncHostThemeTokens = () => {
    if (
      disposed ||
      typeof document === 'undefined' ||
      !document.documentElement ||
      typeof sdk.UI?.resolveThemeCssPropsVals !== 'function'
    ) {
      return;
    }
    themeSyncSeq += 1;
    const seq = themeSyncSeq;
    void Promise.resolve(sdk.UI.resolveThemeCssPropsVals(HOST_THEME_CSS_PROPS))
      .then((resolved) => {
        if (disposed || seq !== themeSyncSeq) {
          return;
        }
        applyResolvedThemeTokens(resolved);
      })
      .catch(() => undefined);
  };

  const triggerSchemaRefreshIfReady = (graph: GraphLifecycleState) => {
    if (graph.status !== 'unsupported_graph' && graph.status !== 'booting') {
      void controller.refreshSchemaCatalog().catch((error: unknown) => {
        console.error('[logseq-folio] schema refresh failed:', redactError(error));
      });
    }
  };

  if (typeof sdk.provideStyle === 'function') {
    sdk.provideStyle({
      key: 'logseq-folio-toolbar-style',
      style: HOST_TOOLBAR_STYLE,
    });
  }

  if (typeof sdk.provideModel === 'function') {
    sdk.provideModel({
      openFolioPanel: openPanel,
    });
  }

  if (typeof sdk.setMainUIInlineStyle === 'function') {
    sdk.setMainUIInlineStyle({
      position: 'fixed',
      top: 0,
      left: 0,
      width: '100vw',
      height: '100vh',
      zIndex: 999,
      backgroundColor: 'transparent',
    });
  }

  const disposeOpenPanelCommand = registerLocalizedCommandPalette(
    sdk,
    controller,
    'logseq-folio-open-panel',
    (locale) => getMessages(locale).commands.openPanel,
    openPanel,
  );

  let lastBadgeKey = '';
  const syncToolbar = (
    graph: GraphLifecycleState,
    sources: Readonly<Record<SourceId, SourceLifecycleState>>,
    locale: SupportedLocale,
    activeMainOp: ActiveMainOperation | null,
  ) => {
    if (typeof sdk.App?.registerUIItem !== 'function') {
      return;
    }
    const badge = getToolbarBadgeState(graph, sources, locale, activeMainOp);
    const nextKey = `${locale}|${badge.status}|${badge.tooltip}`;
    if (nextKey === lastBadgeKey) {
      return;
    }
    lastBadgeKey = nextKey;
    sdk.App.registerUIItem('toolbar', {
      key: 'logseq-folio-toolbar',
      template: buildToolbarTemplate(badge),
    });
  };

  const initialSnapshot = controller.getSnapshot();
  let prevSurfaceKind: UiSurfaceState['kind'] = initialSnapshot.uiSurface.kind;
  let mountedRoot: HTMLElement | null = null;
  let pickerFocusToken = 0;

  const onOpenExternalLink =
    typeof sdk.App?.openExternalLink === 'function'
      ? (url: string) => {
          void Promise.resolve(sdk.App.openExternalLink(url)).catch(() => undefined);
        }
      : undefined;

  const onOpenNodeRef: OpenNodeRefHandler = (target, options) => {
    void openLogseqNodeRef(sdk, target, {
      shiftKey: options.shiftKey,
      onCloseUi: () => controller.closeUiSurface(),
    });
  };

  const renderRoot = () => {
    if (mountedRoot) {
      render(
        h(RootSurface, {
          controller,
          focusToken: pickerFocusToken,
          onOpenExternalLink,
          onOpenNodeRef,
        }),
        mountedRoot,
      );
    }
  };

  syncDocumentLang(initialSnapshot.locale);
  syncToolbar(
    initialSnapshot.graph,
    initialSnapshot.sources,
    initialSnapshot.locale,
    initialSnapshot.activeMainOp,
  );

  const unsubscribeController = controller.subscribe((snapshot) => {
    syncDocumentLang(snapshot.locale);
    syncToolbar(snapshot.graph, snapshot.sources, snapshot.locale, snapshot.activeMainOp);
    const nextKind = snapshot.uiSurface.kind;
    if (nextKind === prevSurfaceKind) {
      return;
    }
    const prevKind = prevSurfaceKind;
    prevSurfaceKind = nextKind;

    if (prevKind === 'closed' && nextKind === 'panel') {
      if (typeof sdk.showMainUI === 'function') {
        sdk.showMainUI({ autoFocus: true });
      }
      syncHostThemeTokens();
      triggerSchemaRefreshIfReady(snapshot.graph);
      return;
    }

    if (nextKind === 'import_picker') {
      if (prevKind === 'closed' && typeof sdk.showMainUI === 'function') {
        sdk.showMainUI({ autoFocus: true });
      }
      syncHostThemeTokens();
      pickerFocusToken += 1;
      renderRoot();
      return;
    }

    if (prevKind === 'import_picker' && nextKind === 'panel') {
      triggerSchemaRefreshIfReady(snapshot.graph);
      return;
    }

    if (prevKind === 'import_picker' && nextKind === 'closed') {
      if (typeof sdk.hideMainUI === 'function') {
        sdk.hideMainUI({ restoreEditingCursor: true });
      }
      return;
    }

    if (prevKind === 'panel' && nextKind === 'closed') {
      if (typeof sdk.hideMainUI === 'function') {
        sdk.hideMainUI();
      }
    }
  });

  if (typeof sdk.App?.getUserConfigs === 'function') {
    void Promise.resolve(sdk.App.getUserConfigs())
      .then((configs) => {
        if (disposed) {
          return;
        }
        applyThemeMode(configs?.preferredThemeMode);
      })
      .catch(() => undefined);
  } else {
    applyThemeMode('light');
  }

  syncHostThemeTokens();

  const offThemeModeChanged =
    typeof sdk.App?.onThemeModeChanged === 'function'
      ? sdk.App.onThemeModeChanged(({ mode }) => {
          applyThemeMode(mode);
          syncHostThemeTokens();
        })
      : undefined;

  const offThemeChanged =
    typeof sdk.App?.onThemeChanged === 'function'
      ? sdk.App.onThemeChanged((payload) => {
          if (payload?.mode === 'dark' || payload?.mode === 'light') {
            applyThemeMode(payload.mode);
          }
          syncHostThemeTokens();
        })
      : undefined;

  const handleUiVisibleChanged = (payload: { visible: boolean }) => {
    if (payload?.visible === true) {
      syncHostThemeTokens();
      if (typeof controller.refreshLocale === 'function') {
        void controller.refreshLocale();
      }
      if (controller.getSnapshot().uiSurface.kind === 'import_picker') {
        pickerFocusToken += 1;
        renderRoot();
      }
    } else if (payload?.visible === false) {
      if (controller.getSnapshot().uiSurface.kind !== 'closed') {
        controller.closeUiSurface();
      }
    }
  };

  if (typeof sdk.on === 'function') {
    sdk.on('ui:visible:changed', handleUiVisibleChanged);
  }

  if (typeof document !== 'undefined') {
    const appRoot = document.getElementById('app');
    if (appRoot) {
      mountedRoot = appRoot;
      if (initialSnapshot.uiSurface.kind === 'import_picker') {
        pickerFocusToken += 1;
      }
      renderRoot();
    }
  }

  return () => {
    disposed = true;
    disposeOpenPanelCommand();
    unsubscribeController();
    if (typeof offThemeModeChanged === 'function') {
      offThemeModeChanged();
    }
    if (typeof offThemeChanged === 'function') {
      offThemeChanged();
    }
    if (typeof sdk.off === 'function') {
      sdk.off('ui:visible:changed', handleUiVisibleChanged);
    }
    if (mountedRoot) {
      render(null, mountedRoot);
      mountedRoot = null;
    }
  };
}
