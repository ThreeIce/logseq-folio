# Zotero Local migration and multi-value merge

Zotero Local migration adopts legacy `logseq-zoterolocal-plugin` literature pages in place—preserving page UUIDs, backlinks, body blocks, manual values on shared multi-value properties, and enabled Folio slot bindings—while offering a separate active-reference audit and dual-mode legacy schema cleanup flow under global single main-operation exclusivity.

## Sub-features

- `multi-value-3way-merge` merges all `cardinality: 'many'` public properties across Readwise and Zotero using per-source `:plugin.property.logseq-folio/sync-baseline`, preserving manual additions, restoring local manual deletions, removing remote removals, and keeping manual values when remote becomes empty.
- `recycle-bin-isolation` ignores soft-deleted pages and their child blocks during sync, duplicate conflict detection, migration candidate scanning, and legacy schema audits, while recreating soft-deleted `#Reference` pages without `customUUID` or recycled `:block/name` collisions.
- `writelane-exclusivity` enforces a single active main operation (`Sync`, `Import`, `Schema` init/save, migration, legacy schema cleanup): background/manual `Sync` defers and auto-resumes, foreground main ops reject with `MAIN_OPERATION_BUSY`, `/import` preempts `Sync` only, and graph switch aborts active exclusive ops.
- `zotero-local-migration-modal-and-run` pre-scans active legacy pages, displays the finalized `460px` confirmation modal with an `S1` compact preflight failure card (when present) and single manual-backup checkbox enabling `Start migration (N)` (or `Close` only when `0` runnable), runs in-place migration with progress + page-boundary `Cancel`, and renders an inline `AlertNotice` report (no timestamp) directly below the migration row using `C2` 2-line failure rows without reason pills.
- `legacy-schema-audit-and-cleanup` audits active graph references to `:plugin.property.logseq-zoterolocal-plugin/*` and `:plugin.class.logseq-zoterolocal-plugin/*` (ignoring `$$$views`, `:logseq.property/view-for`, and Recycle Bin entities), opens the finalized `460px` `S1 + W2` dual-mode cleanup modal (`unused_only` vs `force_all_unprotected`, no secondary force-delete modal), preserves enabled direct Folio bindings, and renders its inline report directly below the cleanup row.

## How to get to it (user POV)

- Open the Logseq Folio panel → `Zotero` tab → scroll to the **Migrate from Zotero Local** section at the bottom.
- Click **Migrate legacy Zotero pages** to pre-scan, review any blocked items, check the manual-backup confirmation checkbox, and start in-place migration.
- Click **Clean up legacy schema** to audit active references, inspect in-use and Folio-protected cards (click to open in main view, `Shift + Click` for right sidebar), check the backup/irreversibility checkbox, and run either **Clean unused only (M)** / **Confirm cleanup (N)** or **Force delete all (N)**.

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met (bundle built with `VITE_FOLIO_DEV_PROBE=true`, `VITE_FOLIO_READWISE_BASE_URL=http://localhost:41732`, and `VITE_FOLIO_ZOTERO_BASE_URL=http://localhost:41732`).
- Graph schema is initialized and Zotero is connected with `folio-zotero-verify-key`.
- Switch the mock Zotero server to the `migration` scenario: `POST http://localhost:41732/__mock__/zotero/scenario` with `{"scenario":"migration"}` (exposes top-level `MIGDOC01` + child `MIGNOT01`/`MIGATT01`/`MIGHLT01`, top-level `MIGDOC02` + `MIGNOT02`, child attachment `MIGATT01`, trashed item `MIGTRASH`, and standalone note `MIGNOTE1`).

- **Seed authentic `logseq-zoterolocal-plugin` schema and legacy pages.** In the host Logseq page context via `preview_evaluate`, invoke Logseq's plugin-scoped property and tag APIs so Logseq DB registers genuine `:plugin.property.logseq-zoterolocal-plugin/*` and `:plugin.class.logseq-zoterolocal-plugin/*` idents:
  - `await window.logseq.api.upsert_property.call({ id: 'logseq-zoterolocal-plugin' }, 'zotero-code', { type: 'default', cardinality: 'one' })` (and likewise `key`, `library-link`, `cite-key`, `doi`, `zotero-attachment-key`).
  - `await window.logseq.api.create_tag.call({ id: 'logseq-zoterolocal-plugin' }, 'Zotero')`.
  - Create a shared multi-value `Topic` property (`type: 'node'`, `cardinality: 'many'`) and rebind `Zotero Tags` to `Topic` plus `DOI` to `:plugin.property.logseq-zoterolocal-plugin/doi` (protected enabled slot) in the `Schema` tab.
  - Seed legacy pages covering:
    1. Happy path `MIGDOC01` (with `zotero-code: 'MIGDOC01'`, `cite-key`, `doi`, legacy `#Zotero` tag, manual `[[ManualTopic]]` in `Topic`, a local body block, and a child block holding `zotero-attachment-key`).
    2. Fallback locator `MIGDOC02` (`library-link: 'zotero://select/library/items/MIGDOC02'`).
    3. Recycled soft-deleted duplicate `MIGDOC01` page (to verify Recycle Bin exclusion).
    4. Preflight failure pages (duplicate against an existing Folio page, two legacy pages sharing one key, invalid key format, group-library `library-link`).
    5. Remote failure pages (`MIGATT01` child item, `MIGTRASH` trashed item, `MIGNOTE1` standalone note, missing `MISSING1`).
