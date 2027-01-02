import { useMemo } from 'preact/hooks';
import type {
  GraphSharedConfigV3,
  PropBindingTarget,
  SourceTagBindingTarget,
  TagBindingTarget,
} from '../config/graph-config';
import {
  findPendingDefaultPropertyConflict,
  findPendingDefaultSourceTagConflict,
  findPendingDefaultTagConflict,
  resolveDefaultPropTargetIdent,
  resolveSharedTagTargetIdent,
} from '../config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_TARGETS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_TAG_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  type PropSpec,
} from '../domain/schema-specs';
import type {
  Cardinality,
  DefaultPropKey,
  GraphSchemaCatalog,
  NodePropSlot,
  PropSlotOptions,
  PropValueType,
  PublicPropSlot,
  PublicTagSlot,
  SnapshotPropertySchema,
  SnapshotTagSchema,
  SourceId,
} from '../domain/types';
import type { I18nDictionary } from '../i18n/dictionary';
import { useI18n } from './i18n';
import { isPropSlotMarked, isSourceTagSlotMarked, isTagSlotMarked } from './schema-markers';
import {
  SearchSelect,
  TagPicker,
  type SearchSelectFollowSharedValue,
  type SearchSelectOption,
  type SearchSelectSharedDefaultOption,
  type SearchSelectValue,
  type TagPickerOption,
} from './SearchSelect';
import { FlatSwitch } from './source-controls';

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
  schemaCopy: I18nDictionary['schema'],
): SearchSelectOption[] {
  const compatible: SearchSelectOption[] = [];
  const incompatible: SearchSelectOption[] = [];

  for (const prop of props) {
    const typeMatches = prop.type === expectedType;
    const cardinalityMatches = prop.cardinality === expectedCardinality;
    const isCompatible = typeMatches && cardinalityMatches;

    let incompatibilityReason: string | undefined;
    if (!typeMatches) {
      incompatibilityReason = schemaCopy.typeMismatch(expectedType, prop.type);
    } else if (!cardinalityMatches) {
      incompatibilityReason = schemaCopy.cardinalityMismatch(expectedCardinality, prop.cardinality);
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

function isNodePropSpec(spec: PropSpec): spec is PropSpec & { readonly slot: NodePropSlot } {
  return spec.type === 'node';
}

function getDefaultTriggerLabel(
  defaultKey: DefaultPropKey,
  schemaCopy: I18nDictionary['schema'],
): string {
  if (defaultKey === 'tags') {
    return schemaCopy.defaultSharedTags;
  }
  if (defaultKey === 'collections') {
    return schemaCopy.defaultSharedCollections;
  }
  return schemaCopy.defaultOption;
}

function toTagBindingTarget(value: SearchSelectValue): TagBindingTarget {
  if (value.mode === 'existing') {
    return { mode: 'existing', ident: value.ident };
  }
  return value.resolvedIdent !== undefined
    ? { mode: 'default', resolvedIdent: value.resolvedIdent }
    : { mode: 'default' };
}

function toSourceTagBindingTarget(value: SearchSelectFollowSharedValue): SourceTagBindingTarget {
  if (value.mode === 'shared') {
    return { mode: 'shared' };
  }
  if (value.mode === 'existing') {
    return { mode: 'existing', ident: value.ident };
  }
  return value.resolvedIdent !== undefined
    ? { mode: 'default', resolvedIdent: value.resolvedIdent }
    : { mode: 'default' };
}

function toPropBindingTarget(
  value: SearchSelectValue,
  fallbackDefaultKey: DefaultPropKey,
): PropBindingTarget {
  if (value.mode === 'existing') {
    return { mode: 'existing', ident: value.ident };
  }
  const defaultKey = value.defaultKey ?? fallbackDefaultKey;
  return value.resolvedIdent !== undefined
    ? { mode: 'default', defaultKey, resolvedIdent: value.resolvedIdent }
    : { mode: 'default', defaultKey };
}

export interface FlatCheckboxProps {
  readonly checked: boolean;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}

export function FlatCheckbox(props: FlatCheckboxProps) {
  const { checked, ariaLabel, disabled, onToggle } = props;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      class="folio-cb"
      disabled={disabled}
      onClick={onToggle}
    >
      {checked && (
        <svg
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polyline points="2.2 6.2 4.8 8.8 9.8 3.2" />
        </svg>
      )}
    </button>
  );
}

export interface SchemaTagMappingListProps {
  readonly slots: readonly PublicTagSlot[];
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
  readonly disabled?: boolean;
  readonly onTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onTagBindingChange: (slot: PublicTagSlot, target: TagBindingTarget) => void;
}

export function SchemaTagMappingList(props: SchemaTagMappingListProps) {
  const {
    slots,
    draftConfig,
    persistedConfig,
    schemaCatalog,
    graphUninitialized,
    disabled = false,
    onTagEnabledChange,
    onTagBindingChange,
  } = props;
  const { t } = useI18n();

  const tagOptions = useMemo(() => {
    if (!schemaCatalog) {
      return [];
    }
    return buildTagOptions(schemaCatalog.tagsByIdent);
  }, [schemaCatalog]);

  return (
    <>
      {slots.map((slot) => {
        const spec = TAG_SPECS[slot];
        const slotCfg = draftConfig.bindings.tags[slot];
        const binding = slotCfg.target;
        const defaultIdent =
          binding.mode === 'default'
            ? (binding.resolvedIdent ?? spec.defaultIdent)
            : spec.defaultIdent;
        const liveDefaultTag = schemaCatalog?.tagsByIdent.get(defaultIdent);
        const tagConflict = schemaCatalog
          ? findPendingDefaultTagConflict(slot, draftConfig, schemaCatalog)
          : null;
        const marked = isTagSlotMarked({
          slot,
          draftConfig,
          persistedConfig,
          schemaCatalog,
          graphUninitialized,
        });

        return (
          <div
            key={slot}
            class={`folio-flat-row ${slotCfg.enabled ? '' : 'folio-flat-row--off'}`}
            data-slot-kind="tag"
            data-slot={slot}
            data-marked={marked ? 'true' : 'false'}
          >
            <div class="folio-flat-line">
              <div class="folio-flat-left">
                <FlatCheckbox
                  checked={slotCfg.enabled}
                  ariaLabel={t.schema.enableTagAriaLabel(spec.defaultName)}
                  disabled={disabled}
                  onToggle={() => onTagEnabledChange(slot, !slotCfg.enabled)}
                />
                <span class="folio-flat-name">
                  {t.schema.tags[slot]}
                  {marked && (
                    <span class="folio-schema-mark" aria-hidden="true">
                      *
                    </span>
                  )}
                </span>
              </div>

              <div class="folio-flat-right">
                {slotCfg.enabled && (
                  <SearchSelect
                    id={`folio-tag-select-${slot}`}
                    ariaLabel={t.schema.tagSlotAriaLabel(spec.defaultName)}
                    defaultOption={{
                      label: liveDefaultTag?.title || spec.defaultName,
                      ident: defaultIdent,
                      existsInGraph: Boolean(liveDefaultTag),
                    }}
                    options={tagOptions}
                    value={binding}
                    disabled={disabled}
                    onChange={(next) => onTagBindingChange(slot, toTagBindingTarget(next))}
                  />
                )}
              </div>
            </div>

            {tagConflict !== null && (
              <div class="folio-sub-row folio-sub-row--warn" role="alert">
                <span class="folio-sub-label folio-sub-label--warn">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {t.schema.conflictTagCompatible(tagConflict.conflictingTitle)}
                </span>
                <button
                  type="button"
                  class="folio-conflict-bind-btn"
                  disabled={disabled}
                  onClick={() =>
                    onTagBindingChange(slot, {
                      mode: 'existing',
                      ident: tagConflict.conflictingIdent,
                    })
                  }
                >
                  {t.schema.conflictBindExisting}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

export interface SchemaSourceTagMappingListProps {
  readonly sourceId: SourceId;
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
  readonly disabled?: boolean;
  readonly onSourceTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onSourceTagBindingChange: (
    slot: PublicTagSlot,
    target: SourceTagBindingTarget,
  ) => void;
}

export function SchemaSourceTagMappingList(props: SchemaSourceTagMappingListProps) {
  const {
    sourceId,
    draftConfig,
    persistedConfig,
    schemaCatalog,
    graphUninitialized,
    disabled = false,
    onSourceTagEnabledChange,
    onSourceTagBindingChange,
  } = props;
  const { t } = useI18n();

  const tagOptions = useMemo(() => {
    if (!schemaCatalog) {
      return [];
    }
    return buildTagOptions(schemaCatalog.tagsByIdent);
  }, [schemaCatalog]);

  return (
    <>
      {PUBLIC_TAG_SLOTS.map((slot) => {
        const spec = SOURCE_TAG_SPECS[sourceId][slot];
        const slotCfg = draftConfig.bindings.sourceTags[sourceId][slot];
        const binding = slotCfg.target;
        const sharedSlotCfg = draftConfig.bindings.tags[slot];
        const sharedIdent = resolveSharedTagTargetIdent(slot, draftConfig);
        const liveSharedTag = schemaCatalog?.tagsByIdent.get(sharedIdent);
        const sharedLabel = liveSharedTag?.title || TAG_SPECS[slot].defaultName;
        const defaultIdent =
          binding.mode === 'default'
            ? (binding.resolvedIdent ?? spec.defaultIdent)
            : spec.defaultIdent;
        const liveDefaultTag = schemaCatalog?.tagsByIdent.get(defaultIdent);
        const defaultTagName = liveDefaultTag?.title || spec.defaultName;
        const tagConflict = schemaCatalog
          ? findPendingDefaultSourceTagConflict(sourceId, slot, draftConfig, schemaCatalog)
          : null;
        const marked = isSourceTagSlotMarked({
          sourceId,
          slot,
          draftConfig,
          persistedConfig,
          schemaCatalog,
          graphUninitialized,
        });
        const slotLabel = t.schema.sourceTagLabels[slot];

        return (
          <div
            key={slot}
            class={`folio-flat-row ${slotCfg.enabled ? '' : 'folio-flat-row--off'}`}
            data-slot-kind="source-tag"
            data-source={sourceId}
            data-slot={slot}
            data-marked={marked ? 'true' : 'false'}
          >
            <div class="folio-flat-line">
              <div class="folio-flat-left">
                <FlatCheckbox
                  checked={slotCfg.enabled}
                  ariaLabel={t.schema.enableSourceTagAriaLabel(slotLabel)}
                  disabled={disabled}
                  onToggle={() => onSourceTagEnabledChange(slot, !slotCfg.enabled)}
                />
                <span class="folio-flat-name">
                  {slotLabel}
                  {marked && (
                    <span class="folio-schema-mark" aria-hidden="true">
                      *
                    </span>
                  )}
                </span>
              </div>

              <div class="folio-flat-right">
                {slotCfg.enabled && (
                  <SearchSelect
                    id={`folio-source-tag-select-${sourceId}-${slot}`}
                    ariaLabel={t.schema.sourceTagSlotAriaLabel(slotLabel)}
                    followSharedOption={{
                      available: sharedSlotCfg.enabled,
                      sharedLabel,
                      sharedIdent,
                      unavailableWarning: t.schema.followSharedDisabledWarning,
                    }}
                    defaultOption={{
                      label: `#${defaultTagName}`,
                      ident: defaultIdent,
                      existsInGraph: Boolean(liveDefaultTag),
                    }}
                    defaultTriggerLabel={t.schema.sourceDefaultTagTrigger(defaultTagName)}
                    defaultIsCustom
                    existingLabelPrefix="#"
                    options={tagOptions}
                    value={binding}
                    disabled={disabled}
                    onChange={(next: SearchSelectFollowSharedValue) =>
                      onSourceTagBindingChange(slot, toSourceTagBindingTarget(next))
                    }
                  />
                )}
              </div>
            </div>

            {tagConflict !== null && (
              <div class="folio-sub-row folio-sub-row--warn" role="alert">
                <span class="folio-sub-label folio-sub-label--warn">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {t.schema.conflictTagCompatible(tagConflict.conflictingTitle)}
                </span>
                <button
                  type="button"
                  class="folio-conflict-bind-btn"
                  disabled={disabled}
                  onClick={() =>
                    onSourceTagBindingChange(slot, {
                      mode: 'existing',
                      ident: tagConflict.conflictingIdent,
                    })
                  }
                >
                  {t.schema.conflictBindExisting}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

export interface SchemaPropMappingListProps {
  readonly slots: readonly PublicPropSlot[];
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
  readonly disabled?: boolean;
  readonly onPropEnabledChange: (slot: PublicPropSlot, enabled: boolean) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: PropBindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
  readonly onPropOptionsChange?: (next: PropSlotOptions) => void;
}

export function SchemaPropMappingList(props: SchemaPropMappingListProps) {
  const {
    slots,
    draftConfig,
    persistedConfig,
    schemaCatalog,
    graphUninitialized,
    disabled = false,
    onPropEnabledChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
    onPropOptionsChange,
  } = props;
  const { t } = useI18n();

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

    for (const slot of slots) {
      const spec = PROP_SPECS[slot];
      const shapeKey = `${spec.type}:${spec.cardinality}`;
      if (!map.has(shapeKey)) {
        map.set(
          shapeKey,
          buildPropOptionsForShape(sortedProps, spec.type, spec.cardinality, t.schema),
        );
      }
    }
    return map;
  }, [schemaCatalog, slots, t.schema]);

  const taxonomySharedDefaultOptions = useMemo<readonly SearchSelectSharedDefaultOption[]>(() => {
    const result: SearchSelectSharedDefaultOption[] = [];
    for (const target of Object.values(DEFAULT_PROP_TARGETS)) {
      if (!target.shareableInTaxonomyPicker) {
        continue;
      }
      if (schemaCatalog?.propertiesByIdent.has(target.ident)) {
        continue;
      }
      const label =
        target.key === 'tags'
          ? t.schema.defaultTagsOption
          : target.key === 'collections'
            ? t.schema.defaultCollectionsOption
            : target.displayName;
      result.push({
        defaultKey: target.key,
        label,
        ident: target.ident,
        metaText: `${target.type} · ${target.cardinality}`,
      });
    }
    return result;
  }, [schemaCatalog, t.schema]);

  return (
    <>
      {slots.map((slot) => {
        const spec = PROP_SPECS[slot];
        const slotCfg = draftConfig.bindings.props[slot];
        const binding = slotCfg.target;
        const displayName = t.schema.props[slot];
        const ownDefaultTarget = DEFAULT_PROP_TARGETS[spec.defaultKey];
        const ownDefaultIdent =
          binding.mode === 'default' && binding.defaultKey === spec.defaultKey
            ? schemaCatalog
              ? resolveDefaultPropTargetIdent(slot, draftConfig, schemaCatalog)
              : (binding.resolvedIdent ?? ownDefaultTarget.ident)
            : ownDefaultTarget.ident;
        const liveOwnDefaultProp = schemaCatalog?.propertiesByIdent.get(ownDefaultIdent);
        const options = propOptionsByShape.get(`${spec.type}:${spec.cardinality}`) ?? [];

        const effectiveDefaultTarget =
          binding.mode === 'default' ? DEFAULT_PROP_TARGETS[binding.defaultKey] : ownDefaultTarget;
        const resolvedIdent =
          binding.mode === 'existing'
            ? binding.ident
            : schemaCatalog
              ? resolveDefaultPropTargetIdent(slot, draftConfig, schemaCatalog)
              : (binding.resolvedIdent ?? effectiveDefaultTarget.ident);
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

        const tagPickerOptions: TagPickerOption[] = allowedBusinessTagIdents.map((tagIdent) => ({
          ident: tagIdent,
          title: schemaCatalog?.tagsByIdent.get(tagIdent)?.title || tagIdent,
        }));

        const cardLabel =
          spec.cardinality === 'many' ? t.schema.cardinalityMany : t.schema.cardinalityOne;
        const defaultTriggerLabel =
          binding.mode === 'default'
            ? getDefaultTriggerLabel(binding.defaultKey, t.schema)
            : undefined;
        const propConflict = schemaCatalog
          ? findPendingDefaultPropertyConflict(slot, draftConfig, schemaCatalog)
          : null;
        const marked = isPropSlotMarked({
          slot,
          draftConfig,
          persistedConfig,
          schemaCatalog,
          graphUninitialized,
        });

        return (
          <div
            key={slot}
            class={`folio-flat-row ${slotCfg.enabled ? '' : 'folio-flat-row--off'}`}
            data-slot-kind="prop"
            data-slot={slot}
            data-marked={marked ? 'true' : 'false'}
          >
            <div class="folio-flat-line">
              <div class="folio-flat-left">
                <FlatCheckbox
                  checked={slotCfg.enabled}
                  ariaLabel={t.schema.enablePropAriaLabel(displayName, slot)}
                  disabled={disabled}
                  onToggle={() => onPropEnabledChange(slot, !slotCfg.enabled)}
                />
                <span class="folio-flat-name">
                  {displayName}
                  {marked && (
                    <span class="folio-schema-mark" aria-hidden="true">
                      *
                    </span>
                  )}
                </span>
                <span class="folio-flat-meta">
                  {spec.type} · {cardLabel}
                </span>
              </div>

              <div class="folio-flat-right">
                {slotCfg.enabled && (
                  <SearchSelect
                    id={`folio-prop-select-${slot}`}
                    ariaLabel={t.schema.propSlotAriaLabel(displayName, slot)}
                    defaultOption={{
                      label: liveOwnDefaultProp?.title || ownDefaultTarget.displayName,
                      ident: ownDefaultIdent,
                      existsInGraph: Boolean(liveOwnDefaultProp),
                      metaText: `${spec.type} · ${spec.cardinality}`,
                      defaultKey: spec.defaultKey,
                    }}
                    sharedDefaultOptions={
                      spec.isTaxonomy ? taxonomySharedDefaultOptions : undefined
                    }
                    defaultTriggerLabel={defaultTriggerLabel}
                    options={options}
                    value={binding}
                    disabled={disabled}
                    onChange={(next) =>
                      onPropBindingChange(slot, toPropBindingTarget(next, spec.defaultKey))
                    }
                  />
                )}
              </div>
            </div>

            {propConflict !== null && (
              <div class="folio-sub-row folio-sub-row--warn" role="alert">
                <span class="folio-sub-label folio-sub-label--warn">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {propConflict.compatible
                    ? t.schema.conflictPropCompatible(propConflict.conflictingTitle)
                    : t.schema.conflictPropIncompatible(
                        propConflict.conflictingTitle,
                        propConflict.actualType,
                        propConflict.actualCardinality === 'many'
                          ? t.schema.cardinalityMany
                          : t.schema.cardinalityOne,
                      )}
                </span>
                {propConflict.compatible && (
                  <button
                    type="button"
                    class="folio-conflict-bind-btn"
                    disabled={disabled}
                    onClick={() =>
                      onPropBindingChange(slot, {
                        mode: 'existing',
                        ident: propConflict.conflictingIdent,
                      })
                    }
                  >
                    {t.schema.conflictBindExisting}
                  </button>
                )}
              </div>
            )}

            {slotCfg.enabled && slot === 'author' && onPropOptionsChange && (
              <div class="folio-sub-row">
                <span class="folio-sub-label">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {t.schema.authorIncludeAllRoles}
                </span>
                <FlatSwitch
                  id="folio-prop-opt-author-all-roles"
                  label={t.schema.authorIncludeAllRoles}
                  checked={draftConfig.bindings.propOptions.author.includeAllCreatorRoles}
                  disabled={disabled}
                  onChange={(checked) =>
                    onPropOptionsChange({
                      ...draftConfig.bindings.propOptions,
                      author: { includeAllCreatorRoles: checked },
                    })
                  }
                />
              </div>
            )}

            {slotCfg.enabled && slot === 'zoteroTags' && onPropOptionsChange && (
              <div class="folio-sub-row">
                <span class="folio-sub-label">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {t.schema.zoteroTagsExcludeAuto}
                </span>
                <FlatSwitch
                  id="folio-prop-opt-zotero-exclude-auto"
                  label={t.schema.zoteroTagsExcludeAuto}
                  checked={draftConfig.bindings.propOptions.zoteroTags.excludeAutoTags}
                  disabled={disabled}
                  onChange={(checked) =>
                    onPropOptionsChange({
                      ...draftConfig.bindings.propOptions,
                      zoteroTags: { excludeAutoTags: checked },
                    })
                  }
                />
              </div>
            )}

            {slotCfg.enabled && isNodePropSpec(spec) && allowedBusinessTagIdents.length >= 2 && (
              <div class="folio-sub-row">
                <span class="folio-sub-label">
                  <span class="folio-sub-branch" aria-hidden="true">
                    └
                  </span>
                  {t.schema.defaultNewNodeTag}
                </span>
                <TagPicker
                  id={`folio-multiclass-select-${spec.slot}`}
                  ariaLabel={t.schema.multiClassTagPickerAriaLabel(displayName, spec.slot)}
                  options={tagPickerOptions}
                  value={draftConfig.bindings.multiClassDefaultTagIdents[spec.slot] ?? null}
                  disabled={disabled}
                  onChange={(tagIdent) => onMultiClassDefaultChange(spec.slot, tagIdent)}
                />
              </div>
            )}

            {slotCfg.enabled &&
              isNodePropSpec(spec) &&
              allowedBusinessTagIdents.length === 1 &&
              allowedBusinessTagIdents[0] !== undefined && (
                <div class="folio-sub-row">
                  <span class="folio-sub-label">
                    <span class="folio-sub-branch" aria-hidden="true">
                      └
                    </span>
                    {t.schema.defaultNewNodeTag}
                  </span>
                  <span class="folio-map-static-tag">
                    #
                    {schemaCatalog?.tagsByIdent.get(allowedBusinessTagIdents[0])?.title ||
                      allowedBusinessTagIdents[0]}
                  </span>
                </div>
              )}
          </div>
        );
      })}
    </>
  );
}
