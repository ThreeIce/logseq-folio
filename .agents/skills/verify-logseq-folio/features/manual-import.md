# Manual import

Manual import lets a user trigger `/import from readwise` in any Logseq block, search the local Catalog Cache (backed by IndexedDB with in-memory fallback), import any single document regardless of Sync Scope, and insert a UUID-anchored reference at the editing cursor.

## Sub-features

- `catalog-build-idb` builds and persists the Local Catalog Cache in IndexedDB (`logseq-folio-catalog-v1`).
- `picker-open-and-search` opens the Import Picker via `/import from readwise` and filters documents by title, author, or domain.
- `import-bypass-scope` imports `Effect Runtime Notes` even though it has no highlights or document note and was excluded from Sync Scope.
- `import-insert-ref` writes or updates the `#Reference` page and inserts a `[[<uuid>]]` reference into the active block without losing cursor context.
- `import-reimport-and-renamed-page` displays the `Imported` pill and `Local:` renamed title for an already-imported `#Reference` page, updating it idempotently by UUID anchor without creating duplicates.
- `import-preempts-sync` preempts an active `slow_paginated` pull sync when confirming a single-document import.
- `import-pure-feed-toggle` keeps `Daily RSS Digest` hidden by default and surfaces it after enabling `Include pure Feed items`.

## How to get to it (user POV)

- Inside an editing block on any Logseq page, type `/import from readwise` and press `Enter`.
- Open the Logseq Folio panel → `Readwise` tab → click `Build Local Cache` / `Rebuild Local Cache` or toggle `Include pure Feed items`.

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met and `initialize-and-settings` has initialized the graph with token `folio-verify-token`.
- Mock server is in `scenario: "default"`.

- **Build Catalog Cache (proves IndexedDB persistence).** Open the Logseq Folio panel → `Readwise` tab → click `Build Local Cache`. Wait until the cache status shows `Ready · 3 docs · Excludes pure Feed` with no error alert. Verify via read-only `preview_evaluate` that IndexedDB database `logseq-folio-catalog-v1` contains the cached JSON entries.
- **Verify zero-request hot reload from IndexedDB.** Reset recorded requests (`POST /__mock__/reset`), close the panel, open `Plugins`, toggle `Logseq Folio` OFF (confirm `iframe#logseq-folio_iframe` is removed), snapshot, and toggle it back ON. Reopen `Readwise` and confirm `Ready · 3 docs` appears immediately while `GET /__mock__/requests` has `0` requests.
- **Open Import Picker via slash command.** Close the panel, click `.block-add-button >> nth=0` on the Journal page to focus `textarea.normal-block >> nth=0`, type `Reading: /import from readwise`, take `preview_snapshot`, and click the slash menu item `import from readwise` (`generic "logseq-folio"`). Take `preview_snapshot`. Dialog `Import from Readwise Reader` (`role=dialog`) opens with focus in `textbox "Search Readwise Reader documents"` and lists the 3 cached documents.
- **Search out-of-scope document.** Type `Effect Runtime` in the picker search input. The listbox narrows to `Effect Runtime Notes` (`role=option`).
- **Import and verify reference insertion.** Press `Enter` (or click `Effect Runtime Notes`). The picker closes automatically and inserts `[[<uuid>]]` into the active Journal block (`Reading: [[Effect Runtime Notes]]`). Wait ~300ms after the dialog closes before querying DB because reference insertion settles after `hideMainUI`.
- **Verify DB page and block reference.** Run read-only `preview_evaluate` with `datascriptQuery` to confirm `Effect Runtime Notes` now exists as a `#Reference` page in the DB and the journal block's `:block/refs` links directly to that page entity ID.
- **Verify re-import and locally renamed `#Reference` page.** Rename an imported `#Reference` page locally using `sdk.Editor.updateBlock(pageUuid, 'Designing Deep Modules (Renamed Local)')` (Logseq DB 2.x renames pages via `updateBlock`, not `renamePage`), focus a new Journal block, open `/import from readwise`, and inspect the option. Confirm it displays `● Imported`, `· Local: Designing Deep Modules (Renamed Local)`, and `↵ Update & Ref`. Press `Enter` to re-import and confirm via `datascriptQuery` that only 1 `#Reference` page exists for that document (same entity ID / UUID) and the new Journal block links to it.
- **Verify import preempts active sync.** Switch mock server to `{"scenario":"slow_paginated","delayMs":1500}`, trigger `Logseq Folio: Sync Now` via Command Palette, immediately open `/import from readwise` in a Journal block, and confirm importing a document while sync is running. Verify the import completes cleanly and inserts the `[[<uuid>]]` reference without error. Restore `POST /__mock__/reset`.
- **Verify pure feed toggle and Rebuild Local Cache.** Reopen Settings → `Readwise`, toggle `Include pure Feed items` ON, click `Save Settings` (confirm `4 docs · Includes pure Feed`), then click `Rebuild Local Cache` and confirm IndexedDB contains all 4 titles including `Daily RSS Digest`.
- **Proof.** Capture the Import Picker snapshot/screenshot, IndexedDB key presence check, DB page + `:block/refs` query JSON, and `/__mock__/requests` trace under `artifacts/verify/<run-id>/`.

## Gotchas

- Catalog Cache persists in IndexedDB (`logseq-folio-catalog-v1`) on both Logseq Desktop and Logseq Web, falling back to in-memory storage only when IndexedDB is unavailable or blocked. Confirm no `CatalogStorageError` alert appears in the `Readwise` tab.
- The slash command `/import from readwise` requires the editor cursor to be inside an editable block; if triggered outside a block or before initialization, Logseq shows a warning toast and redirects to Settings.
- Do not press `Escape` while an import is actively running; the picker intentionally guards against mid-write dismissal.
