import { useMemo, useState } from 'preact/hooks';
import type { BindingTarget, GraphSharedConfigV1 } from '../config/graph-config';
import {
  BUILTIN_CLASS_IDENTS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  isPropSpecActive,
  type PropSpec,
} from '../domain/schema-specs';
import type {
  Cardinality,
  GraphSchemaCatalog,
  NodePropSlot,
  PropValueType,
  PublicPropSlot,
  PublicTagSlot,
  SnapshotPropertySchema,
  SnapshotTagSchema,
} from '../domain/types';
import { SearchSelect, type SearchSelectOption } from './SearchSelect';

export interface BindingsTabProps {
  readonly draftConfig: GraphSharedConfigV1;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly requiresUnlockLock: boolean;
  readonly isUnlocked: boolean;
  readonly disabled?: boolean;
  readonly isRefreshingSchema?: boolean;
  readonly onConfirmUnlock: () => void;
  readonly onRefreshSchema: () => Promise<void>;
  readonly onTagBindingChange: (slot: PublicTagSlot, target: BindingTarget) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: BindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
}

const INTERNAL_PROP_IDENT_SET = new Set<string>(
  Object.values(INTERNAL_PROPS).map((spec) => spec.ident),
);

const BUILTIN_CLASS_IDENT_SET = new Set<string>(Object.values(BUILTIN_CLASS_IDENTS));

function buildTagOptions(tagsByIdent: ReadonlyMap<string, SnapshotTagSchema>): SearchSelectOption[] {
  const options: SearchSelectOption[] = [];
  for (const tag of tagsByIdent.values()) {
    if (BUILTIN_CLASS_IDENT_SET.has(tag.ident)) {
      continue;
    }
    const title = tag.title || tag.ident;
    options.push({
      ident: tag.ident,
      title,
      compatible: true,
      searchText: `${title}\0${tag.ident}`.toLowerCase(),
    });
  }
  options.sort((a, b) => a.title.localeCompare(b.title) || a.ident.localeCompare(b.ident));
  return options;
}

function buildPropOptionsForShape(
  props: readonly SnapshotPropertySchema[],
  expectedType: PropValueType,
  expectedCardinality: Cardinality,
): SearchSelectOption[] {
  const compatible: SearchSelectOption[] = [];
  const incompatible: SearchSelectOption[] = [];

  for (const prop of props) {
    const typeMatches = prop.type === expectedType;
    const cardinalityMatches = prop.cardinality === expectedCardinality;
    const isCompatible = typeMatches && cardinalityMatches;

    let incompatibilityReason: string | undefined;
    if (!typeMatches) {
      incompatibilityReason = `类型不兼容：需 ${expectedType}，当前 ${prop.type}`;
    } else if (!cardinalityMatches) {
      incompatibilityReason = `基数不兼容：需 ${expectedCardinality}，当前 ${prop.cardinality}`;
    }

    const title = prop.title || prop.ident;
    const option: SearchSelectOption = {
      ident: prop.ident,
      title,
      metaText: `${prop.type} · ${prop.cardinality}`,
      compatible: isCompatible,
      incompatibilityReason,
      searchText: `${title}\0${prop.ident}`.toLowerCase(),
    };

    if (isCompatible) {
      compatible.push(option);
    } else {
      incompatible.push(option);
    }
  }

  return [...compatible, ...incompatible];
}

function resolveCurrentTargetIdent(binding: BindingTarget, defaultIdent: string): string {
  return binding.mode === 'existing' ? binding.ident : (binding.resolvedIdent ?? defaultIdent);
}

function isNodePropSpec(spec: PropSpec): spec is PropSpec & { readonly slot: NodePropSlot } {
  return spec.type === 'node';
}

