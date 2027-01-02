# Logseq Folio

English | [简体中文](README.zh-CN.md)

**A multi-source reference manager for Logseq DB.**

Logseq Folio brings articles, papers, books, notes, and highlights from **Readwise Reader** and **Zotero** into your Logseq DB graph, and adapts to your graph layout. We plan to add more external sources over time, including books, movies, novels, and comics, so you can manage external references in one place inside Logseq DB.

Logseq Folio works only with **Logseq DB** graphs.

> [!NOTE]
> **Feedback is welcome**
>
> Logseq Folio is in early release. Every Logseq DB graph has its own conventions and external tools. Share your graph workflow, customization needs, or the next source you want us to support in [GitHub Issues](https://github.com/ThreeIce/logseq-folio/issues).

![Logseq Folio Sync Status panel showing Readwise and Zotero active over a synced Reference page](docs/images/hero-sync-status.png)

## Core principles

### One reference hub for multiple external sources

External references live across many tools. Articles and newsletters sit in Readwise Reader, academic papers and books sit in Zotero, and other works such as movies, novels, and comics live elsewhere.

Logseq Folio lets you avoid installing separate, incompatible plugins for each tool. Items from every connected source follow one consistent structure inside Logseq DB. Today Logseq Folio supports Readwise Reader and Zotero, and future sources will fit into the same model.

### Built to fit your graph

A plugin should adapt to your Logseq DB graph instead of forcing you to reorganize around fixed defaults.

- **Toggle every field.** Enable or disable each public tag and property individually so unwanted fields stay out of your graph.
- **Reuse your existing schema.** Bind any slot to a tag or property you already maintain. For example, bind authors to an existing `Creator` property, or map both Zotero tags and Zotero collections into one shared `Topic` property.
- **Override tags per source.** Share `#Reference` across every source, or assign a dedicated page or block tag to a specific source. For example, keep Readwise set to **Follow Shared** while tagging Zotero items with `#Paper`.
- **Rename freely in Logseq.** Rename any plugin-created tag or property inside Logseq at any time. Logseq Folio tracks bindings by internal identifier and keeps your display names.

![Logseq Folio Zotero Schema settings showing the #Paper tag override and existing Topic property bindings](docs/images/custom-schema.png)

### `Sync` and `Import` workflows, combined your way

Some people want annotated items to sync automatically. Others keep their graph minimal and pull in only what they cite while writing. Logseq Folio supports both workflows and lets you mix them freely:

| Workflow | Best for | How it works |
| :--- | :--- | :--- |
| **Batch `Sync`** | Automatic collection of annotated items | Configure a `Sync Scope` per source, such as items with highlights, a document note, matching sync tags, or selected Zotero collections. Run scheduled incremental sync or click **Sync Now**. |
| **On-demand `Import`** | Keeping your graph lean while citing anytime | Leave batch sync off completely. Type `/import from readwise` or `/import from zotero` in any block, search the local catalog cache, and press **Enter** to create or update the reference page and insert a page reference at your cursor. |
| **Both together** | Automatic collection plus instant exceptions | Let `Sync` maintain your annotated library, and run `/import` whenever you want to cite an item outside `Sync Scope`. If a background sync is active, `Import` pauses it safely, inserts your reference, and resumes the sync. |

![Import Picker open inside a Logseq Journal block showing local catalog search results and Imported badges](docs/images/import-workflow.png)

### Edit freely without breaking future syncs

Synced pages should behave like living notes, not read-only exports. Logseq Folio tracks managed pages and blocks with hidden anchors so you can reorganize synced content freely:

- **Rename pages locally.** Give any synced page a title that fits your graph. Future syncs keep your local page name and update only the `Title` property.
- **Reorganize containers and blocks.** Rename, collapse, or move the `Document Notes` and `Highlights` containers, or drag any synced highlight or note onto another page. Future syncs update the block in place without creating duplicates.
- **Add local notes and property values.** Write personal child blocks under any highlight or document note, and add manual values to multi-value properties such as `Author`, `Tags`, or `Collections`. Future syncs merge remote changes per source and keep your manual additions.
- **Never lose local content.** Clearing a note or deleting an item in an external source never deletes your existing page, managed block, or local notes in Logseq.

![Locally edited Reference page showing a renamed page title, renamed Key Excerpts container, and a local note under a synced highlight](docs/images/edit-freely.png)

## Migration support

Logseq Folio helps you move existing libraries without starting over. We plan to add more migration paths as we support more sources.

- **In-place migration from `logseq-zoterolocal-plugin`.** Open the **Zotero** tab to adopt legacy Zotero pages in place without deleting them. Migration keeps every page UUID, all backlinks, and all existing body blocks. It refreshes enabled metadata and annotations from Zotero cloud and removes unprotected legacy fields. A separate cleanup tool audits active references across your graph and preserves any legacy tags or properties still bound by Logseq Folio. You can then review and remove unused definitions.

## Quick start

### Install

1. Open Logseq and switch to your **Logseq DB** graph.
2. Open the toolbar menu, select **Plugins**, and open the **Marketplace** tab.
3. Search for **Logseq Folio** and click **Install**.

To install from a local build instead, clone this repository and run `pnpm install` followed by `pnpm build`. Open **Settings**, select **Advanced**, and turn on **Developer mode**. Then open **Plugins**, click **Load unpacked plugin**, and select the repository root directory.

### Set up in four steps

1. Click the Logseq Folio icon in the top toolbar. On the **Schema** tab, review the shared tags and properties, bind any existing items you want to reuse, and click **Initialize Schema**.
2. Open the **Readwise** or **Zotero** tab, paste your credential, and test the connection. Use a Readwise Access Token for Readwise Reader, or a read-only personal API key from a Zotero account with Zotero sync enabled. Credentials stay on the current device and never enter your graph.
3. Adjust source tag bindings, source properties, and `Sync Scope` as needed. Click **Initialize Schema**, then click **Enable**.
4. Open **Sync Status** to turn on **Auto sync** or click **Sync Now**, or type `/import from readwise` or `/import from zotero` directly inside any editor block.

## Development and license

Run the local checks with `pnpm`:

```sh
	pnpm install
	pnpm typecheck
	pnpm lint
	pnpm test
	pnpm build
```

For domain terminology and architecture decisions, read [docs/agents/GLOSSARY.md](docs/agents/GLOSSARY.md) and browse [docs/agents/adr/](docs/agents/adr/).

MIT License. See [LICENSE](LICENSE).
