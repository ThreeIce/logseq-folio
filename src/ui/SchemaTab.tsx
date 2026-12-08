import { useMemo } from 'preact/hooks';
import type {
  BindingTarget,
  GraphSharedConfigV1,
  TitleSanitizationConfig,
} from '../config/graph-config';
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

export interface SchemaTabProps {
  readonly draftConfig: GraphSharedConfigV1;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly disabled?: boolean;
  readonly isRefreshingSchema?: boolean;
  readonly onImportReaderTagsChange: (next: boolean) => void;
  readonly onTitleSanitizationChange: (next: TitleSanitizationConfig) => void;
  readonly onRefreshSchema: () => Promise<void>;
  readonly onTagBindingChange: (slot: PublicTagSlot, target: BindingTarget) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: BindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
}

const INTERNAL_PROP_IDENT_SET = new Set<string>(
  Object.values(INTERNAL_PROPS).map((spec) => spec.ident),
);

const BUILTIN_CLASS_IDENT_SET = new Set<string>(Object.values(BUILTIN_CLASS_IDENTS));

const TAG_SLOT_SUBLABELS: Readonly<Record<PublicTagSlot, string>> = {
  reference: '文献页面',
  documentNote: '文档笔记块',
  readwiseNote: '继承 #DocumentNote',
  highlight: '高亮摘录块',
  readwiseHighlight: '继承 #Highlight',
};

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

function formatPropSublabel(spec: PropSpec, active: boolean): string {
  const cardLabel = spec.cardinality === 'many' ? '多值' : '单值';
  const mountLabel = `#${TAG_SPECS[spec.mountOn].defaultName}`;
  return active
    ? `${mountLabel} · ${spec.type} · ${cardLabel}`
    : `${mountLabel} · ${spec.type} · ${cardLabel} · 未启用`;
}

export function SchemaTab(props: SchemaTabProps) {
  const {
    draftConfig,
    schemaCatalog,
    disabled = false,
    isRefreshingSchema = false,
    onImportReaderTagsChange,
    onTitleSanitizationChange,
    onRefreshSchema,
    onTagBindingChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
  } = props;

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
    sortedProps.sort(
      (a, b) =>
        (a.title || a.ident).localeCompare(b.title || b.ident) || a.ident.localeCompare(b.ident),
    );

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
    <div class="folio-sections">
      <section class="folio-section" aria-label="通用结构规则">
        <div class="folio-section-title">通用结构规则</div>

        <div class="folio-row">
          <div class="folio-row-text">
            <div class="folio-row-title">写入 Reader 标签</div>
            <div class="folio-row-desc">
              将文档与高亮的 Reader 标签写入对应页面与块属性（同时作用于批量同步与手动导入）。
            </div>
          </div>
          <input
            type="checkbox"
            aria-label="写入 Reader 标签"
            disabled={disabled}
            checked={draftConfig.features.importReaderTags}
            onChange={(e) => onImportReaderTagsChange((e.target as HTMLInputElement).checked)}
          />
        </div>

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
            value={draftConfig.titleSanitization.slashReplacement}
            onInput={(e) =>
              onTitleSanitizationChange({
                ...draftConfig.titleSanitization,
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
            value={draftConfig.titleSanitization.hashReplacement}
            onInput={(e) =>
              onTitleSanitizationChange({
                ...draftConfig.titleSanitization,
                hashReplacement: (e.target as HTMLInputElement).value,
              })
            }
          />
        </div>
      </section>

      <section class="folio-section" aria-label="公开 Tag 与属性映射">
        <div class="folio-bind-header">
          <div class="folio-section-heading folio-section-heading--flush">
            公开 Tag 映射（{PUBLIC_TAG_SLOTS.length} 项）
          </div>
          <button
            type="button"
            class="folio-btn"
            disabled={disabled || isRefreshingSchema}
            onClick={() => void onRefreshSchema()}
          >
            {isRefreshingSchema ? '刷新中...' : '刷新 Schema'}
          </button>
        </div>

        <div class="folio-schema-note">
          默认 Tag 与属性仅在初始化或保存且功能启用时按需创建；已存在的原生重命名会被保留，改绑映射仅影响后续同步与导入，不迁移历史页面。
        </div>

        {PUBLIC_TAG_SLOTS.map((slot) => {
          const spec = TAG_SPECS[slot];
          const binding = draftConfig.bindings.tags[slot];
          const defaultIdent =
            binding.mode === 'default'
              ? (binding.resolvedIdent ?? spec.defaultIdent)
              : spec.defaultIdent;
          const liveDefaultTag = schemaCatalog?.tagsByIdent.get(defaultIdent);

          return (
            <div key={slot} class="folio-bind-row" data-slot-kind="tag" data-slot={slot}>
              <div>
                <div class="folio-row-title">#{spec.defaultName}</div>
                <div class="folio-row-desc">{TAG_SLOT_SUBLABELS[slot]}</div>
              </div>

              <div class="folio-bind-control">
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
                  disabled={disabled}
                  onChange={(next) => onTagBindingChange(slot, next)}
                />
              </div>
            </div>
          );
        })}

        <div class="folio-section-heading">公开属性映射（{PUBLIC_PROP_SLOTS.length} 项）</div>

        {PUBLIC_PROP_SLOTS.map((slot) => {
          const spec = PROP_SPECS[slot];
          const active = isPropSpecActive(spec, draftConfig.features);
          const binding = draftConfig.bindings.props[slot];
          const defaultIdent =
            binding.mode === 'default'
              ? (binding.resolvedIdent ?? spec.defaultIdent)
              : spec.defaultIdent;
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
              class={`folio-bind-row ${!active ? 'folio-bind-row--inactive' : ''}`}
              data-slot-kind="prop"
              data-slot={slot}
            >
              <div>
                <div class="folio-row-title">{spec.defaultDisplayName}</div>
                <div class="folio-row-desc">{formatPropSublabel(spec, active)}</div>
              </div>

              <div class="folio-bind-control">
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
                  disabled={disabled}
                  onChange={(next) => onPropBindingChange(slot, next)}
                />

                {isNodePropSpec(spec) && active && allowedBusinessTagIdents.length >= 2 && (
                  <div class="folio-multiclass-row">
                    <label
                      class="folio-multiclass-label"
                      for={`folio-multiclass-select-${spec.slot}`}
                    >
                      新建节点默认 Tag
                    </label>
                    <select
                      id={`folio-multiclass-select-${spec.slot}`}
                      class="folio-select"
                      disabled={disabled}
                      value={draftConfig.bindings.multiClassDefaultTagIdents[spec.slot] ?? ''}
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
                  </div>
                )}

                {isNodePropSpec(spec) &&
                  active &&
                  allowedBusinessTagIdents.length === 1 &&
                  allowedBusinessTagIdents[0] !== undefined && (
                    <div class="folio-multiclass-note">
                      自动附加唯一限定 Tag：
                      {schemaCatalog?.tagsByIdent.get(allowedBusinessTagIdents[0])?.title ??
                        allowedBusinessTagIdents[0]}
                    </div>
                  )}
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}
