# Logseq Folio

简体中文 | [English](README.md)

**面向 Logseq DB 的多源外部资料管理器。**

Logseq Folio 可以把你在 **Readwise Reader** 与 **Zotero** 中的文章、论文、书籍和笔记摘录汇入 Logseq DB 图谱，并贴合你自己的图谱规划持续维护。我们的目标不止于这两个工具，后续也打算逐步接入书籍、影视、小说、漫画等更多外部来源，帮你把分散在各处的外部资料统一管理在 Logseq DB 里。

仅适用于 **Logseq DB** 图谱。

> [!NOTE]
> **欢迎反馈你的使用习惯与需求**
>
> Logseq Folio 正处于早期推广与迭代阶段。每个人的 Logseq DB 图谱规划和外部工具组合都不同，非常欢迎在 [GitHub Issues](https://github.com/ThreeIce/logseq-folio/issues) 告诉我们你的图谱结构、自定义习惯，或者最希望接入的下一个外部来源（书影音、阅读器、文献工具等）。

![Logseq Folio 多源同步状态面板，展示 Readwise 与 Zotero 独立运行](docs/images/hero-sync-status.png)

## 核心理念

### 一个资料中枢，连接多种外部来源

外部资料常常散落在不同平台：文章与 Newsletter 在 Readwise Reader，学术论文与书籍在 Zotero，日常还有影视、小说、漫画等各种内容。

Logseq Folio 希望让你不必为每个平台各装一套互不兼容的插件。不同来源的资料在 Logseq DB 中沿用同一套清晰结构，当前支持 Readwise Reader 与 Zotero，未来新接入的外部来源也会自然汇入同一套资料体系。

### 高度可自定义，融入你的图谱规划

好的插件应该适配你的图谱，而不是强迫你推翻原有结构去迁就插件。

- **按需开关字段**：每个公开 Tag 与属性都支持独立启停，不需要的字段不会强行写入。
- **直接复用已有 Schema**：任意槽位都可以绑定你图谱中已有的 Tag 或属性。例如把作者绑定到你现有的 `Creator`，或者把 Zotero 标签和目录一起汇入同一个 `Topic` 属性。
- **按来源覆写 Tag**：你可以让所有来源共用 `#Reference`，也可以为单个来源单独指定页面或块 Tag（例如 Readwise 跟随共享 `#Reference`，Zotero 文献单独打上 `#Paper`）。
- **尊重原生重命名**：随时可以在 Logseq 里把插件创建的 Tag 或属性改成自己顺手的名字，插件始终按内部标识识别，不会覆写你的命名。

![Logseq Folio Zotero Schema 自定义界面，展示覆写 #Paper 与绑定已有 Topic 属性](docs/images/custom-schema.png)

### `Sync` 与 `Import` 双工作流，随你组合

有人喜欢让有价值的资料自动沉淀进图谱，也有人希望图谱绝对克制、只收当前正在写的东西。Logseq Folio 完整支持两种工作流，且可以自由搭配：

| 工作流 | 适合的使用方式 | 实际体验 |
| :--- | :--- | :--- |
| **批量 `Sync`** | 按条件自动沉淀精读内容 | 自定义 `Sync Scope`（例如仅同步含高亮、含笔记、带指定同步标签或位于指定 Zotero 目录的条目），支持定时后台增量同步与一键 **Sync Now**。 |
| **按需 `Import`** | 保持图谱克制，随写随引 | 可以完全不开批量同步。在任意块写作时输入 `/import from readwise` 或 `/import from zotero`，通过本机缓存秒搜全库，回车立即创建或刷新资料页并在光标处插入页面引用。 |
| **两者并行** | 自动沉淀 + 随时破例引用 | 日常靠 `Sync` 自动维护精读库；写笔记时想引用一篇不在 `Sync Scope` 内的资料，直接 `/import` 即可。即使后台正在同步，`Import` 也会在安全边界优先完成插链，不打断写作。 |

![编辑器中触发 /import from readwise 按需搜索导入并插入页面引用](docs/images/import-workflow.png)

### 放心改、放心整理，同步内容也是活笔记

同步进 Logseq 的资料不该是一碰就坏的“只读备份”。Logseq Folio 为每个受管页面和受管块维护隐藏锚点，你可以像对待普通笔记一样自由整理它们：

- **放心改页面名**：把标题重命名成更符合你习惯的本地名称，后续同步会尊重你的页面标题，只更新 `Title` 属性。
- **放心拆结构与挪块**：重命名、折叠或移动 `Document Notes` 和 `Highlights` 分区，甚至把单条高亮或笔记拖到图谱里的其他任何页面。远端修改时，插件仍能找到它并原地更新，不会重复创建。
- **放心写本地思考与补属性**：在任意高亮或笔记下自由写自己的子块思考，或在作者、标签、目录等多值属性里手工补充你自己的条目。后续同步按来源增量合并，只同步远端变化，绝不覆盖你的本地笔记和手工补充。
- **永不自动删本地内容**：即使你在外部平台清空了笔记或删除了条目，Logseq Folio 也绝不自动删除你图谱中已有的页面、笔记块或本地思考。

![本地整理后的 Reference 页面，展示本地改名标题、改名分区与高亮下本地笔记和平共存](docs/images/edit-freely.png)

## 迁移支持

Logseq Folio 希望让你平滑过渡现有资料库，而不必推倒重来。未来会随着更多来源的接入持续扩展迁移能力。

- **从 `logseq-zoterolocal-plugin` 原地迁移**：在 **Zotero** 页签内置迁移工具，无需删除旧文献页。迁移会原地保留每张页面的 UUID、全图谱反向链接与已有正文块，从 Zotero 云端刷新最新元数据与批注，并清理不再需要的旧插件字段；另附独立的旧 Schema 清理工具，先审计全图谱活跃引用、自动保护当前 Folio 仍在使用的绑定项，再由你确认清理。

## 快速起步

### 安装

1. 打开 Logseq 并切换到你的 **Logseq DB** 图谱。
2. 打开右上角菜单，进入 **Plugins → Marketplace**。
3. 搜索 **Logseq Folio** 并点击 **Install**。

如需从源码本地加载，可在克隆仓库后运行 `pnpm install && pnpm build`，在 Logseq 开启 **Settings → Advanced → Developer mode**，通过 **Plugins → Load unpacked plugin** 选择仓库根目录。

### 四步上手

1. 点击顶部工具栏的 Logseq Folio 图标，在 **Schema** 页签确认你需要的公共 Tag 与属性（可直接绑定图谱已有项），点击 **Initialize Schema**。
2. 打开 **Readwise** 或 **Zotero** 页签，粘贴本机凭证（Readwise Access Token，或开启 Zotero 云同步的个人库只读 API Key）并测试连接。凭据仅保存在当前设备，绝不写入图谱。
3. 按需调整该来源的 Tag 映射、专属属性与 `Sync Scope`，点击 **Initialize Schema**，随后点击 **Enable** 启用来源。
4. 前往 **Sync Status** 开启 **Auto sync** 或点击 **Sync Now**，或者直接在任意编辑器块中输入 `/import from readwise` / `/import from zotero` 随写随引。

## 开发与许可

```sh
	pnpm install
	pnpm typecheck
	pnpm lint
	pnpm test
	pnpm build
```

领域术语与架构决策见 [docs/agents/GLOSSARY.md](docs/agents/GLOSSARY.md) 与 [docs/agents/adr/](docs/agents/adr/)。

MIT License，详见 [LICENSE](LICENSE)。
