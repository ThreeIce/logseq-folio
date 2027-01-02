# Logseq Folio Glossary

Domain model for managing and synchronizing external references between external sources and Logseq DB, defining unified terminology for reference pages, sources, notes, highlights, and sync boundaries.

## Language

**Reference**:
A source-agnostic Logseq DB page representing an external work or piece of content (article, paper, book, movie, TV show, novel, comic, PDF, EPUB, video, email, tweet, etc.), tagged `#Reference` by default; a single page may link to multiple external sources and share common core metadata across them.
_Avoid_: Book, Article, Readwise Page

**Source**:
An external tool, service, or library that supplies references, highlights, or notes (such as Readwise Reader, Zotero, or future book, film, and media sources).
_Avoid_: Platform, Provider (in user-facing docs)

**Document**:
A top-level item in an external `Source`, mapped and anchored to one `Reference` page in Logseq DB.
_Avoid_: Item, Source file

**Document Note**:
A standalone managed note without a source-text excerpt attached to a `Document`—including whole-document notes and standalone reader annotations such as PDF sticky notes or free text (0..1 per document in Readwise Reader, 0..N in sources such as Zotero); synced exclusively with its owning source and never merged across sources.
_Avoid_: Page note, Book note, Summary

**Highlight**:
An excerpt marked within a `Document`; a standalone managed sync unit that syncs exclusively with its owning source and is never merged across sources.
_Avoid_: Clipping, Quote, Excerpt

**Highlight Note**:
A single (0..1) managed annotation child block attached to a specific `Highlight`, synced along with that highlight's owning source.
_Avoid_: Annotation, Comment

**Taxonomy Term**:
A lightweight classification value from an external `Source` (such as a Readwise tag, Zotero tag, or Zotero collection) used to organize a `Document` or `Highlight` and mapped to a referenced Logseq page (optionally preserving `/` as nested pages).
_Avoid_: Category, Folder, Tag (when referring to the cross-source abstraction rather than a Logseq class)

**Sync**:
A batch process that fetches new and updated documents matching the configured `Sync Scope` from an external `Source` and incrementally reflects them in Logseq DB, triggered either automatically on a schedule or manually via Sync Now.
_Avoid_: Import, Fetch

**Sync Scope**:
The set of filter criteria (such as having highlights, having a document note, matching sync tags, and excluding pure feed items) that determines which external documents are included in `Sync`; does not govern single-document `Import`.
_Avoid_: Admission Rule, Import Filter

**Import**:
An on-demand user action that selects a single external `Document`, writes it to Logseq DB as a `Reference` page regardless of `Sync Scope` (or idempotently updates its latest metadata, notes, and highlights if already present), and inserts a reference to that page at the current cursor position.
_Avoid_: Single-doc Sync, Manual Sync, Fetch

**Catalog Cache**:
A local-only lightweight index of external documents maintained on the current device to power on-demand search and `Import`, never written into the graph.
_Avoid_: Sync Cache, Graph Cache

**Pull Sync**:
A one-way synchronization direction that pulls updates from an external `Source` into Logseq DB.
_Avoid_: Import, Fetch

**Two-way Sync**:
A synchronization direction that, in addition to `Pull Sync`, writes edits made to managed content in Logseq DB back to the external `Source` (out of scope for now, though the data model reserves boundaries for it).
_Avoid_: Full sync

**Managed Block**:
A Logseq block created and maintained by the plugin (including container blocks and content blocks holding a `Document Note`, `Highlight`, or `Highlight Note`), identified and tracked via hidden internal anchor properties.
_Avoid_: Synced block, Plugin block

**Container Block**:
A per-role parent block unique within each `#Reference` page (`Document Notes` and `Highlights`) that receives newly added managed content from any source; anchored by a hidden role property so users can freely rename, collapse, or move it within the page.
_Avoid_: Section header, Fixed parent

**Local Block**:
A block or child block written directly by the user in Logseq (such as personal thoughts nested under a `Highlight` or `Document Note`); outside sync management and never modified or overwritten.
_Avoid_: User note, Custom block