- **Verify migration confirmation modal (`460px`, S1 + single backup checkbox) and execution.**
  - Open `Zotero` tab and click **Migrate legacy Zotero pages**.
  - Assert the `460px` modal shows the candidate summary (without internal terms like "resuming" or "preflight failures"), an expanded `S1` yellow-dot collapsible card listing locally detected blocked pages in `C2` 2-line format (clickable page link + single frameless monospace Zotero Key on line 1; concise reason + identity-prefixed inline related links on line 2, no reason pills), and a single manual-backup checkbox.
  - Assert **Start migration (N)** is disabled until the backup checkbox is checked; check it and click **Start migration (N)**.
  - While running, verify progress count and **Cancel migration** appear under the migration row, and verify closing/reopening the panel keeps the progress or latest report visible.
- **Verify inline migration report (C2, no timestamps) and DB assertions.**
  - Wait for completion and inspect the inline `AlertNotice` directly below the migration row: assert no timestamp is rendered, failed items use `C2` 2-line rows without reason pills, duplicate legacy pages with the same key collapse into one row, and clicking a page link opens it in the main view while `Shift + Click` opens it in the right sidebar.
  - Run read-only `datascriptQuery` inside `iframe#logseq-folio_iframe`:
    - `MIGDOC01` keeps its original `:block/uuid`, local body block, and child block text while removing `zotero-attachment-key` and unprotected legacy props/tags; protected `:plugin.property.logseq-zoterolocal-plugin/doi` remains populated; `Topic` contains `[ManualTopic, ZoteroTagA, SharedTopic]` and `:plugin.property.logseq-folio/sync-baseline` records the remote node UUIDs only.
    - Failed pages remain untouched with their original legacy properties intact.
- **Verify multi-value 3-way merge & Recycle Bin recreation.**
  - Manually delete a synced tag from `Topic` on `MIGDOC01` and run `Sync Now` (confirming it is restored while `ManualTopic` stays); switch remote tags to verify incremental removal and remote-empty retention of `ManualTopic`.
  - Soft-delete a synced `#Reference` page into Logseq's Recycle Bin, then re-import or sync an updated version; confirm via `datascriptQuery` that a new active page and highlight blocks are created without `Custom block UUID already exists` or recycled `:block/name` collision.
- **Verify legacy schema audit & `S1 + W2` dual-mode cleanup modal.**
  - Open the legacy `#Zotero` tag page once (creating a `$$$views` system view reference) and leave one legacy tag with a real user body block so both `safeToDelete` and `inUse` exist alongside protected `doi`.
  - Click **Clean up legacy schema** (works even when Zotero is disconnected as long as schema is initialized and valid).
  - Assert the `460px` modal matches `S1 + W2`: concise summary, yellow-dot default-open single-line `AlertNotice` for in-use items with amber bold ref counts (excluding `$$$views` and Recycle Bin), gray-dot default-collapsed single-line `AlertNotice` for Folio-protected items (hidden when 0), `W2` rows (`[Tag]`/`[Prop]` pill, clickable name, short suffix, full `ident` in `title`), single backup/irreversibility checkbox, and footer buttons `[Cancel]`, `[Force delete all (N)]` (danger outline), `[Clean unused only (M)]` (primary black) with no second confirmation modal.
  - Check the box, click **Clean unused only (M)**, and confirm the inline cleanup report appears directly below the cleanup row (separate from the migration report) with safe items deleted and in-use + protected items intact.
  - Reopen **Clean up legacy schema**, check the box, click **Force delete all (N)**, and confirm via `datascriptQuery` that unprotected in-use legacy items are hard-deleted while the Folio-protected `doi` property remains intact.
- **Proof.** Capture ARIA snapshots and screenshots (`preview_snapshot(save: true)`) for the migration confirmation modal, inline migration report, cleanup modal (`inUse + protected` and `allSafe` modes), and inline cleanup report, plus read-only Datascript JSON and `GET /__mock__/requests` under `artifacts/verify/<run-id>/`.

## Gotchas

- `window.logseq.api.upsert_property.call({ id: 'logseq-zoterolocal-plugin' }, ...)` must be called in the host Logseq window (not inside `iframe#logseq-folio_iframe`), because Logseq DB binds the `:plugin.property.<id>/` namespace from `this.id`.
- Opening a legacy Tag page in Logseq UI creates system blocks on `$$$views` referencing the tag, and `removeBlockProperty` on `default` / `url` properties leaves orphaned property-value entities carrying internal `:logseq.property/created-from-property` ref edges; the audit intentionally excludes `$$$views`, `:logseq.property/view-for`, and `:logseq.property/created-from-property` so viewing a tag or migrating a legacy property never falsely marks it `inUse` or double-counts usages.
- Switching `POST /__mock__/zotero/scenario` to `auth_403` during migration triggers `aborted_auth` and disconnects Zotero (`token_invalidated`); reset via `POST /__mock__/reset` and re-verify the Zotero API key before running subsequent Zotero checks.
- When `runnableCount === 0` (either zero candidates or all candidates blocked in preflight), the migration confirmation modal omits the backup checkbox and renders only `[Close]`.
