import { useState } from 'preact/hooks';
import type { ReadwiseAdmissionRules } from '../config/graph-config';

export interface RulesTabProps {
  readonly admission: ReadwiseAdmissionRules;
  readonly importReaderTags: boolean;
  readonly disabled?: boolean;
  readonly onAdmissionChange: (next: ReadwiseAdmissionRules) => void;
  readonly onImportReaderTagsChange: (next: boolean) => void;
}

export function RulesTab(props: RulesTabProps) {
  const {
    admission,
    importReaderTags,
    disabled = false,
    onAdmissionChange,
    onImportReaderTagsChange,
  } = props;

  const [tagDraft, setTagDraft] = useState('');

  const addSyncTag = () => {
    const trimmed = tagDraft.trim();
    if (trimmed.length === 0) {
      return;
    }
    const normalized = trimmed.toLowerCase();
    if (admission.syncTags.some((existing) => existing.trim().toLowerCase() === normalized)) {
      setTagDraft('');
      return;
    }
    onAdmissionChange({
      ...admission,
      syncTags: [...admission.syncTags, trimmed],
    });
    setTagDraft('');
  };

  const removeSyncTag = (tagToRemove: string) => {
    onAdmissionChange({
      ...admission,
      syncTags: admission.syncTags.filter((tag) => tag !== tagToRemove),
    });
  };

  return (
    <>
      <div class="folio-card">
        <div class="folio-field-row">
          <div>
            <div class="folio-label">排除纯 Feed 信息流（excludeFeed）</div>
            <div class="folio-muted">
              默认开启：排除处于 Reader <code>feed</code> 位置且未进入 Inbox/Later/Archive
              的纯信息流条目，避免海量 RSS 文章进入图谱，并加速全量扫描。
            </div>
          </div>
          <label class="folio-switch">
            <input
              type="checkbox"
              aria-label="排除纯 Feed 信息流"
              disabled={disabled}
              checked={admission.excludeFeed}
              onChange={(e) =>
                onAdmissionChange({
                  ...admission,
                  excludeFeed: (e.target as HTMLInputElement).checked,
                })
              }
            />
            <span>{admission.excludeFeed ? '已开启' : '已关闭'}</span>
          </label>
        </div>
      </div>

      <div class="folio-card">
        <div>
          <h3 class="folio-card-title">入库准入条件（满足任意一条即同步为 #Reference）</h3>
          <div class="folio-muted">
            已同步锚定到图谱的文档不受新过滤条件拦截，以便远端清空笔记或移除标签时能同步更新。
          </div>
        </div>

        <div class="folio-field-row">
          <div>
            <div class="folio-label">包含至少一条 Highlight</div>
            <div class="folio-muted">当外部文档拥有任意高亮摘录时自动入库。</div>
          </div>
          <label class="folio-switch">
            <input
              type="checkbox"
              aria-label="包含至少一条 Highlight"
              disabled={disabled}
              checked={admission.includeWithHighlights}
              onChange={(e) =>
                onAdmissionChange({
                  ...admission,
                  includeWithHighlights: (e.target as HTMLInputElement).checked,
                })
              }
            />
            <span>{admission.includeWithHighlights ? '启用' : '关闭'}</span>
          </label>
        </div>

        <div class="folio-field-row">
          <div>
            <div class="folio-label">拥有非空 Document Note</div>
            <div class="folio-muted">当外部文档拥有非空的文档笔记时自动入库。</div>
          </div>
          <label class="folio-switch">
            <input
              type="checkbox"
              aria-label="拥有非空 Document Note"
              disabled={disabled}
              checked={admission.includeWithDocumentNote}
              onChange={(e) =>
                onAdmissionChange({
                  ...admission,
                  includeWithDocumentNote: (e.target as HTMLInputElement).checked,
                })
              }
            />
            <span>{admission.includeWithDocumentNote ? '启用' : '关闭'}</span>
          </label>
        </div>

        <div class="folio-field">
          <label class="folio-label" for="folio-sync-tag-input">
            带有指定 Reader 同步标签（syncTags，大小写不敏感）
          </label>
          <div class="folio-input-group">
            <input
              id="folio-sync-tag-input"
              type="text"
              class="folio-input"
              placeholder="输入标签名后按 Enter 或点击添加，例如 logseq / inbox-pick"
              disabled={disabled}
              value={tagDraft}
              onInput={(e) => setTagDraft((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addSyncTag();
                }
              }}
            />
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || tagDraft.trim().length === 0}
              onClick={addSyncTag}
            >
              添加标签
            </button>
          </div>
          {admission.syncTags.length > 0 ? (
            <div class="folio-chips" style={{ marginTop: '4px' }}>
              {admission.syncTags.map((tag) => (
                <span key={tag} class="folio-chip">
                  <span>{tag}</span>
                  <button
                    type="button"
                    class="folio-chip-remove"
                    aria-label={`移除同步标签 ${tag}`}
                    disabled={disabled}
                    onClick={() => removeSyncTag(tag)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <div class="folio-muted">尚未设置指定同步标签。</div>
          )}
        </div>
      </div>

      <div class="folio-card">
        <div class="folio-field-row">
          <div>
            <div class="folio-label">导入 Reader Tags（importReaderTags）</div>
            <div class="folio-muted">
              开启后将 Reader 文档与高亮的 <code>tags</code> 作为多值 <code>node</code>{' '}
              引用属性分别挂载并写入 <code>#Reference</code> 与 <code>#Highlight</code>
              ；无标签实体在开关切换时保持 No-op 零写入。
            </div>
          </div>
          <label class="folio-switch">
            <input
              type="checkbox"
              aria-label="导入 Reader Tags"
              disabled={disabled}
              checked={importReaderTags}
              onChange={(e) => onImportReaderTagsChange((e.target as HTMLInputElement).checked)}
            />
            <span>{importReaderTags ? '已开启' : '已关闭'}</span>
          </label>
        </div>
      </div>
    </>
  );
}