export function BindingsTab(props: BindingsTabProps) {
  const {
    draftConfig,
    schemaCatalog,
    requiresUnlockLock,
    isUnlocked,
    disabled = false,
    isRefreshingSchema = false,
    onConfirmUnlock,
    onRefreshSchema,
    onTagBindingChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
  } = props;

  const [confirmingUnlock, setConfirmingUnlock] = useState(false);

  const isLocked = requiresUnlockLock && !isUnlocked;
  const selectorsDisabled = disabled || isLocked;

  const tagOptions = useMemo(() => {
    if (!schemaCatalog) {
      return [];
    }
    return buildTagOptions(schemaCatalog.tagsByIdent);
  }, [schemaCatalog]);

  const propOptionsByShape = useMemo(() => {
    const map = new Map<string, readonly SearchSelectOption[]>();
    if (!schemaCatalog) {
      return map;
    }

    const sortedProps: SnapshotPropertySchema[] = [];
    for (const prop of schemaCatalog.propertiesByIdent.values()) {
      if (!INTERNAL_PROP_IDENT_SET.has(prop.ident)) {
        sortedProps.push(prop);
      }
    }
    sortedProps.sort((a, b) => (a.title || a.ident).localeCompare(b.title || b.ident) || a.ident.localeCompare(b.ident));

    for (const slot of PUBLIC_PROP_SLOTS) {
      const spec = PROP_SPECS[slot];
      const shapeKey = `${spec.type}:${spec.cardinality}`;
      if (!map.has(shapeKey)) {
        map.set(shapeKey, buildPropOptionsForShape(sortedProps, spec.type, spec.cardinality));
      }
    }
    return map;
  }, [schemaCatalog]);

  return (
    <>
      <div class="folio-card">
        <div class="folio-card-header">
          <div>
            <h3 class="folio-card-title">图谱 Schema 映射与绑定保护</h3>
            <div class="folio-muted">
              以 <code>ident</code> 精确绑定；保持默认时将在初始化启用时按需创建，并始终尊重您在
              Logseq 原生界面重命名后的显示名。
            </div>
          </div>
          <div class="folio-input-group">
            <button
              type="button"
              class="folio-btn"
              disabled={disabled || isRefreshingSchema}
              onClick={() => void onRefreshSchema()}
            >
              {isRefreshingSchema ? '刷新中...' : '刷新图谱 Schema'}
            </button>
          </div>
        </div>

        {requiresUnlockLock && (
          <div class="folio-field-row">
            <div class="folio-input-group">
              <span class="folio-tag-badge">
                {isLocked ? '🔒 绑定已锁定（防误改）' : '🔓 已解锁修改绑定'}
              </span>
              <span class="folio-muted">
                {isLocked
                  ? '图谱已存在共享配置，默认锁定 Tag 与属性映射。'
                  : '保存后将按新绑定懒更新后续触达的实体，不迁移旧数据。'}
              </span>
            </div>
            {isLocked && !confirmingUnlock && (
              <button
                type="button"
                class="folio-btn folio-btn--sm"
                disabled={disabled}
                onClick={() => setConfirmingUnlock(true)}
              >
                解锁修改绑定
              </button>
            )}
          </div>
        )}

        {isLocked && confirmingUnlock && (
          <div class="folio-inline-confirm" role="alertdialog" aria-label="解锁修改绑定确认">
            <div class="folio-banner-title">确认解锁并修改 Schema 绑定？</div>
            <div>
              修改 Tag 或属性绑定<strong>不会自动迁移历史数据</strong>，也
              <strong>不会删除</strong>旧页面与受管块上的原 Tag 或原属性；新绑定仅在后续同步触达对应实体时按需补齐（Lazy
              Apply）。
            </div>
            <div class="folio-input-group">
              <button
                type="button"
                class="folio-btn folio-btn--primary folio-btn--sm"
                onClick={() => {
                  setConfirmingUnlock(false);
                  onConfirmUnlock();
                }}
              >
                确认解锁
              </button>
              <button
                type="button"
                class="folio-btn folio-btn--sm"
                onClick={() => setConfirmingUnlock(false)}
              >
                取消
              </button>
            </div>
          </div>
        )}
      </div>

      <div class="folio-card">
        <h3 class="folio-card-title">公开 Tag 映射（{PUBLIC_TAG_SLOTS.length} 个槽位）</h3>
        <div class="folio-slot-list">
          {PUBLIC_TAG_SLOTS.map((slot) => {
            const spec = TAG_SPECS[slot];
            const binding = draftConfig.bindings.tags[slot];
            const defaultIdent =
              binding.mode === 'default' ? (binding.resolvedIdent ?? spec.defaultIdent) : spec.defaultIdent;
            const liveDefaultTag = schemaCatalog?.tagsByIdent.get(defaultIdent);

            return (
              <div key={slot} class="folio-slot-row" data-slot-kind="tag" data-slot={slot}>
                <div class="folio-slot-meta">
                  <div class="folio-slot-title">
                    <span>#{spec.defaultName}</span>
                    {spec.extendsSlot !== null && (
                      <span class="folio-tag-badge">
                        extends #{TAG_SPECS[spec.extendsSlot].defaultName}
                      </span>
                    )}
                  </div>
                  <span class="folio-mono folio-muted">槽位：{slot}</span>
                </div>

                <SearchSelect
                  id={`folio-tag-select-${slot}`}
                  ariaLabel={`Tag 槽位 ${spec.defaultName}`}
                  defaultOption={{
                    label: liveDefaultTag?.title || spec.defaultName,
                    ident: defaultIdent,
                    existsInGraph: Boolean(liveDefaultTag),
                  }}
                  options={tagOptions}
                  value={binding}
                  disabled={selectorsDisabled}
                  onChange={(next) => onTagBindingChange(slot, next)}
                />
              </div>
            );
          })}
        </div>
      </div>

      <div class="folio-card">
        <h3 class="folio-card-title">公开属性映射（{PUBLIC_PROP_SLOTS.length} 个槽位）</h3>
        <div class="folio-slot-list">
          {PUBLIC_PROP_SLOTS.map((slot) => {
            const spec = PROP_SPECS[slot];
            const active = isPropSpecActive(spec, draftConfig.features);
            const binding = draftConfig.bindings.props[slot];
            const defaultIdent =
              binding.mode === 'default' ? (binding.resolvedIdent ?? spec.defaultIdent) : spec.defaultIdent;
            const liveDefaultProp = schemaCatalog?.propertiesByIdent.get(defaultIdent);
            const options = propOptionsByShape.get(`${spec.type}:${spec.cardinality}`) ?? [];

            const resolvedIdent = resolveCurrentTargetIdent(binding, spec.defaultIdent);
            const resolvedSchemaProp = schemaCatalog?.propertiesByIdent.get(resolvedIdent);
            const allowedBusinessTagIdents =
              isNodePropSpec(spec) && resolvedSchemaProp
                ? Array.from(
                    new Set(
                      resolvedSchemaProp.classes.filter(
                        (classIdent) => classIdent !== BUILTIN_CLASS_IDENTS.page,
                      ),
                    ),
                  )
                : [];

            return (
              <div
                key={slot}
                class={`folio-slot-row ${!active ? 'folio-slot-row--inactive' : ''}`}
                data-slot-kind="prop"
                data-slot={slot}
              >
                <div class="folio-slot-meta">
                  <div class="folio-slot-title">
                    <span>{spec.defaultDisplayName}</span>
                    <span class="folio-tag-badge">
                      挂载于 #{TAG_SPECS[spec.mountOn].defaultName}
                    </span>
                    <span class="folio-tag-badge">
                      {spec.type} · {spec.cardinality}
                    </span>
                    <span class="folio-tag-badge">
                      {spec.level === 'common' ? '通用核心' : 'Readwise 专属'}
                    </span>
                    {!active && (
                      <span class="folio-tag-badge">未启用（需开启 Reader Tags 导入）</span>
                    )}
                  </div>
                  <span class="folio-mono folio-muted">槽位：{slot}</span>
                </div>

                <SearchSelect
                  id={`folio-prop-select-${slot}`}
                  ariaLabel={`属性槽位 ${spec.defaultDisplayName} (${slot})`}
                  defaultOption={{
                    label: liveDefaultProp?.title || spec.defaultDisplayName,
                    ident: defaultIdent,
                    existsInGraph: Boolean(liveDefaultProp),
                    metaText: `${spec.type} · ${spec.cardinality}`,
                  }}
                  options={options}
                  value={binding}
                  disabled={selectorsDisabled}
                  onChange={(next) => onPropBindingChange(slot, next)}
                />

                {isNodePropSpec(spec) && active && (
                  <div class="folio-multiclass-box">
                    {allowedBusinessTagIdents.length >= 2 ? (
                      <>
                        <label
                          class="folio-label"
                          for={`folio-multiclass-select-${spec.slot}`}
                        >
                          新建节点默认 Tag（属性已限定多个业务 Tag）
                        </label>
                        <select
                          id={`folio-multiclass-select-${spec.slot}`}
                          class="folio-select"
                          disabled={disabled}
                          value={
                            draftConfig.bindings.multiClassDefaultTagIdents[spec.slot] ?? ''
                          }
                          onChange={(e) => {
                            const val = (e.target as HTMLSelectElement).value;
                            onMultiClassDefaultChange(spec.slot, val.length > 0 ? val : null);
                          }}
                        >
                          <option value="">-- 请选择新建节点默认 Tag --</option>
                          {allowedBusinessTagIdents.map((tagIdent) => {
                            const tagTitle =
                              schemaCatalog?.tagsByIdent.get(tagIdent)?.title ?? tagIdent;
                            return (
                              <option key={tagIdent} value={tagIdent}>
                                {tagTitle} ({tagIdent})
                              </option>
                            );
                          })}
                        </select>
                      </>
                    ) : allowedBusinessTagIdents.length === 1 && allowedBusinessTagIdents[0] !== undefined ? (
                      <div class="folio-muted">
                        新建节点默认 Tag：自动附加唯一限定 Tag{' '}
                        <strong>
                          {schemaCatalog?.tagsByIdent.get(allowedBusinessTagIdents[0])?.title ??
                            allowedBusinessTagIdents[0]}
                        </strong>{' '}
                        <span class="folio-mono">({allowedBusinessTagIdents[0]})</span>
                      </div>
                    ) : (
                      <div class="folio-muted">
                        新建节点行为：未限定业务 Tag，新建 Page 不额外附加业务 Tag。
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
