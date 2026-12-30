# Schema controls and DB probes

Schema controls let a user inspect and customize how Logseq Folio maps `#Reference`, `#DocumentNote`, `#Highlight`, and their properties in the current DB graph, while the built-in Dev Probes exercise low-level Logseq DB host contracts.

## Sub-features

- `schema-inspect` renders all public tag and property slots with their types, cardinality, and current bindings.
- `schema-toggle-and-confirm` requires explicit confirmation before saving schema binding or enablement changes on an initialized graph.
- `schema-rebind-existing-and-backfill` discovers a newly created user property via `Refresh schema`, rebinds a compatible property slot to it, and backfills already-synced `#Reference` pages on the next sync.
- `probe-phase0` executes `Logseq Folio [Dev]: Run Phase-0 Smoke Probe` (`A1–A7, A10`) and records a report page and `window.__FOLIO_SMOKE_REPORT__`.
- `probe-v2` executes `Logseq Folio [Dev]: Run v2 Import Contract Probe` (`A11–A14`) and records `window.__FOLIO_V2_PROBE_REPORT__`.

## How to get to it (user POV)

- Open the Logseq Folio panel → `Schema` tab.
- Open Command Palette (`Ctrl+Shift+P`) and choose `Logseq Folio [Dev]: Run Phase-0 Smoke Probe` or `Logseq Folio [Dev]: Run v2 Import Contract Probe`.

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met (bundle built with `VITE_FOLIO_DEV_PROBE=true`).

- **Inspect Schema tab.** Open the Logseq Folio panel and click `Schema`. Take `preview_snapshot`. Verify regions for Reference Page, Document Note Block, and Highlight Block list checkboxes (`#Reference`, `#DocumentNote`, `#Highlight`, `Tags`, `Reader URL`, etc.) and slot selector buttons showing `Default`.
- **Verify rebind confirmation dialog.** On an initialized graph, toggle an optional property checkbox (for example, `Enable Reader URL (highlightReaderUrl)`), then click `Save Settings`. Confirm the confirmation dialog appears before writing schema changes; cancel to leave baseline unchanged or confirm and verify `Settings saved`.
- **Verify rebind to existing custom property and backfill.** Create a compatible custom DB property (for example, `my-custom-summary`, type `default`, cardinality `one` via `sdk.Editor.upsertProperty`), click `Refresh Schema` in the `Schema` tab, scroll `Property slot Summary (summary)` into view and select `my-custom-summary`, click `Save Settings`, and click `Confirm & Save` on the rebind confirmation dialog. Verify the button updates to `→ my-custom-summary▾`, run `Sync Now` (against an updated timestamp such as `slow_paginated` with `delayMs: 0`), and confirm via `datascriptQuery` by page UUID that the already-synced `#Reference` page now carries `:plugin.property.logseq-folio/my-custom-summary` while preserving existing `:plugin.property.logseq-folio/summary`.
- **Run Phase-0 Smoke Probe.** Close the panel, press `Ctrl+Shift+P`, and click `text=Logseq Folio [Dev]: Run Phase-0 Smoke Probe`. Wait for `window.__FOLIO_SMOKE_REPORT__` inside `iframe#logseq-folio_iframe`. Assert all 8 assumptions (`A1, A2, A3, A4, A5, A6, A7, A10`) have `status: "passed"`.
- **Run v2 Import Contract Probe (post-init).** Press `Ctrl+Shift+P` and click `text=Logseq Folio [Dev]: Run v2 Import Contract Probe`. Wait for `window.__FOLIO_V2_PROBE_REPORT__`. Assert all 4 assumptions (`A11`, `A12`, `A13`, `A14`) have `status: "passed"` and `A13` reports `exactStringEqual: true` and `cleanupVerified: true`.
- **Proof.** Capture the `Schema` tab screenshot/snapshot and save `__FOLIO_SMOKE_REPORT__` / `__FOLIO_V2_PROBE_REPORT__` JSON summaries under `artifacts/verify/<run-id>/`.

## Gotchas

- `A14` queries `:plugin.property.logseq-folio/source-anchors`; running the v2 probe before initializing the graph fails `A14` because the schema property has not been created yet.
- `A13` in `smoke-probe.ts` writes and deletes a 1MB JSON payload through `makeIndexedDbCatalogStoragePort()` (`logseq-folio-catalog-v1`), matching the plugin's actual Catalog Cache storage backend on both Desktop and Web.
- Dev probe commands are excluded from standard `pnpm build` output; confirm `VITE_FOLIO_DEV_PROBE=true` was set when building the verification bundle.
