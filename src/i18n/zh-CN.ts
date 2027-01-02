import type { LifecycleStatusName } from './descriptors';
import type { I18nDictionary } from './dictionary';

const zhCNLifecycleStatuses: Readonly<Record<LifecycleStatusName, string>> = {
  booting: '正在检测图谱',
  unsupported_graph: '图谱不受支持',
  uninitialized: '未初始化',
  initializing: '正在初始化',
  invalid_config: '配置无效',
  ready: '已就绪',
  disconnected: '未连接',
  idle: '空闲',
  queued: '排队中',
  syncing: '同步中',
  importing: '导入中',
  disabled: '已停用',
  enabled: '已启用',
};

export const zhCNMessages = {
  commands: {
    syncNow: 'Logseq Folio: 立即同步',
    openPanel: 'Logseq Folio: 打开面板',
    importFromZotero: 'import from zotero',
  },
  toolbar: {
    unsupportedGraph: 'Logseq Folio: 当前图谱不受支持（仅支持 Logseq DB）',
    syncing: (processedDocs, totalDocs) =>
      `Logseq Folio: 正在同步（${processedDocs}/${totalDocs}）`,
    syncingSource: (sourceLabel, processedDocs, totalDocs) =>
      `Logseq Folio: 正在同步 ${sourceLabel}（${processedDocs}/${totalDocs}）`,
    importing: (title) => `Logseq Folio: 正在导入《${title}》...`,
    importingSource: (sourceLabel, title) =>
      `Logseq Folio: 正在从 ${sourceLabel} 导入《${title}》...`,
    initializing: 'Logseq Folio: 正在初始化配置...',
    savingSchema: 'Logseq Folio: 正在保存 Schema 配置...',
    migratingZotero: 'Logseq Folio: 正在从 Logseq Zotero Local 迁移...',
    cleaningLegacySchema: 'Logseq Folio: 正在清理旧 Schema...',
    booting: 'Logseq Folio: 正在加载...',
    uninitialized: 'Logseq Folio: 图谱尚未初始化（点击打开设置面板）',
    pendingSchemaInit: 'Logseq Folio: 图谱 Schema 有待初始化项（点击打开设置面板）',
    invalidConfig: 'Logseq Folio: 图谱共享配置无效（点击打开设置面板）',
    disabledError: 'Logseq Folio: 同步已暂停，请检查配置或 Token',
    disabledIdle: 'Logseq Folio: 未启用（点击打开设置面板）',
    lastSyncFailed: 'Logseq Folio: 上次同步失败（点击查看详情）',
    partialFailure: 'Logseq Folio：上次同步存在失败项，点击查看',
    warning: 'Logseq Folio：存在重复项或告警，点击查看',
    enabled: 'Logseq Folio: 已启用同步（点击打开面板）',
  },
  alerts: {
    expand: '展开详情 ▾',
    collapse: '收起 ▴',
    dismiss: '忽略',
  },
  duplicateConflicts: {
    kinds: {
      page: '页面',
      document_note: '笔记块',
      highlight: '高亮块',
      highlight_note: '批注块',
      container: '容器块',
    },
    containerRoles: {
      documentNotes: 'Document Notes',
      highlights: 'Highlights',
    },
    headerTitle: ({ page, block, container }) => {
      const total = page + block + container;
      if (page > 0 && block === 0 && container === 0) {
        return `发现 ${page} 个重复页面，已跳过同步`;
      }
      if (block > 0 && page === 0 && container === 0) {
        return `发现 ${block} 个重复块，已跳过同步`;
      }
      if (container > 0 && page === 0 && block === 0) {
        return `发现 ${container} 个重复容器块，已跳过同步`;
      }
      return `发现 ${total} 处重复内容，已跳过同步`;
    },
    headerSubtitle:
      '点击副本核对内容（Shift + 点击在右侧栏打开），保留 1 份并删除多余副本后重新同步即可恢复',
    pageReason: (count) => `图谱中存在 ${count} 个指向同一条目的页面，已跳过整页同步`,
    blockReason: (count) =>
      `图谱中存在 ${count} 个重复副本，已跳过该块更新（页面其余内容照常同步）`,
    containerReason: (count, roleLabel) =>
      `该页存在 ${count} 个重复的 ${roleLabel} 容器，已跳过新增子块（已有块照常更新）`,
    moreCopies: (rest) => `+${rest} 个副本 ▾`,
    collapseCopies: '收起 ▴',
    copyLinkTitle: '点击打开 · Shift + 点击在右侧栏打开',
    untitledCopy: '未命名',
    inPagePrefix: (pageTitle) => `位于《${pageTitle}》`,
    importPageTitle: (count) => `无法导入：图谱中存在 ${count} 个重复页面`,
    importPageSubtitle:
      '无法确定应写入哪一页。点击下方页面核对（Shift + 点击在右侧栏打开），保留 1 份后重试',
    syncSummaryOnlyDuplicates: (sourceLabel, count) =>
      `Logseq Folio（${sourceLabel}）：发现 ${count} 处重复页面或块并已跳过，请打开同步状态页核对并删除多余副本`,
    syncSummaryOnlyFailures: (sourceLabel, failedCount) =>
      `Logseq Folio（${sourceLabel}）：同步未完全完成（${failedCount} 篇失败），请打开同步状态页查看详情`,
    syncSummaryFatal: (sourceLabel) =>
      `Logseq Folio（${sourceLabel}）：同步失败，请打开同步状态页查看详情`,
    syncSummaryMixed: (sourceLabel, failedCount, dupCount) =>
      `Logseq Folio（${sourceLabel}）：同步存在 ${failedCount} 篇失败、${dupCount} 处重复已跳过，请打开同步状态页查看`,
    importBlockSkipToast: (docTitle, count) =>
      `已导入《${docTitle}》，但有 ${count} 处重复块已跳过更新。请打开 Logseq Folio 同步状态页核对并删除多余副本。`,
    docDuplicateErrorSummary: (count) =>
      `图谱中存在 ${count} 个重复页面，已跳过同步，请删除多余副本后重试`,
  },
  configPage: {
    noticeText:
      '本页由 Logseq Folio 插件自动维护，用于跨设备同步图谱共享配置。你可以重命名本页，但请勿删除本页或清除隐藏配置属性。',
  },
  relativeTime: {
    justNow: '刚刚',
    minutesAgo: (minutes) => `${minutes} 分钟前`,
    hoursAgo: (hours) => `${hours} 小时前`,
    daysAgo: (days) => `${days} 天前`,
  },
  app: {
    tabs: {
      sync: '同步状态',
      readwise: 'Readwise',
      zotero: 'Zotero',
      schema: 'Schema',
    },
    sources: {
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    },
    noGraphDetected: '未检测到图谱',
    actions: {
      freshInstall: '初始化',
      invalidConfig: '确认并重新保存配置',
      verifyTokenAndInit: '验证 Token 并初始化',
      booting: '正在检测图谱...',
      unsupportedGraph: '当前图谱不支持',
      initializing: '正在初始化...',
      syncing: '同步中...',
      importing: '导入中...',
      saveSettings: '保存设置',
      initSchema: '初始化 Schema',
      saveSchema: '保存 Schema',
      saveSourceSettings: '保存设置',
      enableSource: '启用',
      disableSource: '禁用',
      enabling: '启用中...',
      disabling: '禁用中...',
      saving: '保存中...',
    },
    settingsSaved: '设置已保存。',
    schemaInitialized: '图谱 Schema 已初始化',
    sourceSchemaInitialized: '来源 Schema 已初始化',
    sourceEnabled: '来源已启用',
    sourceDisabled: '来源已禁用',
    sourceSavedAndDisabledEmptyCredentials: '设置已保存；凭据为空，来源已禁用',
    sourceSavedAndDisabledInvalidCredentials: (detail) =>
      detail.trim().length > 0
        ? `设置已保存；凭据无效，来源已禁用：${detail}`
        : '设置已保存；凭据无效，来源已禁用',
    pendingDefaultTags: (count) => `${count} 项待选新建节点默认 Tag`,
    dialogAriaLabel: 'Logseq Folio 设置与同步',
    navAriaLabel: 'Logseq Folio 导航',
    closePanel: '关闭面板',
    unsupportedGraphTitle: '仅支持 Logseq DB 图谱',
    validationFailedTitle: '配置校验未通过',
    saveConfirm: {
      ariaLabel: '确认修改 Schema 映射或启停状态',
      title: '确认修改 Schema 映射或启停状态？',
      body: '本次变更仅影响后续同步与导入，不会迁移或清理历史页面上的旧 Tag 与旧属性。',
      cancel: '取消',
      confirm: '确认保存',
    },
  },
  syncStatus: {
    booting: '正在检测当前图谱...',
    initializingTitle: '正在初始化...',
    initializingDesc: '正在验证 Token、按需创建默认 Tag/属性并写入图谱专属配置页。',
    initializingSchemaDesc: '正在按需创建默认 Tag/属性并写入图谱专属配置页。',
    uninitializedTitle: '图谱 Schema 尚未初始化',
    uninitializedDesc: '当前对图谱零写入。请先前往 Schema 页签完成初始化，再连接各同步来源。',
    pendingSchemaInitTitle: '图谱 Schema 有待初始化项',
    pendingSchemaInitDesc: '检测到未配置的 Schema 项，同步已暂停且尚未写入变更。请前往 Schema 页签确认并初始化。',
    invalidConfigTitle: '图谱共享配置异常',
    invalidConfigDesc: '共享配置校验未通过或格式损坏。请前往 Schema 页签核对映射与规则后重新初始化。',
    goToSchema: '前往 Schema',
    sources: {
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    },
    queued: '排队中',
    queuedDesc: '正在等待另一来源完成图谱写入，随后将自动开始同步。',
    disconnected: '未连接',
    disconnectedNotConfiguredDesc: (sourceLabel) =>
      `尚未配置 ${sourceLabel} 连接凭证。请前往对应页签完成配置。`,
    disconnectedDisabledDesc: (sourceLabel) =>
      `${sourceLabel} 同步已停用。请前往对应页签重新启用。`,
    disconnectedSchemaUninitializedDesc: (sourceLabel) =>
      `${sourceLabel} 尚未配置。请前往对应页签完成凭证与 Schema 初始化。`,
    disconnectedSchemaPendingDesc: (sourceLabel) =>
      `${sourceLabel} Schema 有待初始化项。请前往对应页签确认并初始化。`,
    disconnectedSchemaInvalidDesc: (sourceLabel) =>
      `${sourceLabel} Schema 校验未通过。请前往对应页签修正后重新初始化。`,
    disconnectedSharedSchemaPausedDesc: (sourceLabel) =>
      `因图谱共享 Schema 未就绪，${sourceLabel} 同步已暂停。`,
    disconnectedTokenInvalidatedDesc: (sourceLabel) =>
      `${sourceLabel} 凭证已失效，后台轮询已停止。请前往对应页签更新凭证。`,
    configureSource: '前往配置',
    autoSync: '自动同步',
    cancelSync: '取消',
    syncingSourceTitle: (sourceLabel) => `正在同步 ${sourceLabel}`,
    importingSourceTitle: (sourceLabel) => `正在从 ${sourceLabel} 导入单篇文档`,
    configureButton: '前往配置',
    syncingTitle: '正在同步 Readwise Reader',
    cancelButton: '取消',
    syncingProgressWithCount: (phaseLabel, processedDocs, totalDocs) =>
      `${phaseLabel}（${processedDocs} / ${totalDocs}）`,
    importingTitle: '正在导入单篇文档',
    importingBadge: '单篇导入占用写通道',
    importingDetail: (title, phaseLabel) => `《${title}》 · ${phaseLabel}`,
    autoSyncActiveTitle: '自动同步运行中',
    autoSyncActiveDesc: (minutes) => `每 ${minutes} 分钟自动增量同步`,
    nextSyncSuffix: (time) => ` · 下次同步 ${time}`,
    pauseAutoSync: '停用自动同步',
    syncNow: '立即同步',
    autoSyncPausedTitle: '已初始化 · 自动同步未启用',
    autoSyncPausedDesc: (minutes) =>
      `启用自动同步后将立即执行一次同步，并按每 ${minutes} 分钟增量轮询。`,
    enableAutoSync: '启用自动同步',
    lastSyncTitle: '上次同步',
    lastSyncSummaryLine: (time, statusLabel, summary) => `${time} ${statusLabel} · ${summary}`,
    lastSyncStatusOnly: (time, statusLabel) => `${time} ${statusLabel}`,
    lastSyncCompletedAt: (time) => `${time} 完成`,
    neverSynced: '尚未同步',
    syncErrorsTitle: (count) => `${count} 篇同步失败`,
    syncErrorsSubtitle: '已保留重试队列，排除异常后下次同步自动补齐',
    syncFatalTitle: '同步中断',
    syncFatalWithErrorsTitle: (count) => `同步中断（另有 ${count} 篇失败）`,
    warningsTitle: (count) => `提醒（${count}）`,
    codeMessageSeparator: '：',
    disabledReasons: {
      fresh_install: {
        title: '尚未初始化',
        detail: '当前对图谱零写入。请先在 Readwise 与 Schema 页完成配置，再执行初始化。',
      },
      device_join: {
        title: '检测到图谱共享配置',
        detail: '已读取共享规则与映射。请在本机 Readwise 页填写 Access Token 后完成初始化。',
      },
      token_missing: {
        title: '尚未配置 Readwise Access Token',
        detail: '请前往 Readwise 页填写本机 Access Token，再执行初始化。',
      },
      token_invalidated: {
        title: 'Readwise Access Token 已失效',
        detail: '后台轮询已停止且现有图谱配置已保留。请前往 Readwise 页更新有效 Token 后重新初始化。',
      },
      user_disabled: {
        title: '本机同步已停用',
        detail: '图谱共享配置与游标已保留。需要恢复时请验证 Token 并初始化。',
      },
      invalid_config: {
        title: '图谱共享配置异常',
        detail: '共享配置校验未通过或格式损坏。请核对 Schema 映射与规则后重新保存。',
      },
    },
    syncPhases: {
      checking_auth: '校验 Readwise Token',
      fetching_remote: '拉取 Readwise Reader 文档与高亮',
      hydrating_remote: '补全父文档与历史高亮',
      loading_snapshot: '读取 Logseq DB 图谱快照',
      reconciling: '计算差异与写入计划',
      applying_mutations: '写入 Logseq DB',
      finalizing: '保存本机同步游标',
    },
    syncPhasesBySource: {
      'readwise-reader': {
        checking_auth: '校验 Readwise Token',
        fetching_remote: '拉取 Readwise Reader 文档与高亮',
        hydrating_remote: '补全父文档与历史高亮',
        loading_snapshot: '读取 Logseq DB 图谱快照',
        reconciling: '计算差异与写入计划',
        applying_mutations: '写入 Logseq DB',
        finalizing: '保存本机同步游标',
      },
      zotero: {
        checking_auth: '校验 Zotero API Key',
        fetching_remote: '拉取 Zotero 文献与批注',
        hydrating_remote: '补全父文献与附件批注',
        loading_snapshot: '读取 Logseq DB 图谱快照',
        reconciling: '计算差异与写入计划',
        applying_mutations: '写入 Logseq DB',
        finalizing: '保存本机同步游标',
      },
    },
    importPhases: {
      preempting_sync: '正在安全暂停后台同步',
      fetching_doc: '正在拉取最新文档与高亮',
      writing_graph: '正在写入 Logseq DB 图谱',
      inserting_ref: '正在光标处插入页面引用',
    },
    reportStatuses: {
      success: '完成',
      partial_failure: '部分失败',
      failed: '失败',
      cancelled: '已取消',
    },
    reportStatusPartiallySkipped: '部分跳过',
    reportSummary: {
      created: (count) => `新增 ${count} 篇`,
      updated: (count) => `更新 ${count} 篇`,
      failed: (count) => `${count} 篇失败`,
      skippedDuplicate: (count) => `跳过 ${count} 处重复`,
      separator: '，',
      cancelledEmpty: '未写入变更',
      empty: '无新增或变更',
    },
  },
  readwise: {
    cacheFreshness: {
      empty: '未建立',
      fetching: '正在拉取...',
      refreshing: '正在增量刷新...',
      rebuilding: '正在重建...',
      readyComplete: '已就绪',
      readyPartial: '部分就绪',
      readyPartialDetail: '已完成主体目录拉取，下次打开选择框时将自动补全带批注条目。',
    },
    connection: {
      sectionTitle: '连接',
      tokenLabel: 'Readwise Access Token',
      tokenDesc: '仅保存在本机，按图谱独立，绝不写入图谱页面或日志。',
      getTokenLink: '获取 Token ↗',
      tokenPlaceholder: '粘贴 Readwise Access Token',
      show: '显示',
      hide: '隐藏',
      testing: '测试中...',
      testConnection: '测试连接',
      testOk: '连接验证通过（Readwise Token 有效）',
      testError: (message) => `连接验证失败：${message}`,
    },
    syncSettings: {
      sectionTitle: '同步设置',
      pollIntervalLabel: '自动同步间隔（分钟）',
      pollIntervalDesc: (minMinutes) => `最小 ${minMinutes} 分钟，默认 30 分钟。`,
      excludePureFeedTitle: '排除纯 Feed 信息流',
      excludePureFeedDesc:
        '跳过无高亮且无文档笔记的 Feed 条目（避免被 RSS 自动标签带入，并加速首次全量扫描）；含高亮或文档笔记的 Feed 仍按下方规则同步。',
      includeHighlightsTitle: '含 Highlight 的文章',
      includeHighlightsDesc: '文档包含至少一条高亮时自动同步。',
      includeDocNoteTitle: '含 Document Note 的文章',
      includeDocNoteDesc: '文档包含非空文档笔记时自动同步。',
      syncTagsTitle: '指定同步标签',
      syncTagsDesc: '带有以下任意 Reader 标签的文章也会同步（不区分大小写）。',
      syncTagsPlaceholder: '输入标签名，例如 logseq',
      addButton: '添加',
      removeTagAriaLabel: (tag) => `移除同步标签 ${tag}`,
    },
    importSettings: {
      sectionTitle: '导入设置',
      includePureFeedTitle: '包含纯 Feed 信息流',
      includePureFeedDesc:
        '关闭时，纯 Feed 条目不会纳入本机 Catalog Cache 与 /import from readwise 搜索范围（含高亮或非空 Document Note 的 Feed 文档仍可搜索与导入），且不影响上方 Sync Scope。',
      catalogCacheTitle: '本机 Catalog Cache',
      scopeIncludesPureFeed: '包含纯 Feed',
      scopeExcludesPureFeed: '不含纯 Feed',
      docCount: (count) => `${count} 篇`,
      updatedAt: (time) => `${time} 刷新`,
      rebuildingButton: '重建中...',
      buildCacheButton: '建立本地缓存',
      rebuildCacheButton: '重建本地缓存',
      rebuildingFallback: '正在全量重获取 Readwise 目录缓存...',
      rebuildError: (message) => `重建本地缓存失败：${message}`,
      cacheError: (message) => `缓存更新异常：${message}`,
    },
  },
  zotero: {
    cacheFreshness: {
      empty: '未建立',
      fetching: '正在拉取...',
      refreshing: '正在增量刷新...',
      rebuilding: '正在重建...',
      readyComplete: '已就绪',
      readyPartial: '部分就绪',
      readyPartialDetail: '已完成主体目录拉取，下次打开选择框时将自动补全批注信息。',
    },
    connection: {
      sectionTitle: '连接',
      apiKeyLabel: 'API Key',
      apiKeyDesc: '仅保存在本机，按图谱独立，绝不写入图谱页面或日志。',
      apiKeyPlaceholder: '粘贴 Zotero 只读 API Key',
      createKeyLink: '前往 Zotero 生成 API Key',
      show: '显示',
      hide: '隐藏',
      testing: '测试中...',
      testConnection: '测试连接',
      testOk: '连接验证通过（Zotero API Key 有效）',
      testError: (message) => `连接验证失败：${message}`,
      connectedAs: (username, userId) =>
        username ? `已连接：${username} (userID: ${userId})` : `已连接（userID: ${userId}）`,
      notesPermissionWarning: '未授予笔记读取权限，HTML 子笔记将无法同步',
      saveSettings: '保存设置',
      notConnected: '未连接',
    },
    syncSettings: {
      sectionTitle: '同步设置',
      pollIntervalLabel: '自动同步间隔（分钟）',
      pollIntervalDesc: (minMinutes) => `最小 ${minMinutes} 分钟，默认 30 分钟。`,
      includeWithHighlights: '包含高亮或批注的文献',
      includeWithHighlightsDesc: '文献包含至少一条高亮、下划线或带评论的非文本批注时自动同步。',
      includeWithDocumentNote: '包含非空文档笔记的文献',
      includeWithDocumentNoteDesc:
        '文献包含至少一条非空 HTML 子笔记、独立便签或自由文字批注时自动同步。',
      syncTags: '同步标签（仅填写后生效，字面匹配）',
      syncTagsDesc: '带有以下任意 Zotero 标签的文献也会同步（区分大小写，不区分手动与自动标签）。',
      syncTagsPlaceholder: '输入标签名，例如 to-read',
      addButton: '添加',
      removeTagAriaLabel: (tag) => `移除同步标签 ${tag}`,
      syncCollections: '同步 Collection（仅选择后生效，含子目录）',
      syncCollectionsDesc: '属于以下任意 Collection 及其子目录的文献也会同步。',
      syncCollectionsPlaceholder: '选择要同步的 Collection...',
      searchCollectionsPlaceholder: '搜索 Collection...',
      selectedCollectionsCount: (count) => `已选 ${count}`,
      includedByParent: '已包含于上级',
      includedByParentTitle: (parentPath) => `已随「${parentPath}」自动包含`,
      refreshCollections: '刷新目录',
      loadingCollections: '正在加载 Collection 列表...',
      noCollections: '当前 Zotero 个人库暂无 Collection',
      removeCollectionAriaLabel: (name) => `移除同步 Collection ${name}`,
      unknownCollectionLabel: (key) => `未知目录 (${key})`,
    },
    importSettings: {
      sectionTitle: '导入设置',
      catalogCache: '本机 Catalog Cache',
      rebuildCache: '重建本地缓存',
      buildCache: '构建本地缓存',
      rebuildingButton: '重建中...',
      docCount: (count) => `${count} 篇`,
      updatedAt: (time) => `${time} 刷新`,
      rebuildingFallback: '正在全量重获取 Zotero 目录缓存...',
      rebuildError: (message) => `重建本地缓存失败：${message}`,
      cacheError: (message) => `缓存更新异常：${message}`,
    },
  },
  zoteroMigration: {
    sectionTitle: '从 Logseq Zotero Local 迁移',
    migrateRow: {
      title: '迁移旧 Zotero 页面',
      desc: '原地过继带旧插件 Zotero 定位标识的页面，保留 UUID、反向链接与正文，并以 Zotero 云端数据刷新字段后清理旧字段。',
      button: '迁移旧 Zotero 页面',
      scanningButton: '扫描中...',
      runningTitle: '正在迁移旧 Zotero 页面',
      progressCount: (processed, total) => `${processed} / ${total}`,
      progressCurrent: (title) => `正在处理：${title}`,
      cancelButton: '取消迁移',
      hintNeedSchema: '请先在 Schema 页签初始化图谱。',
      hintNeedSourceSchema: '请先初始化 Zotero Schema。',
      hintNeedZoteroEnabled: '请先启用 Zotero。',
      hintBusy: '当前有其他主操作正在运行，请等待完成后再试。',
    },
    cleanupRow: {
      title: '清理旧 Schema',
      desc: '扫描活跃图谱中遗留的 logseq-zoterolocal-plugin 属性与标签引用，自动保留已启用 Folio 槽位直接绑定的项。',
      button: '清理旧 Schema',
      auditingButton: '检查中...',
      runningTitle: '正在清理旧 Schema',
      hintNeedSchema: '请先在 Schema 页签初始化图谱。',
      hintBusy: '当前有其他主操作正在运行，请等待完成后再试。',
    },
    migrationReport: {
      countsLine: (succeeded, failed, unprocessed) =>
        `已迁移 ${succeeded} 篇 · 失败 ${failed} 篇 · 未处理 ${unprocessed} 篇`,
      skippedCompletedSuffix: (count) => ` · 已跳过 ${count} 篇已完成`,
      subtitleOk: '所有待迁移页面均已完成迁移，并已纳入后续 Sync。',
      subtitleWithFailures: '失败页面已保留原样，处理后可重跑迁移。',
      subtitleCancelled: '迁移已在页面边界取消，未处理页面保持原样；重跑可继续。',
      subtitleAuthAborted: 'Zotero 凭证失效或权限不足，迁移已中止。请更新 API Key 后重跑。',
      subtitleRateLimitAborted: '触发 Zotero 限流，迁移已中止（未误判为未找到）。请稍后重跑。',
      subtitleAccountMismatch: '远端未找到比例异常偏高，请核对当前连接的 Zotero 账户是否正确。',
      subtitleAccountMismatchWithFailures: '远端未找到比例异常偏高，请核对当前连接的 Zotero 账户。',
      untitledPage: '未命名页面',
      moreRelated: (rest) => `+${rest} 个页面 ▾`,
      collapseRelated: '收起 ▴',
      linkTitle: '点击打开 · Shift + 点击在右侧栏打开',
      relatedFormat: {
        duplicateFolioPrefix: '与已有 Folio 页面重复',
        duplicateFolioAdvice: '合并或移除多余页面后重跑',
        duplicateLegacyPrefix: '与其他旧页指向同一条目',
        duplicateLegacyAdvice: '保留一页后重跑',
      },
      reasonText: (reason, subReason) => {
        switch (reason) {
          case 'duplicate_folio_page':
            return '已有其他 Folio 页面指向同一条目，请合并或移除多余页面后重跑';
          case 'duplicate_legacy_pages':
            return '存在多张旧页面指向同一条目，请保留一页后重跑';
          case 'same_page_key_conflict':
            return '同页定位属性存在多个不同标识，请核对清理冲突属性后重跑';
          case 'same_page_anchor_conflict':
            return '该页已绑定其他 Zotero 条目，请核对冲突属性后重跑';
          case 'invalid_or_unsupported':
            if (subReason === 'group_library') {
              return '定位链接指向 Zotero 群组库，暂不支持迁移';
            }
            if (subReason === 'child_item') {
              return '定位标识指向子附件、子笔记或批注，而非顶层文献';
            }
            return '定位标识格式无效，无法解析为个人库条目';
          case 'not_found_remote':
            if (subReason === 'trashed') {
              return '该条目位于 Zotero 回收站，原页面已保持不变';
            }
            if (subReason === 'unsupported_item_type') {
              return '该 Zotero 条目类型暂不支持迁移，原页面已保持不变';
            }
            return '当前 Zotero 个人库中未找到该条目，请核对条目或账户';
          case 'resumed_duplicate_conflict':
            return '续跑刷新时检测到页内重复的受管块或容器，已保留旧字段以便核对';
          case 'fetch_or_write_error':
            return '拉取或写入出错，已保留旧字段，排除故障后重跑可续齐';
        }
      },
    },
    cleanupReport: {
      countsLine: (deleted, skippedInUse, preservedProtected) =>
        `已删除 ${deleted} 项 · 跳过在用 ${skippedInUse} 项 · 保留受保护 ${preservedProtected} 项`,
      subtitlePartial: '部分项清理失败（未计入成功），请展开查看原因；排除问题后可重跑。',
      subtitleFailed: '旧 Schema 清理未能完成，请展开查看失败详情。',
      kindLabels: {
        tag: '标签',
        property: '属性',
      },
    },
    migrationModal: {
      ariaLabel: '确认从 Logseq Zotero Local 迁移',
      title: '从 Logseq Zotero Local 迁移',
      emptySummary: '未在活跃图谱中检测到待迁移的旧 Logseq Zotero Local 页面。',
      allBlockedSummary: (total) =>
        `共检测到 ${total} 篇旧 Zotero 页面，当前均无法迁移，请先处理以下问题后重试。`,
      mixedSummary: (total, runnable, blocked) =>
        `共检测到 ${total} 篇旧 Zotero 页面，其中 ${runnable} 篇可迁移，${blocked} 篇暂时无法迁移。`,
      allRunnableSummary: (total) =>
        `共检测到 ${total} 篇旧 Zotero 页面，确认后将原地刷新数据并清理非受保护旧字段。`,
      blockedCardTitle: (count) => `${count} 篇页面暂时无法迁移`,
      backupCheckboxLabel: '我已手动备份图谱',
      cancel: '取消',
      confirm: (runnable) => `开始迁移 (${runnable})`,
      close: '关闭',
    },
    cleanupModal: {
      ariaLabel: '确认清理旧 Logseq Zotero Local Schema',
      title: '清理旧 Logseq Zotero Local Schema',
      emptySummary: '未发现可清理的旧 Logseq Zotero Local 属性或标签。',
      allSafeSummary: (totalCleanable) =>
        `共发现 ${totalCleanable} 个旧插件属性与标签，当前均可安全清理。`,
      hasInUseSummary: (totalCleanable) => `共发现 ${totalCleanable} 个可清理项。`,
      inUseCardTitle: (count) => `${count} 个旧 Schema 仍在图谱中被使用`,
      protectedCardTitle: (count) => `${count} 个旧 Schema 正被 Folio 使用，本次将保留`,
      itemLinkTitle: (ident) => `${ident}（点击打开 · Shift + 点击在右侧栏打开）`,
      refCount: (count) => `${count} 处使用`,
      protectedSlotMeta: (slotLabel) => `用于 ${slotLabel}`,
      confirmCheckboxLabel: (hasInUse) =>
        hasInUse
          ? '我已手动备份图谱，了解删除不可撤销（强制删除会一并清除上述在用项的数据）'
          : '我已手动备份图谱，了解删除不可撤销',
      cancel: '取消',
      close: '关闭',
      confirmCleanup: (count) => `确认清理 (${count})`,
      cleanUnusedOnly: (count) => `仅清理未使用 (${count})`,
      forceDeleteAll: (count) => `强制删除全部 (${count})`,
    },
  },
  schema: {
    typeMismatch: (expectedType, actualType) =>
      `类型不兼容：需 ${expectedType}，当前 ${actualType}`,
    cardinalityMismatch: (expectedCardinality, actualCardinality) =>
      `基数不兼容：需 ${expectedCardinality}，当前 ${actualCardinality}`,
    enableTagAriaLabel: (tagName) => `启用 #${tagName}`,
    tagSlotAriaLabel: (tagName) => `Tag 槽位 ${tagName}`,
    cardinalityMany: '多值',
    cardinalityOne: '单值',
    enablePropAriaLabel: (displayName, slot) => `启用 ${displayName} (${slot})`,
    propSlotAriaLabel: (displayName, slot) => `属性槽位 ${displayName} (${slot})`,
    defaultNewNodeTag: '新建节点默认 Tag',
    multiClassTagPickerAriaLabel: (displayName, slot) =>
      `${displayName} (${slot}) 新建节点默认 Tag`,
    titleSanitizationTitle: '标题字符转义',
    slashReplacementLabel: '/ 替代符',
    hashReplacementLabel: '# 替代符',
    replacementDesc: '留空则直接移除',
    replacementPlaceholder: '留空',
    preserveTaxonomyHierarchy: '标签与目录保留 / 层级',
    preserveTaxonomyHierarchyDesc:
      '开启时保留标签与目录中的 / 并按 Logseq DB 命名空间嵌套；关闭时全部 / 替换为上方替代符。',
    publicTagsTitle: '公开 Tag',
    tags: {
      reference: '#Reference',
      documentNote: '#DocumentNote',
      highlight: '#Highlight',
    },
    sourceTagLabels: {
      reference: '文献页面 Tag',
      documentNote: '文档笔记块 Tag',
      highlight: '高亮摘录块 Tag',
    },
    followShared: '跟随共享',
    followSharedDisabledWarning: '共享 Tag 已禁用，请取消勾选或改选具体 Tag',
    sourceDefaultTagTrigger: (tagName) => `默认 · #${tagName}`,
    enableSourceTagAriaLabel: (label) => `启用 ${label}`,
    sourceTagSlotAriaLabel: (label) => `Tag 槽位 ${label}`,
    sections: {
      common: '通用属性',
      readwise: 'Readwise',
      'readwise-reader': 'Readwise',
      zotero: 'Zotero',
    },
    sourceSectionTitle: 'Schema',
    props: {
      title: 'Title',
      author: 'Author',
      sourceUrl: 'Source URL',
      publication: 'Publication',
      summary: 'Summary',
      publishedDate: 'Published Date',
      savedAt: 'Saved At',
      doi: 'DOI',
      isbn: 'ISBN',
      citationKey: 'Citation Key',
      folioSources: 'Folio Sources',
      readwiseTags: 'Readwise Tags',
      readerUrl: 'Reader URL',
      zoteroTags: 'Zotero Tags',
      zoteroCollections: 'Zotero Collections',
      zoteroUrl: 'Zotero URL',
    },
    authorIncludeAllRoles: '包含所有创作者角色',
    zoteroTagsExcludeAuto: '排除自动标签',
    defaultSharedTags: '→ 默认 Tags',
    defaultSharedCollections: '→ 默认 Collections',
    defaultTagsOption: '默认 Tags',
    defaultCollectionsOption: '默认 Collections',
    defaultOption: '默认',
    initSchema: '初始化 Schema',
    saveSchema: '保存 Schema',
    schemaNotInitializedHint: '请先在 Schema 页签初始化图谱',
    goToSchema: '前往 Schema',
    referencePageTitle: '文献页面',
    documentNoteBlockTitle: '文档笔记块',
    highlightBlockTitle: '高亮摘录块',
    conflictBindExisting: '绑定已有',
    conflictPropCompatible: (title) => `图谱已有同名属性「${title}」，可绑定已有或在 Logseq 重命名后再建`,
    conflictPropIncompatible: (title, actualType, actualCardinality) =>
      `图谱已有同名属性「${title}」（${actualType} · ${actualCardinality}），请先在 Logseq 重命名或取消勾选`,
    conflictTagCompatible: (title) => `图谱已有同名 Tag「#${title}」，可绑定已有或在 Logseq 重命名后再建`,
  },
  searchSelect: {
    defaultLabel: '默认',
    notFoundInGraph: '图谱中未找到',
    incompatibleFallback: '不兼容',
    optionsAriaLabel: (ariaLabel) => `${ariaLabel} 选项`,
    searchAriaLabel: (ariaLabel) => `搜索 ${ariaLabel}`,
    searchPlaceholder: '搜索显示名或 ident...',
    defaultOptionTitle: (label) => `默认 · ${label}`,
    followSharedOptionTitle: (sharedLabel) => `跟随共享 · #${sharedLabel}`,
    noMatchingItems: '未找到匹配项',
    truncatedNotice: (matched, max) =>
      `已匹配 ${matched} 项，仅显示前 ${max} 项，请继续输入关键词缩小范围。`,
    tagPickerNotAllowed: '默认 Tag 不在当前属性限定列表中',
    tagPickerEmpty: '请选择新建节点默认 Tag',
    tagPickerPlaceholder: '选择默认 Tag',
    tagPickerSectionLabel: '新建节点默认 Tag',
  },
  importPicker: {
    importPhases: {
      preempting_sync: '正在安全暂停后台同步...',
      fetching_doc: '正在拉取最新元数据与高亮...',
      writing_graph: '正在写入图谱...',
      inserting_ref: '正在插入页面引用...',
    },
    freshness: {
      fetchingLibrary: '正在拉取 Readwise 目录',
      fetchingAll: '正在拉取 Readwise 全部目录',
      fetchingWithCount: (detail, loadedCount) => `${detail}（已加载 ${loadedCount} 篇）`,
      hydratingAnnotations: '正在后台补全带批注的 Feed 文档…',
      expandingFeed: '正在后台补全纯 Feed 文档…',
      rebuilding: (loadedCount) => `正在后台重建目录缓存（已加载 ${loadedCount} 篇）…`,
      refreshing: '正在后台增量更新目录…',
      bySource: {
        'readwise-reader': {
          fetchingLibrary: '正在拉取 Readwise 目录',
          fetchingAll: '正在拉取 Readwise 全部目录',
        },
        zotero: {
          fetchingLibrary: '正在拉取 Zotero 文献目录',
          fetchingAll: '正在拉取 Zotero 全部文献目录',
        },
      },
    },
    empty: {
      noMatches: '未找到匹配的 Readwise 文档',
      fetching: (loadedCount) => `正在拉取 Readwise 目录（已加载 ${loadedCount} 篇）…`,
      preparing: '正在准备 Readwise 目录…',
      noneAvailable: '暂无可导入的 Readwise 文档',
      bySource: {
        'readwise-reader': {
          noMatches: '未找到匹配的 Readwise 文档',
          fetching: (loadedCount) => `正在拉取 Readwise 目录（已加载 ${loadedCount} 篇）…`,
          preparing: '正在准备 Readwise 目录…',
          noneAvailable: '暂无可导入的 Readwise 文档',
        },
        zotero: {
          noMatches: '未找到匹配的 Zotero 文献',
          fetching: (loadedCount) => `正在拉取 Zotero 目录（已加载 ${loadedCount} 篇）…`,
          preparing: '正在准备 Zotero 目录…',
          noneAvailable: '暂无可导入的 Zotero 文献',
        },
      },
    },
    count: {
      showingOf: (max, total) => `显示前 ${max} / 共 ${total} 篇`,
      matched: (total) => `匹配 ${total} 篇`,
      total: (total) => `共 ${total} 篇`,
    },
    dialogAriaLabel: '从 Readwise Reader 导入',
    searchAriaLabel: '搜索 Readwise Reader 文档',
    searchPlaceholder: '搜索标题、本地页名、作者、来源、标签或链接...',
    clearSearchAriaLabel: '清空搜索',
    importingBanner: (title, detail) => `正在导入《${title}》 · ${detail}`,
    importErrorPrefix: (title) => `导入《${title}》失败：`,
    openReadwiseSettings: '前往 Readwise 设置',
    goToZotero: '前往 Zotero 设置',
    openSettings: '前往设置面板',
    listAriaLabel: 'Readwise 文档列表',
    importedPill: '● 已导入',
    localTitlePrefix: '本地: ',
    actionUpdateAndRef: '↵ 更新并引用',
    actionImport: '↵ 导入',
    hintSelect: '选择',
    hintImport: '导入',
    hintClose: '关闭',
    bySource: {
      'readwise-reader': {
        dialogAriaLabel: '从 Readwise Reader 导入',
        searchAriaLabel: '搜索 Readwise Reader 文档',
        searchPlaceholder: '搜索标题、本地页名、作者、来源、标签或链接...',
        listAriaLabel: 'Readwise 文档列表',
        openSourceSettings: '前往 Readwise 设置',
      },
      zotero: {
        dialogAriaLabel: '从 Zotero 导入',
        searchAriaLabel: '搜索 Zotero 文献',
        searchPlaceholder:
          '搜索 Zotero 文献（标题、作者、DOI、ISBN、Citation Key、Collection、标签）...',
        listAriaLabel: 'Zotero 文献列表',
        openSourceSettings: '前往 Zotero 设置',
      },
    },
  },
  descriptors: {
    issueSeparator: '；',
    unsupportedGraphReasons: {
      not_db_graph: '当前打开的是传统 Markdown 图谱，请切换到 Logseq DB 图谱后再使用。',
      no_active_graph: '当前未检测到活动图谱，请先打开一个 Logseq DB 图谱。',
    },
    lifecycleStatuses: zhCNLifecycleStatuses,
    listScopes: {
      location: (location) => `location=${location}`,
      category: (category) => `category=${category}`,
      incremental: '增量列表',
      full: '全量列表',
      fetchDoc: '拉取文档',
      collections: '目录列表',
      deleted: '已删除列表',
      hydrateParents: '补全父实体',
      hydrateChildren: '补全子条目',
      hydrateAnnotationParents: '补全批注父文档',
      hydrateIncrementalParents: '补全增量父文档',
    },
    progress: {
      waitRateLimit: (scopeLabel, waitSeconds) =>
        `${scopeLabel} 触发 429 限流，等待 ${waitSeconds} 秒后重试...`,
      waitRetry: (scopeLabel, waitSeconds, detail) => {
        const trimmed = detail?.trim();
        return trimmed
          ? `${scopeLabel} 请求异常（${trimmed.slice(0, 80)}），等待 ${waitSeconds} 秒后重试...`
          : `${scopeLabel} 请求异常，等待 ${waitSeconds} 秒后重试...`;
      },
      waitThrottle: (scopeLabel, waitSeconds) =>
        `${scopeLabel} 遵循速率限制，等待 ${waitSeconds} 秒后继续...`,
      fetchingPage: (scopeLabel, pageCount, totalFetched) =>
        `正在拉取 ${scopeLabel} 第 ${pageCount} 页（累计 ${totalFetched} 条）...`,
      fetchedPage: (scopeLabel, pageCount, pageSize, totalFetched) =>
        `已拉取 ${scopeLabel} 第 ${pageCount} 页（本页 ${pageSize} 条，累计 ${totalFetched} 条）`,
      retryingDoc: (remoteDocId) => `正在重试拉取文档 ${remoteDocId}...`,
      hydratingAnnotationParents: (current, total) =>
        `正在补全孤儿批注父实体（${current} / ${total}）...`,
      hydratingHighlightParents: (current, total) =>
        `正在补全孤儿高亮父文档（${current} / ${total}）...`,
      hydratingAnnotatedDocs: (current, total) =>
        `正在补全带批注文档（${current} / ${total}）...`,
      catalogFetchingAll: '正在拉取全部文档...',
      catalogFetchingLibrary: '正在拉取 Library 目录...',
      catalogFetchingLocation: (location) => `正在拉取 location=${location}...`,
      catalogHydratingAnnotations: '正在补全高亮与批注文档...',
      catalogExpandingFeed: '正在补充纯 Feed 文档...',
      catalogRebuildingAll: '正在重建本地目录缓存...',
      catalogRebuildingLibrary: '正在重建 Library 缓存...',
      catalogRebuildingAnnotations: '正在重建高亮与批注索引...',
      reconcilingDocs: (admittedDocCount) =>
        `正在计算 ${admittedDocCount} 篇准入文档的最小差异计划...`,
      applyingMutations: (totalPlans) => `正在写入 ${totalPlans} 篇文档...`,
    },
    validationIssues: {
      invalidTitleSanitization: '页面标题替代符不能包含 /、#、[、] 或换行符',
      missingTag: (ident, slot) => `槽位「${slot}」绑定的 Tag「${ident}」在当前图谱中不存在`,
      sharedTagDisabled: (ident, slot) =>
        `槽位「${slot}」跟随的共享 Tag「${ident}」已禁用，请取消勾选或改选具体 Tag`,
      missingProperty: (ident, slot) => `槽位「${slot}」绑定的属性「${ident}」在当前图谱中不存在`,
      incompatiblePropertyType: (ident, slot, actualType, expectedType) =>
        `槽位「${slot}」的属性「${ident}」类型为「${actualType}」，需要「${expectedType}」`,
      incompatiblePropertyCardinality: (ident, slot, actualCardinality, expectedCardinality) =>
        `槽位「${slot}」的属性「${ident}」基数为「${actualCardinality}」，需要「${expectedCardinality}」`,
      missingMultiClassDefault: (ident, slot) =>
        `槽位「${slot}」的节点属性「${ident}」限定了多个 Tag，请在设置中选择新建节点默认 Tag`,
      invalidMultiClassDefault: (configuredDefault, slot, allowedClasses) =>
        `槽位「${slot}」配置的默认 Tag「${configuredDefault}」不在允许列表 [${allowedClasses.join(', ')}] 中`,
      defaultPropertyNameConflict: (
        slot,
        displayName,
        conflictingTitle,
        compatible,
        actualType,
        actualCardinality,
        expectedType,
        expectedCardinality,
      ) =>
        compatible
          ? `槽位「${slot}」的默认属性「${displayName}」与图谱已有属性「${conflictingTitle}」重名，请绑定已有属性或在 Logseq 中重命名原属性`
          : `槽位「${slot}」的默认属性「${displayName}」与图谱已有属性「${conflictingTitle}」（${actualType} · ${actualCardinality}，需要 ${expectedType} · ${expectedCardinality}）重名，请先在 Logseq 中重命名原属性或取消勾选该槽位`,
      defaultTagNameConflict: (slot, displayName, conflictingTitle) =>
        `槽位「${slot}」的默认 Tag「#${displayName}」与图谱已有 Tag「#${conflictingTitle}」重名，请绑定已有 Tag 或在 Logseq 中重命名原 Tag`,
    },
    syncWarnings: {
      multiClassDefaultFallback: (propIdent, slot, fallbackTagIdent) =>
        `槽位「${slot}」的节点属性「${propIdent}」允许多个 Tag，在设置指定默认 Tag 前暂回退为「${fallbackTagIdent}」`,
      invalidMultiClassDefaultFallback: (configuredDefault, slot, fallbackTagIdent) =>
        `槽位「${slot}」配置的默认 Tag「${configuredDefault}」已失效，暂回退为「${fallbackTagIdent}」`,
      invalidDatetimeValue: (value, slot) => `槽位「${slot}」的日期时间值「${value}」格式无效`,
    },
    errors: {
      configMissing: '当前图谱中缺少插件共享配置页',
      configMalformed: (detail) =>
        detail && detail.trim().length > 0 ? detail : '图谱共享配置格式异常',
      configMalformedJsonDecode: (detail) =>
        detail && detail.trim().length > 0
          ? `解析图谱共享配置 JSON 失败：${detail}`
          : '解析图谱共享配置 JSON 失败',
      configMalformedSchemaParse: (detail) =>
        detail && detail.trim().length > 0
          ? `图谱共享配置校验失败：${detail}`
          : '图谱共享配置未通过校验',
      configBindingsInvalid: (formattedIssues) => formattedIssues,
      tokenMissing: (sourceId) =>
        sourceId === 'zotero' ? '尚未填写 Zotero API Key' : '尚未填写 Readwise Access Token',
      tokenInvalid: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero API Key 无效或已过期'
          : 'Readwise Access Token 无效或已过期',
      rateLimited: 'API 触发限流，稍后将自动重试',
      catalogRefreshFailed: '目录刷新失败',
      catalogError: '目录操作失败',
      invalidLifecycleState: (operation, status) => {
        const statusLabel = zhCNLifecycleStatuses[status];
        return operation === 'initialize'
          ? `当前处于「${statusLabel}」状态，无法执行初始化`
          : `当前处于「${statusLabel}」状态，无法保存配置`;
      },
      graphChangedDuringOperation: (operation) =>
        operation === 'initialize'
          ? '初始化过程中检测到当前图谱已切换'
          : '保存配置过程中检测到当前图谱已切换',
      importPageUnresolved: (tempId) => `无法解析新建页面引用「${tempId}」`,
      insertContextMissing: '未找到原编辑块上下文，页面已成功导入',
      insertBlockMissing: '原编辑块已不存在，页面已成功导入',
      insertUnsupportedFallback: '当前宿主不支持块内容回退写入，页面已成功导入',
      insertFailed: '插入页面引用失败，页面已成功导入',
      pickerUnsupportedGraph: '当前图谱不受支持，Logseq Folio 仅支持 Logseq DB 图谱',
      pickerBooting: 'Logseq Folio 正在初始化中，请稍候重试',
      pickerBusyImporting: '正在导入另一篇文章，请稍候完成',
      pickerTokenInvalidated: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero API Key 已失效，请打开设置面板重新验证 Key'
          : 'Readwise Access Token 已失效，请打开设置面板重新验证 Token',
      pickerInvalidConfig: '图谱共享配置异常，请打开设置面板修复配置',
      pickerNotInitialized: '请先打开 Logseq Folio 设置面板完成图谱 Schema 初始化',
      pickerGraphStateChanged: '图谱状态已变化，请重新触发命令',
      importUnavailableBusy: '正在导入另一篇文章，请稍候完成',
      importUnavailableNotReady: '插件尚未就绪，请先在设置面板完成初始化',
      importUnavailableStateChanged: '插件状态已变化，无法继续导入',
      importCancelledGraphChanged: '图谱已切换，导入已取消',
      importCancelled: '导入已取消',
      importNotFound: (sourceId) =>
        sourceId === 'zotero'
          ? '该条目在 Zotero 中已不存在，已从本地目录缓存移除'
          : '该文章在 Readwise Reader 中已不存在，已从本地目录缓存移除',
      importDuplicatePage: (count) =>
        `无法导入：图谱中存在 ${count} 个重复页面，请保留 1 份并删除多余副本后重试`,
      tokenRequiredBeforeInit: '请先填写 Readwise Access Token 后再执行初始化。',
      schemaNotInitialized: '图谱 Schema 尚未初始化，请先在 Schema 页签完成初始化。',
      sourceSchemaInvalid: (sourceId, formattedIssues) => {
        const sourceLabel = sourceId === 'zotero' ? 'Zotero' : 'Readwise';
        return formattedIssues.length > 0
          ? `${sourceLabel} Schema 校验未通过：${formattedIssues}`
          : `${sourceLabel} Schema 无效`;
      },
      sourceSchemaNotInitialized: (sourceId) =>
        sourceId === 'zotero'
          ? 'Zotero Schema 尚未初始化，请先在 Zotero 页签初始化。'
          : 'Readwise Schema 尚未初始化，请先在 Readwise 页签初始化。',
      sourceNotConfigured: (sourceId) => {
        if (sourceId === 'zotero') {
          return '尚未配置 Zotero API Key，请前往 Zotero 页签完成连接配置。';
        }
        if (sourceId === 'readwise-reader') {
          return '尚未配置 Readwise Access Token，请前往 Readwise 页签完成连接配置。';
        }
        return '尚未配置该来源的连接凭证。';
      },
      zoteroKeyInvalid: 'Zotero API Key 无效或已过期',
      zoteroPermissionLibraryDenied:
        '该 Zotero API Key 未授予个人库读取权限（Allow library access），无法连接',
      mainOperationBusy: (activeOpKind, sourceId) => {
        const sourceLabel =
          sourceId === 'zotero' ? 'Zotero' : sourceId === 'readwise-reader' ? 'Readwise' : null;
        switch (activeOpKind) {
          case 'sync':
            return sourceLabel
              ? `当前正在同步 ${sourceLabel}，请等待完成后再试`
              : '当前正在执行同步，请等待完成后再试';
          case 'import':
            return sourceLabel
              ? `当前正在从 ${sourceLabel} 导入文档，请等待完成后再试`
              : '当前正在导入文档，请等待完成后再试';
          case 'schema_init':
            return '当前正在初始化 Schema，请等待完成后再试';
          case 'schema_save':
            return '当前正在保存 Schema 配置，请等待完成后再试';
          case 'migration':
            return '当前正在执行 Logseq Zotero Local 迁移，请等待完成后再试';
          case 'legacy_schema_cleanup':
            return '当前正在清理旧 Schema，请等待完成后再试';
        }
      },
    },
  },
} satisfies I18nDictionary;
