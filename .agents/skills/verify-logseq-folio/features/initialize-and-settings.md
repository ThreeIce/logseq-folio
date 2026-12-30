# Initialize and settings

Initialize and settings lets a user open the Logseq Folio panel, test their Readwise Access Token, configure Sync Scope and Import preferences, and initialize the plugin's DB schema and config page in the current Logseq DB graph.

## Sub-features

- `panel-open` opens the 3-tab settings dialog from the toolbar button and Command Palette.
- `init-empty-token-guard` blocks initialization when no Readwise token is entered and redirects to the `Readwise` tab with an alert.
- `token-test` validates invalid (`401`) and valid (`204`) Readwise tokens via `Test Connection`.
- `init-schema` initializes `#Reference`, `#Highlight`, `#DocumentNote`, default properties, and the hidden config page, transitioning the plugin to `enabled`.
- `settings-save` persists edited Readwise rules (such as adding a Sync tag or toggling `Include pure Feed items`) and shows a saved confirmation.

## How to get to it (user POV)

- Click the Logseq Folio icon button in the Logseq top-right toolbar.
- Open Command Palette (`Ctrl+Shift+P`) and choose `Logseq Folio: Open Panel`.

## Driving it with T3 preview

Preconditions:

- Baseline preconditions from `features/README.md` are met on a fresh `logseq_db_Demo` graph (`scenario: "default"`).
- `logseq-folio` is loaded and shows toolbar tooltip `Logseq Folio: Not enabled (click to open settings)`.

- **Open panel from toolbar.** Click `.logseq-folio-toolbar-btn`. Run `preview_act(action: "click", selector: ".logseq-folio-toolbar-btn")` and `preview_snapshot`. Dialog `Logseq Folio Settings and Sync` opens on `Sync Status` showing `Not initialized`, `Configure`, and `Initialize`.
- **Verify empty-token guard.** Click `Initialize` (`aria-ref` for button `Initialize`). The active tab switches to `Readwise` and an `alert` displays `Enter your Readwise Access Token before initializing.`.
- **Test invalid token.** Focus the `Readwise Access Token` input (`#folio-readwise-token` or its `aria-ref`), type `wrong-token`, and click `Test Connection`. An error notice appears indicating token rejection (`HTTP 401`) and `GET /__mock__/requests` records `/api/v2/auth/` with status `401`.
- **Test valid token.** Replace the token field with `folio-verify-token` (`clear: true`) using its `aria-ref` and click `Test Connection`. A success notice (`Connection verified (Readwise token is valid)`) confirms the connection is valid and `GET /__mock__/requests` records `/api/v2/auth/` with status `204`.
- **Initialize graph.** Click `Initialize`. The panel transitions to `Sync Status` showing `Initialized · Auto-sync paused`, `Sync Now`, and `Enable Auto-Sync`, and the toolbar badge switches from disabled to enabled.
- **Verify persisted DB schema.** Run read-only `preview_evaluate` with `datascriptQuery` for `:logseq.class/Tag` and `:logseq.class/Property`. Confirm tags `Reference`, `DocumentNote`, `Highlight` and `:plugin.property.logseq-folio/config` exist in the graph.
- **Verify Command Palette entry.** Press `Escape` to close the panel, press `Ctrl+Shift+P`, click `text=Logseq Folio: Open Panel`. The dialog reopens in the initialized state.
- **Proof.** Capture `preview_snapshot(save: true)` right after initialization and save the DB query output and `/__mock__/requests` trace under `artifacts/verify/<run-id>/`.

## Gotchas

- Clicking `Initialize` on `Sync Status` without a token intentionally jumps to the `Readwise` tab; take a fresh `preview_snapshot` after the tab switches so refs match the new DOM.
- The token input defaults to `type="password"` and is stored per graph in `sdk.settings`, never in graph pages or logs.
- After `Initialize` succeeds, auto-sync starts paused until the user explicitly clicks `Enable Auto-sync` or triggers `Sync Now`.
