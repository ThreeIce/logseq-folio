# Logseq Folio 领域词汇表（GLOSSARY）

外部阅读知识库与 Logseq DB 之间的阅读资料同步领域模型，定义文献页面、来源、笔记、高亮及其同步边界的统一词汇。

## Language

**Reference（文献页面）**:
Logseq DB 中代表一篇阅读材料（文章、论文、书籍、PDF、EPUB、视频、邮件、推文等）的跨来源统一页面实体，默认带有 `#Reference` 标签；同一页面未来可关联多个外部阅读来源，其通用核心元数据可跨源共享。
_Avoid_: Book, Article, Readwise Page

**Source（外部阅读来源）**:
提供阅读材料、高亮或笔记的外部阅读工具或知识库（如一期接入的 Readwise Reader，以及未来可能扩展的 Zotero）。
_Avoid_: Platform, Provider (in user-facing docs)

**Document（外部文档）**:
某个外部阅读来源中的顶层阅读材料条目，映射并绑定到 Logseq DB 中的一个 `Reference` 页面。
_Avoid_: Item, Source file

**Document Note（文档笔记）**:
附着在文档整体上的独立受管笔记同步单元（不同来源支持单条或多条，如 Readwise Reader 为每文档 0..1 条，Zotero 为 0..N 条）；只与其归属的单一来源同步，不做跨源自动合并。
_Avoid_: Page note, Book note, Summary

**Highlight（高亮摘录）**:
在阅读材料中划取的一段原文摘录；作为独立受管同步单元，只与其归属的单一来源同步，不做跨源自动合并。
_Avoid_: Clipping, Quote, Excerpt

**Highlight Note（高亮批注）**:
附着在某条具体 `Highlight` 上的单条（0..1）受管批注子块，依附于该 `Highlight` 的归属来源同步。
_Avoid_: Annotation, Comment

**Pull Sync（单向更新同步）**:
从外部阅读来源拉取新增与变更内容，并将其增量反映到 Logseq DB 的同步过程。
_Avoid_: Import, Fetch

**Two-way Sync（双向同步）**:
在 Pull Sync 之外，还将 Logseq DB 侧对受管内容的修改写回外部来源的同步能力（当前阶段不在交付范围内，但数据模型需为其预留边界）。
_Avoid_: Full sync

**Managed Block（受管块）**:
由同步插件创建并持续维护的 Logseq 正文块（包括受管容器块，以及承载 `Document Note`、`Highlight`、`Highlight Note` 的内容块），通过隐藏的内部锚定属性识别身份并追踪变更。
_Avoid_: Synced block, Plugin block

**Container Block（受管容器块）**:
每个 `#Reference` 页面内按分区角色唯一存在的正文父块（`Document Notes` 容器块与 `Highlights` 容器块），用于承接各来源的新增受管内容；通过隐藏角色属性锚定，允许用户在页内自由改名、折叠与挪动。
_Avoid_: Section header, Fixed parent

**Local Block（本地块）**:
用户在 Logseq 中自行书写的块或子块（例如挂在某条 `Highlight` 或 `Document Note` 下的个人思考），不属于同步托管范围，同步过程永不修改或覆写。
_Avoid_: User note, Custom block
