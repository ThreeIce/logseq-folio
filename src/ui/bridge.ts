import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { h, render } from 'preact';
import type { PluginLifecycleState } from '../domain/types';
import type { PluginController } from '../runtime/controller';
import { App } from './App';

export type ToolbarBadgeStatus =
  | 'disabled'
  | 'enabled'
  | 'syncing'
  | 'error'
  | 'unsupported_graph';

export interface ToolbarBadgeState {
  readonly status: ToolbarBadgeStatus;
  readonly tooltip: string;
}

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
  background: #94a3b8;
}
.logseq-folio-dot--enabled {
  background: #22c55e;
}
.logseq-folio-dot--syncing {
  background: #3b82f6;
  animation: logseq-folio-pulse 1s ease-in-out infinite;
}
.logseq-folio-dot--error {
  background: #ef4444;
}
.logseq-folio-dot--unsupported_graph {
  background: #f59e0b;
}
@keyframes logseq-folio-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}
`;

export function getToolbarBadgeState(lifecycle: PluginLifecycleState): ToolbarBadgeState {
  switch (lifecycle.status) {
    case 'unsupported_graph':
      return {
        status: 'unsupported_graph',
        tooltip: 'Logseq Folio: 当前图谱不受支持（仅支持 Logseq DB）',
      };
    case 'syncing':
      return {
        status: 'syncing',
        tooltip: `Logseq Folio: 正在同步（${lifecycle.run.processedDocs}/${lifecycle.run.totalDocs}）`,
      };
    case 'initializing':
      return {
        status: 'syncing',
        tooltip: 'Logseq Folio: 正在初始化配置...',
      };
    case 'booting':
      return {
        status: 'disabled',
        tooltip: 'Logseq Folio: 正在加载...',
      };
    case 'disabled': {
      const hasError =
        lifecycle.lastError !== null ||
        lifecycle.reason === 'token_invalidated' ||
        lifecycle.reason === 'config_page_missing' ||
        lifecycle.reason === 'invalid_config';
      if (hasError) {
        return {
          status: 'error',
          tooltip: 'Logseq Folio: 同步已暂停，请检查配置或 Token',
        };
      }
      return {
        status: 'disabled',
        tooltip: 'Logseq Folio: 未启用（点击打开设置面板）',
      };
    }
    case 'enabled':
      if (lifecycle.lastReport?.status === 'failed') {
        return {
          status: 'error',
          tooltip: 'Logseq Folio: 上次同步失败（点击查看详情）',
        };
      }
      return {
        status: 'enabled',
        tooltip: 'Logseq Folio: 已启用同步（点击打开面板）',
      };
  }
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
  return `<a class="button logseq-folio-toolbar-btn" data-on-click="openFolioPanel" title="${safeTooltip}" aria-label="${safeTooltip}"><span class="logseq-folio-toolbar-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M9 7h7"/><path d="M9 11h5"/></svg></span><span class="logseq-folio-dot logseq-folio-dot--${badge.status}"></span></a>`;
}

function applyThemeMode(mode: unknown): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  document.documentElement.dataset.theme = mode === 'dark' ? 'dark' : 'light';
}

export function mountPluginUI(sdk: ILSPluginUser, controller: PluginController): () => void {
  const openPanel = () => {
    if (typeof sdk.showMainUI === 'function') {
      sdk.showMainUI({ autoFocus: true });
    }
  };

  const closePanel = () => {
    if (typeof sdk.hideMainUI === 'function') {
      sdk.hideMainUI({ restoreEditingCursor: true });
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

  if (typeof sdk.App?.registerCommandPalette === 'function') {
    sdk.App.registerCommandPalette(
      {
        key: 'logseq-folio-open-panel',
        label: 'Logseq Folio: Open Panel',
      },
      openPanel,
    );
  }

  let lastBadgeKey = '';
  const syncToolbar = (lifecycle: PluginLifecycleState) => {
    if (typeof sdk.App?.registerUIItem !== 'function') {
      return;
    }
    const badge = getToolbarBadgeState(lifecycle);
    const nextKey = `${badge.status}|${badge.tooltip}`;
    if (nextKey === lastBadgeKey) {
      return;
    }
    lastBadgeKey = nextKey;
    sdk.App.registerUIItem('toolbar', {
      key: 'logseq-folio-toolbar',
      template: buildToolbarTemplate(badge),
    });
  };

  syncToolbar(controller.getSnapshot().lifecycle);
  const unsubscribeController = controller.subscribe((snapshot) => {
    syncToolbar(snapshot.lifecycle);
  });

  if (typeof sdk.App?.getUserConfigs === 'function') {
    void Promise.resolve(sdk.App.getUserConfigs())
      .then((configs) => {
        applyThemeMode(configs?.preferredThemeMode);
      })
      .catch(() => undefined);
  } else {
    applyThemeMode('light');
  }

  const offThemeModeChanged =
    typeof sdk.App?.onThemeModeChanged === 'function'
      ? sdk.App.onThemeModeChanged(({ mode }) => {
          applyThemeMode(mode);
        })
      : undefined;

  const handleUiVisibleChanged = (payload: { visible: boolean }) => {
    if (payload?.visible === true) {
      const snap = controller.getSnapshot();
      if (snap.lifecycle.status !== 'unsupported_graph' && snap.lifecycle.status !== 'booting') {
        void controller.refreshSchemaCatalog().catch((error: unknown) => {
          console.error('[logseq-folio] schema refresh failed:', error);
        });
      }
    }
  };

  if (typeof sdk.on === 'function') {
    sdk.on('ui:visible:changed', handleUiVisibleChanged);
  }

  let mountedRoot: HTMLElement | null = null;
  let keydownHandler: ((event: KeyboardEvent) => void) | null = null;

  if (typeof document !== 'undefined') {
    keydownHandler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        closePanel();
      }
    };
    document.addEventListener('keydown', keydownHandler);

    const appRoot = document.getElementById('app');
    if (appRoot) {
      mountedRoot = appRoot;
      render(h(App, { controller, onClose: closePanel }), appRoot);
    }
  }

  return () => {
    unsubscribeController();
    if (typeof offThemeModeChanged === 'function') {
      offThemeModeChanged();
    }
    if (typeof sdk.off === 'function') {
      sdk.off('ui:visible:changed', handleUiVisibleChanged);
    }
    if (keydownHandler && typeof document !== 'undefined') {
      document.removeEventListener('keydown', keydownHandler);
    }
    if (mountedRoot) {
      render(null, mountedRoot);
      mountedRoot = null;
    }
  };
}
