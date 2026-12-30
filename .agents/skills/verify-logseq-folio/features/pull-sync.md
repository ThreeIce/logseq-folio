# Pull sync

Pull sync fetches eligible Readwise Reader documents matching Sync Scope, creates or idempotently updates `#Reference` pages with their Document Notes and Highlights while preserving Local Blocks, and surfaces auth or rate-limit errors cleanly.

## Sub-features

- `sync-manual-initial` runs a manual `Sync Now` from `Sync Status` and Command Palette, creating `#Reference` pages for in-scope documents only.
- `sync-scope-filter` excludes pure RSS feed items and untagged documents without highlights or notes, and admits tagged documents when matching `Sync tags` are configured.
- `sync-title-collision` avoids overwriting a pre-existing non-`#Reference` page named `Duplicate Collision Study` by creating a disambiguated `#Reference` page.
- `sync-incremental-preserve-local` pulls updated highlights, notes, and special-character titles (`API/Edge: [[Notes]] #1`) in the `updated` scenario while leaving user-authored Local Blocks intact.
- `sync-auto-and-cancel` toggles `Enable Auto-sync` / `Pause Auto-sync`, verifies multi-page `nextPageCursor` traversal, and cancels an in-flight `slow_paginated` sync cleanly.
- `sync-rate-limit-429` backs off on HTTP `429` (`Retry-After: 1`) and completes successfully on retry.
- `sync-server-500` surfaces upstream HTTP `500` failure in `Last sync` without disabling the graph and recovers on the next sync.
- `sync-auth-401` transitions to a disabled error state when Readwise returns HTTP `401`.

## How to get to it (user POV)

- Open the Logseq Folio panel → `Sync Status` tab → click `Sync Now`.
- Open Command Palette (`Ctrl+Shift+P`) and choose `Logseq Folio: Sync Now`.

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met and `initialize-and-settings` has initialized the graph with token `folio-verify-token`.
- Mock server is in `scenario: "default"` (`POST /__mock__/reset`).

- **Pre-seed title collision page.** Before the first sync, create an ordinary page named `Duplicate Collision Study` (without `#Reference`) via Logseq UI or `sdk.Editor.createPage('Duplicate Collision Study', undefined, { redirect: false })`.
- **Run initial Sync Now.** Open the panel on `Sync Status` and click `Sync Now`. Wait until the syncing progress indicator clears and `Last sync` shows `Completed · <N> created` (note `createdPages` counts both `#Reference` pages and linked Author/Tag node pages created).
- **Verify Sync Scope and collision disambiguation in DB.** Run read-only `preview_evaluate` querying `#Reference` pages and their child blocks via `datascriptQuery`. Confirm:
  - `Designing Deep Modules` exists with Document Note (`Core reference for interface depth.`), Highlight (`A deep module provides powerful functionality behind a simple interface.`), and Highlight Note (`Keep the verification seam narrow.`).
  - The pre-existing `Duplicate Collision Study` page remains untouched (no `#Reference` tag), while a separate disambiguated `#Reference` page holds `doc_folio_04` and its Document Note (`Verify UUID-anchored updates.`).
  - `Effect Runtime Notes` (no highlights/notes, tag `logseq` not yet configured) and `Daily RSS Digest` (pure feed) were NOT created.
- **Seed a Local Block and test incremental update + special-character title.** Insert a user child block under the synced highlight block (simulating a user note in Logseq), switch the mock server to `{"scenario":"updated"}`, and trigger `Sync Now` (via `Ctrl+Shift+P` → `Logseq Folio: Sync Now`). Confirm via `datascriptQuery` that:
  - `Designing Deep Modules` reflects the revised Document Note, revised highlight text, and new second highlight (`Incremental sync must preserve local user blocks.`), AND the user's Local Block is still present and unmodified.
  - `doc_folio_05` (`API/Edge: [[Notes]] #1`) was created as a `#Reference` page with sanitized title and its highlight intact.
- **Verify Auto-sync toggle, multi-page pagination, and mid-sync Cancel.**
  - Click `Enable Auto-Sync` on `Sync Status`, confirm status changes to `Auto-sync active`, then click `Pause Auto-Sync` and confirm it returns to `Initialized · Auto-sync paused`.
  - Switch mock server to `{"scenario":"slow_paginated","delayMs":5000}`, click `Sync Now`, take a snapshot while syncing to locate `Cancel`, and click `Cancel`. Confirm `Last sync` shows `Cancelled · No changes written` and the plugin returns to `Initialized · Auto-sync paused`.
  - Switch mock server to `{"scenario":"slow_paginated","delayMs":200}`, click `Sync Now`, and wait for completion. Confirm `GET /__mock__/requests` recorded multiple `/api/v3/list/` pages (`pageCursor=page_2`, `pageCursor=page_3`).
- **Verify HTTP 429 retry.** Switch mock server to `{"scenario":"rate_limit_429"}` and click `Sync Now`. Confirm sync succeeds after retry and `GET /__mock__/requests` shows a `429` followed by `200`.
- **Verify HTTP 500 error and recovery.** Switch mock server to `{"scenario":"server_500"}` and click `Sync Now`. Confirm `Sync Status` shows an error alert (`role=alert`) while keeping the graph enabled (not disabled). Reset to `default` and confirm a subsequent `Sync Now` succeeds cleanly.
- **Verify HTTP 401 handling.** Switch mock server to `{"scenario":"auth_401"}` and click `Sync Now`. Confirm the panel displays the token-invalidated disabled/error state and the toolbar badge shows the error dot (`.logseq-folio-dot--error`). Restore `POST /__mock__/reset` afterwards.
- **Proof.** Capture ARIA snapshot, screenshot, DB query JSON (showing managed blocks, collision disambiguation, sanitized title, and preserved local block), and `/__mock__/requests` JSON under `artifacts/verify/<run-id>/`.

## Gotchas

- `Sync Now` advances the per-graph `updatedAfter` cursor on success; to re-sync earlier timestamps on the same graph, use `scenario: "updated"` (which bumps `updated_at`) or start a fresh tab/graph.
- `rate_limit_429` sleeps for `Retry-After` (1 second in mock); wait for the `Last sync` summary rather than assuming immediate completion.
- After testing `auth_401`, the plugin enters `disabled` (`token_invalidated`); re-verify the token or reset before running subsequent features.
