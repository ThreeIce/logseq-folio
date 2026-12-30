# Graph lifecycle and i18n

Graph lifecycle and i18n verify that Logseq Folio isolates state cleanly across multiple DB graphs, recovers gracefully when a new device opens an already-initialized graph without a local Readwise token (`device_join`), and follows Logseq's UI locale (`en` / `zh-CN`).

## Sub-features

- `device-join-recovery` detects an existing graph config page when local plugin settings have no token, enters `device_join`, and re-enables cleanly after token verification without duplicating schema entities.
- `multi-graph-isolation` switches between two DB graphs (`onCurrentGraphChanged`), resetting panel drafts and keeping settings and IndexedDB cache keys isolated per graph.
- `locale-switch-zh-cn` switches Logseq's display language to Simplified Chinese (`zh-CN`) and verifies the toolbar tooltip, Command Palette entries, settings panel tabs, and Import Picker update without raw fallback keys.

## How to get to it (user POV)

- Switch graphs using the top-left Logseq graph switcher menu (`Add new graph` or choose another DB graph).
- Open Logseq Settings → `General` → `Language` to switch between `English` and `简体中文 (zh-CN)`.
- Open Logseq Folio via `.logseq-folio-toolbar-btn` or Command Palette (`Ctrl+Shift+P`).

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met and `initialize-and-settings` has initialized the current DB graph with token `folio-verify-token`.
- Mock server is in `scenario: "default"`.

- **Verify `device_join` recovery.** Clear local plugin settings for the current graph by setting each existing key in `sdk.settings.byGraphKey` (keyed by `configPageUuid`) to `null` via `sdk.updateSettings` (because `updateSettings` deep-merges). Reload `Logseq Folio` via `Plugins` toggle OFF → ON, and open the Logseq Folio panel. Confirm `Sync Status` shows `Shared graph config detected` and `Verify Token & Initialize`, click `Configure`, enter `folio-verify-token`, click `Verify Token & Initialize`, and confirm the plugin transitions back to `Initialized · Auto-sync paused` with `configPagesCount === 1` and existing schema mappings preserved.
- **Verify `zh-CN` localization.** Open Logseq Settings → `General` → click the `English` Language button → select `简体中文`, close Settings, reopen the Logseq Folio panel, and verify Chinese labels (`同步状态`, `已初始化 · 自动同步未启用`, `立即同步`) and toolbar tooltip (`Logseq Folio: 已启用同步（点击打开面板）`). Switch Logseq Language back to `English` afterward.
- **Verify multi-graph switching isolation.** Press `Ctrl+Shift+P` → click `Add a DB graph`, enter `VerifyGraphB`, and click `Submit`. Confirm `.logseq-folio-toolbar-btn` updates to `Not enabled` and the panel shows `VerifyGraphB` + `Not initialized`. Open the left sidebar (`.cp__header-left-menu`), click `VerifyGraphB` at the top of the sidebar, and select `Demo`. Confirm `Sync enabled` and the `Demo` IndexedDB catalog keys restore immediately.
- **Proof.** Capture ARIA snapshots and screenshots for `device_join`, `zh-CN` panel/picker, and multi-graph uninitialized vs restored states under `artifacts/verify/<run-id>/`.

## Gotchas

- Changing Logseq Web's Language in Settings triggers a UI re-render; reopen the Folio panel or call `controller.refreshLocale()` through normal panel reopen so the plugin picks up the updated `preferredLanguage`.
- Creating a second graph in Web Logseq creates an in-memory DB graph; if the Web build restricts creating multiple graphs in a session, record the exact UI state and report it without weakening the test.
- Traditional Markdown/file-backed graphs (`unsupported_graph`) cannot be opened in Logseq Web (`app.logseq.com`) and remain a Desktop-only verification boundary noted in `SKILL.md`.
