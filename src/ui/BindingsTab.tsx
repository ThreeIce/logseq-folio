import { useMemo } from 'preact/hooks';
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
  readonly disabled?: boolean;
  readonly isRefreshingSchema?: boolean;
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

export function BindingsTab(props: BindingsTabProps) {
  const {
    draftConfig,
    schemaCatalog,
    disabled = false,
    isRefreshingSchema = false,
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
      (a, b) => (a.title || a.ident).localeCompare(b.title || b.ident) || a.ident.localeCompare(b.ident),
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
    <>
      <div class="folio-bind-header">
        <div class="folio-section-heading folio-section-heading--flush">
          Tag（{PUBLIC_TAG_SLOTS.length} 项）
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

      {PUBLIC_TAG_SLOTS.map((slot) => {
        const spec = TAG_SPECS[slot];
        const binding = draftConfig.bindings.tags[slot];
        const defaultIdent =
          binding.mode === 'default' ? (binding.resolvedIdent ?? spec.defaultIdent) : spec.defaultIdent;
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

      <div class="folio-section-heading">属性（{PUBLIC_PROP_SLOTS.length} 项）</div>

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
    </>
  );
}
