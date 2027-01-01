# Logseq Folio verification map

This directory is the maintained source for verifying the user-facing behavior of `logseq-folio`. Read this index before driving the plugin, then follow the matching feature file.

## Baseline preconditions

- Build the verification bundle with `VITE_FOLIO_DEV_PROBE=true` and `VITE_FOLIO_READWISE_BASE_URL=http://localhost:41732`.
- Launch `.agents/skills/verify-logseq-folio/scripts/verify-server.ts serve --port 41732 --token folio-verify-token`.
- Run `verify-server.ts doctor --port 41732` and require `"ok": true`.
- Open `http://localhost:41732` in T3 Preview, wait for `Journal` to render on the fresh `logseq_db_Demo` DB graph, enable Developer mode, and load `http://localhost:41732/__folio__/` via `Load plugin from web url`.
- Confirm `LSPluginCore._registeredPlugins.get('logseq-folio').loaded === true` and `.logseq-folio-toolbar-btn` is visible.
- Never drive a tab or server not started by this verification run.

## Driving conventions

- Start every recipe from a clean baseline (`POST /__mock__/reset`, fresh or clean graph state) unless its preconditions state otherwise.
- Prefer ARIA refs from `preview_snapshot` and accessible role/name locators over CSS selectors or coordinates.
- Capture read-only DB assertions via `datascriptQuery` inside `iframe#logseq-folio_iframe` and inspect recorded HTTP calls via `GET /__mock__/requests`.
- Store all proof files under `artifacts/verify/<run-id>/` (gitignored; overrideable via `FOLIO_VERIFY_ARTIFACTS_DIR`) and keep them intact after cleanup.

## Proof and skip reporting

- Capture both the user action and the resulting state, not only the final screen.
- UI proof includes an ARIA snapshot and a saved screenshot (`preview_snapshot(save: true)`) showing Logseq Folio state.
- Mutation proof includes a read-only Datascript query of the persisted graph entities (pages, tags, properties, managed blocks, local blocks) plus the Mock Readwise `/__mock__/requests` trace.
- Report any unreachable path with the attempted step and unmet precondition. Never weaken a journey to force a pass.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing user-visible behavior, followed by four H2 sections in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with T3 preview`
4. `Gotchas`

## Features

- [Initialize and settings](./initialize-and-settings.md) covers opening the panel, empty-token guard, token connection test, first-time DB schema initialization, and saving Readwise settings.
- [Pull sync](./pull-sync.md) covers manual `Sync Now`, Sync Scope admission rules, title collision disambiguation, special-character title sanitization, incremental updates preserving local user blocks, `Auto-sync` toggle, paginated sync + mid-sync `Cancel`, and `429`/`500`/`401` error handling.
- [Manual import](./manual-import.md) covers `/import from readwise`, IndexedDB-backed Catalog Cache, searching and importing out-of-scope documents, re-importing already-synced or locally renamed pages, preempting an active sync, and inserting UUID references at the editor cursor.
- [Schema controls and DB probes](./schema-controls.md) covers inspecting and toggling schema slots, rebinding to existing custom properties with backfill confirmation, and running the built-in Phase-0 and v2 DB contract probes.
- [Graph lifecycle and i18n](./graph-lifecycle-and-i18n.md) covers multi-graph switching isolation, `device_join` recovery when local settings are cleared on an initialized graph, and `en` / `zh-CN` UI localization switching.
- [Zotero Local migration and multi-value merge](./zotero-local-migration.md) covers multi-value 3-way merged incremental sync, Recycle Bin isolation, global `WriteLane` exclusivity, Zotero Local in-place migration confirmation/reporting, and legacy schema active-reference audit and dual-mode cleanup.
