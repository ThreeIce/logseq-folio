---
name: verify-logseq-folio
description: "Drive and verify the logseq-folio Logseq DB plugin end to end against real Logseq DB Web (proxied same-origin on localhost) and an Effect TS Mock Readwise Reader v3 server using T3 preview browser tools. Use whenever proving UI flows, schema initialization, pull sync, incremental updates, /import from readwise, catalog cache persistence, or DB contract probes."
---

# Verify logseq-folio

Drive `logseq-folio` the way a user does inside a real, disposable Logseq DB 2.x graph (`memory:///Demo` hosted via `https://app.logseq.com` through a same-origin local proxy) with a deterministic Effect TS Mock Readwise Reader API server.

Read [`features/README.md`](./features/README.md) first, then follow the matching feature recipe under `features/`.

## Surface and isolation

- **Primary surface:** Logseq DB plugin UI rendered inside `iframe#logseq-folio_iframe` (toolbar badge, 3-tab settings modal, `/import from readwise` picker) plus real Logseq DB graph mutations (tags, properties, `#Reference` pages, managed blocks, Datascript queries).
- **Isolation:** Each run starts a local Effect TS server on a chosen localhost port (default `41732`) and opens a fresh in-memory `logseq_db_Demo` DB graph. It never reads or mutates the user's real Logseq Desktop graphs.
- **No double-driving:** Never drive a browser tab owned by the user or another run. Check `preview_status` first; if another run owns a tab, open a new tab with `reuseExistingTab: false` and a distinct `--port` (rebuilding with matching `VITE_FOLIO_READWISE_BASE_URL`).

## Launch

1. Build the verification bundle pointing `VITE_FOLIO_READWISE_BASE_URL` and `VITE_FOLIO_ZOTERO_BASE_URL` at the local harness port (PowerShell on Windows):

```powershell
$env:VITE_FOLIO_DEV_PROBE = "true"
$env:VITE_FOLIO_READWISE_BASE_URL = "http://localhost:41732"
$env:VITE_FOLIO_ZOTERO_BASE_URL = "http://localhost:41732"
pnpm build
Remove-Item Env:VITE_FOLIO_DEV_PROBE, Env:VITE_FOLIO_READWISE_BASE_URL, Env:VITE_FOLIO_ZOTERO_BASE_URL
```

2. Start the Effect TS proxy + Mock Readwise/Zotero server as a daemon (`IsDaemon: true`):

```powershell
pnpm exec tsx .agents/skills/verify-logseq-folio/scripts/verify-server.ts serve --port 41732 --upstream https://app.logseq.com --token folio-verify-token --zotero-key folio-zotero-verify-key --cache-dir .cache/logseq-web
```

(Optional: pass `--zotero-key-b <key>` to override the second account key, default `folio-zotero-verify-key-b`, `userID: 67890`.)

3. **Ready signal:** Wait until stdout prints:

```text
VERIFY_SERVER_READY {"url":"http://localhost:41732","pluginUrl":"http://localhost:41732/__folio__/","pid":...,"upstream":"https://app.logseq.com","scenario":"default"}
```

4. Open the proxied Logseq DB app in a fresh incognito T3 Preview tab and wait for the in-memory DB graph to finish booting:
   - Call `preview_status`.
   - Call `preview_open` with `target: { kind: "environment-port", port: 41732 }`, `profileId: "incognito"`, `reuseExistingTab: false`, `open: true`.
   - Call `preview_wait_for` with `text: "Journal"`, `timeoutMs: 45000`.

