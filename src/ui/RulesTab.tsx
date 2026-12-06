import { useState } from 'preact/hooks';
import type {
  ReadwiseAdmissionRules,
  TitleSanitizationConfig,
} from '../config/graph-config';

export interface RulesTabProps {
  readonly admission: ReadwiseAdmissionRules;
  readonly importReaderTags: boolean;
  readonly titleSanitization: TitleSanitizationConfig;
  readonly disabled?: boolean;
  readonly onAdmissionChange: (next: ReadwiseAdmissionRules) => void;
  readonly onImportReaderTagsChange: (next: boolean) => void;
  readonly onTitleSanitizationChange: (next: TitleSanitizationConfig) => void;
}

export function RulesTab(props: RulesTabProps) {
  const {
    admission,
    importReaderTags,
    titleSanitization,
    disabled = false,
    onAdmissionChange,
    onImportReaderTagsChange,
    onTitleSanitizationChange,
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
      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">排除纯 Feed 信息流</div>
          <div class="folio-row-desc">
            跳过无高亮且无文档笔记的 Feed 条目（避免被 RSS 自动标签带入，并加速首次全量扫描）；含高亮或文档笔记的 Feed 仍按下方规则同步。
          </div>
        </div>
        <input
          type="checkbox"
          aria-label="排除纯 Feed 信息流"
          disabled={disabled}
          checked={admission.excludePureFeed}
          onChange={(e) =>
            onAdmissionChange({
              ...admission,
              excludePureFeed: (e.target as HTMLInputElement).checked,
            })
          }
        />
      </div>

      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">含 Highlight 的文章</div>
          <div class="folio-row-desc">文档包含至少一条高亮时自动同步。</div>
        </div>
        <input
          type="checkbox"
          aria-label="含 Highlight 的文章"
          disabled={disabled}
          checked={admission.includeWithHighlights}
          onChange={(e) =>
            onAdmissionChange({
              ...admission,
              includeWithHighlights: (e.target as HTMLInputElement).checked,
            })
          }
        />
      </div>

      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">含 Document Note 的文章</div>
          <div class="folio-row-desc">文档包含非空文档笔记时自动同步。</div>
        </div>
        <input
          type="checkbox"
          aria-label="含 Document Note 的文章"
          disabled={disabled}
          checked={admission.includeWithDocumentNote}
          onChange={(e) =>
            onAdmissionChange({
              ...admission,
              includeWithDocumentNote: (e.target as HTMLInputElement).checked,
            })
          }
        />
      </div>

      <div class="folio-row folio-row--stack">
        <div class="folio-row-text">
          <label class="folio-row-title" for="folio-sync-tag-input">
            指定同步标签
          </label>
          <div class="folio-row-desc">
            带有以下任意 Reader 标签的文章也会同步（不区分大小写）。
          </div>
        </div>
        <div class="folio-input-row">
          <input
            id="folio-sync-tag-input"
            type="text"
            class="folio-input"
            placeholder="输入标签名，例如 logseq"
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
            添加
          </button>
        </div>
        {admission.syncTags.length > 0 && (
          <div class="folio-chips">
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
        )}
      </div>

      <div class="folio-row">
        <div class="folio-row-text">
          <div class="folio-row-title">导入 Reader 标签</div>
          <div class="folio-row-desc">将文档与高亮的 Reader 标签写入对应页面与块属性。</div>
        </div>
        <input
          type="checkbox"
          aria-label="导入 Reader 标签"
          disabled={disabled}
          checked={importReaderTags}
          onChange={(e) => onImportReaderTagsChange((e.target as HTMLInputElement).checked)}
        />
      </div>

      <div class="folio-section-heading">页面标题转义</div>

      <div class="folio-row">
        <div class="folio-row-text">
          <label class="folio-row-title" for="folio-slash-replacement">
            / 替代符
          </label>
          <div class="folio-row-desc">新建页面标题中的 / 会替换为该字符，留空则直接移除。</div>
        </div>
        <input
          id="folio-slash-replacement"
          type="text"
          class="folio-input folio-input--num"
          aria-label="/ 替代符"
          placeholder="留空移除"
          disabled={disabled}
          value={titleSanitization.slashReplacement}
          onInput={(e) =>
            onTitleSanitizationChange({
              ...titleSanitization,
              slashReplacement: (e.target as HTMLInputElement).value,
            })
          }
        />
      </div>

      <div class="folio-row">
        <div class="folio-row-text">
          <label class="folio-row-title" for="folio-hash-replacement">
            # 替代符
          </label>
          <div class="folio-row-desc">新建页面标题中的 # 会替换为该字符，留空则直接移除。</div>
        </div>
        <input
          id="folio-hash-replacement"
          type="text"
          class="folio-input folio-input--num"
          aria-label="# 替代符"
          placeholder="留空移除"
          disabled={disabled}
          value={titleSanitization.hashReplacement}
          onInput={(e) =>
            onTitleSanitizationChange({
              ...titleSanitization,
              hashReplacement: (e.target as HTMLInputElement).value,
            })
          }
        />
      </div>
    </>
  );
}