5. Mount `logseq-folio` through the real Logseq UI (required once per browser profile / origin; note T3's `incognito` profile persists `localStorage` and `IndexedDB` across tabs within the same browser session, so if `Developer mode` is already on and `.logseq-folio-toolbar-btn` is already present, skip re-installing and delete IndexedDB `logseq-folio-catalog-v1` before cold-cache tests):
   - Open top-right toolbar menu: `preview_act(action: "click", selector: ".toolbar-dots-btn")`.
   - Open Settings: `preview_act(action: "click", locator: 'role=menuitem[name="Settings"]')`.
   - Switch to Advanced: `preview_act(action: "click", locator: 'text=Advanced')`.
   - Take `preview_snapshot`, then click the `Developer mode` switch (`aria-ref=...`) to turn it ON if unchecked.
   - Press `Escape` to close Settings.
   - Reopen `.toolbar-dots-btn` → click `role=menuitem[name="Plugins"]` → click `selector: "button:has(.ls-icon-dots-vertical)"` → click `role=menuitem[name="Load plugin from web url"]`.
   - Type `http://localhost:41732/__folio__/` into `role=textbox[name="http://"]` with `clear: true`, then click `role=button[name="Install"]`.
   - Wait for `.logseq-folio-toolbar-btn` to appear in the header (`preview_wait_for(selector: ".logseq-folio-toolbar-btn")`), then press `Escape` to close the Plugins modal.
   - To reload only the plugin while keeping the initialized in-memory DB graph intact, open `Plugins`, toggle the `Logseq Folio` switch OFF (verify `document.getElementById('logseq-folio_iframe')` is removed), take a fresh snapshot, and toggle it ON again.

## Doctor

Run this read-only check before driving or whenever behavior looks unexpected:

```powershell
pnpm exec tsx .agents/skills/verify-logseq-folio/scripts/verify-server.ts doctor --port 41732
```

Expect exit code `0` and `"ok": true` with `serverReachable`, `pluginRootMatches`, `distBuilt`, and `bundleTargetsMockPort` all `true`.

Also confirm inside the active preview tab (read-only `preview_evaluate`):

```js
(async () => {
  const p = window.LSPluginCore?._registeredPlugins?.get('logseq-folio');
  const sdk = document.getElementById('logseq-folio_iframe')?.contentWindow?.logseq;
  return {
    loaded: Boolean(p?.loaded),
    status: p?.status ?? null,
    loadErr: p?.loadErr ? String(p.loadErr) : null,
    isDbGraph: sdk ? Boolean(await sdk.App.checkCurrentIsDbGraph()) : false,
    graph: sdk ? await sdk.App.getCurrentGraph() : null,
    hasToolbarBtn: Boolean(document.querySelector('.logseq-folio-toolbar-btn')),
  };
})()
```

Require `loaded: true`, `loadErr: null`, `isDbGraph: true`, and `hasToolbarBtn: true`.

## Drive

Use T3 Preview (`preview_snapshot`, `preview_act`, `preview_wait_for`, `preview_evaluate`) with stable ARIA handles:

- **Same-origin iframe penetration:** Because Logseq Web and `/__folio__/` share `http://localhost:41732`, `preview_snapshot` returns ARIA refs (`aria-ref=...`) directly for buttons, inputs, switches, and options inside `iframe#logseq-folio_iframe`. Always target iframe controls with `aria-ref=...` from the latest snapshot (Playwright `role=...` locators search only the host document and will time out on iframe elements). If a long tab like `Schema` truncates its accessibility tree below the fold, scroll the target button into view inside the iframe first.
- **Host toolbar & commands:**
  - Toolbar button: `selector: ".logseq-folio-toolbar-btn"`
  - Command Palette: `preview_act(action: "press", key: "p", modifiers: ["Control", "Shift"])`, then click `text=Logseq Folio: Open Panel`, `text=Logseq Folio: Sync Now`, `text=Logseq Folio [Dev]: Run Phase-0 Smoke Probe`, or `text=Logseq Folio [Dev]: Run v2 Import Contract Probe`.
- **Switch Mock Readwise scenarios dynamically** without restarting the server:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:41732/__mock__/scenario" -ContentType "application/json" -Body '{"scenario":"updated"}'
```

Supported scenarios: `default`, `updated`, `slow_paginated` (optional `"delayMs"`, default `1200`), `auth_401`, `rate_limit_429`, `server_500`.

- **Switch Mock Zotero scenarios dynamically** without restarting the server:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:41732/__mock__/zotero/scenario" -ContentType "application/json" -Body '{"scenario":"updated"}'
```

Supported Zotero scenarios: `default`, `updated`, `trashed_and_deleted`, `mid_scan_drift`, `account_switched`, `auth_403`, `notes_denied`, `rate_limit_429`, `backoff`.

Reset both Readwise and Zotero scenarios and clear recorded requests:

```powershell
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:41732/__mock__/reset"
```

- **Read-only DB verification** via `preview_evaluate` querying `document.getElementById('logseq-folio_iframe').contentWindow.logseq.DB.datascriptQuery(...)`, and inspecting Mock API calls via `GET http://127.0.0.1:41732/__mock__/requests`.

## Evidence

Save all proof artifacts for a run under `artifacts/verify/<run-id>/` (gitignored, cross-platform, and overrideable via `FOLIO_VERIFY_ARTIFACTS_DIR`).

Proof standards:

- Exercise the real user path (UI clicks, typing, Command Palette, slash commands) — never call internal controller setters or bypass validation.
- Capture both the **action** and the **resulting state**:
  - ARIA snapshot text (`preview_snapshot(includeImage: false)`) and PNG screenshot (`preview_snapshot(save: true, includeImage: false)`, noting `save: true` returns only `screenshotPath` and invalidates prior ARIA refs; copy `screenshotPath` into `artifacts/verify/<run-id>/<feature>-<step>.png`).
  - Read-only DB Datascript query output proving created/updated `#Reference` pages, tags, properties, managed blocks, and untouched local blocks (`<feature>-db-proof.json`).
  - Mock Readwise request log from `GET http://127.0.0.1:41732/__mock__/requests` proving real HTTP traffic crossed the client boundary (`<feature>-http-proof.json`).
- **Stand-in boundary note (Web vs Desktop):** This harness runs against real Logseq DB 2.x Web (`app.logseq.com`) and Mock Readwise API. Both Desktop and Web share the same `IndexedDB -> InMemory` Catalog Cache backend (`logseq-folio-catalog-v1`). The following remain unverified by this stand-in and must be called out in reports when touched:
  1. Electron desktop `lsp://` origin persistence (`lsp://logseq.io` for Marketplace installs, `lsp://logseq.com` for unpacked dev installs).
  2. Electron desktop `logseq.Net` native main-process transport and real `https://readwise.io` response drift (covered separately by `pnpm smoke:reader` and desktop smoke runs).
  3. Traditional Markdown/file-backed graph detection (`unsupported_graph` on Desktop file graphs; Web Logseq runs DB graphs only).

## Cleanup

1. Stop only the `verify-server.ts` daemon started by this run (by its task ID via `manage_task(Action: "kill", TaskId: ...)` or its reported `pid` — never kill `node` by process name).
2. Close the preview tab opened by this run with `t3_preview_close(tabId: ...)`.
3. Rebuild a clean standard production bundle so `dist/` does not retain `VITE_FOLIO_DEV_PROBE=true` or localhost `baseUrl`:

```powershell
pnpm build
```

4. Confirm proof artifacts still exist under `artifacts/verify/<run-id>/` (or `$FOLIO_VERIFY_ARTIFACTS_DIR/<run-id>/`) after cleanup. Never delete the evidence directory during cleanup; `.cache/logseq-web/` may be kept for faster repeat runs or safely deleted as disposable cache.

## Helpers

- [`scripts/verify-server.ts`](./scripts/verify-server.ts) — Effect TS local server providing:
  - Same-origin reverse proxy to Logseq DB Web (`--upstream`, default `https://app.logseq.com`, optional static asset cache via `--cache-dir`).
  - Local plugin static mount at `/__folio__/*`.
  - Stateful Mock Readwise Reader v3 API at `/api/v2/auth/` and `/api/v3/list/` (`--token`, default `folio-verify-token`).
  - Stateful Mock Zotero Web API v3 at `/keys/current` and `/users/:userId/{collections,items,items/top,items/:key,items/:key/children,deleted}` (`--zotero-key`, default `folio-zotero-verify-key`; `--zotero-key-b`, default `folio-zotero-verify-key-b`).
  - Control & doctor endpoints: `GET /__mock__/health`, `GET /__mock__/requests`, `POST /__mock__/scenario`, `POST /__mock__/zotero/scenario`, `POST /__mock__/reset`.
  - CLI invocations:
    - Serve: `pnpm exec tsx .agents/skills/verify-logseq-folio/scripts/verify-server.ts serve --port 41732 --cache-dir .cache/logseq-web`
    - Doctor: `pnpm exec tsx .agents/skills/verify-logseq-folio/scripts/verify-server.ts doctor --port 41732`
