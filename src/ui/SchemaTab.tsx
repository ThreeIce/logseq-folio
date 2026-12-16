import { useMemo } from 'preact/hooks';
import type {
  BindingTarget,
  GraphSharedConfigV2,
  TitleSanitizationConfig,
} from '../config/graph-config';
import {
  BUILTIN_CLASS_IDENTS,
  INTERNAL_PROPS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  TAG_SPECS,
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
import type { I18nDictionary } from '../i18n/dictionary';
import { useI18n } from './i18n';
import {
  SearchSelect,
  TagPicker,
  type SearchSelectOption,
  type TagPickerOption,
} from './SearchSelect';

export interface SchemaTabProps {
  readonly draftConfig: GraphSharedConfigV2;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly disabled?: boolean;
  readonly onTitleSanitizationChange: (next: TitleSanitizationConfig) => void;
  readonly onTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onPropEnabledChange: (slot: PublicPropSlot, enabled: boolean) => void;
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

function resolveCurrentTargetIdent(binding: BindingTarget, defaultIdent: string): string {
  return binding.mode === 'existing' ? binding.ident : (binding.resolvedIdent ?? defaultIdent);
}

function isNodePropSpec(spec: PropSpec): spec is PropSpec & { readonly slot: NodePropSlot } {
  return spec.type === 'node';
}

function FlatCheckbox(props: {
  readonly checked: boolean;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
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

export function SchemaTab(props: SchemaTabProps) {
  const {
    draftConfig,
    schemaCatalog,
    disabled = false,
    onTitleSanitizationChange,
    onTagEnabledChange,
    onPropEnabledChange,
    onTagBindingChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
  } = props;
  const { t } = useI18n();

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
        map.set(
          shapeKey,
          buildPropOptionsForShape(sortedProps, spec.type, spec.cardinality, t.schema),
        );
      }
    }
    return map;
  }, [schemaCatalog, t.schema]);

  const refPropSlots = useMemo(
    () => PUBLIC_PROP_SLOTS.filter((slot) => PROP_SPECS[slot].mountOn === 'reference'),
    [],
  );

  const highlightPropSlots = useMemo(
    () => PUBLIC_PROP_SLOTS.filter((slot) => PROP_SPECS[slot].mountOn === 'highlight'),
    [],
  );

  const renderTagRow = (slot: PublicTagSlot) => {
    const spec = TAG_SPECS[slot];
    const slotCfg = draftConfig.bindings.tags[slot];
    const binding = slotCfg.target;
    const defaultIdent =
      binding.mode === 'default'
        ? (binding.resolvedIdent ?? spec.defaultIdent)
        : spec.defaultIdent;
    const liveDefaultTag = schemaCatalog?.tagsByIdent.get(defaultIdent);

    return (
      <div
        key={slot}
        class={`folio-flat-row ${slotCfg.enabled ? '' : 'folio-flat-row--off'}`}
        data-slot-kind="tag"
        data-slot={slot}
      >
        <div class="folio-flat-line">
          <div class="folio-flat-left">
            <FlatCheckbox
              checked={slotCfg.enabled}
              ariaLabel={t.schema.enableTagAriaLabel(spec.defaultName)}
              disabled={disabled}
              onToggle={() => onTagEnabledChange(slot, !slotCfg.enabled)}
            />
            <span class="folio-flat-name">#{spec.defaultName}</span>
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
                onChange={(next) => onTagBindingChange(slot, next)}
              />
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderPropRow = (slot: PublicPropSlot) => {
    const spec = PROP_SPECS[slot];
    const slotCfg = draftConfig.bindings.props[slot];
    const binding = slotCfg.target;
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

    const tagPickerOptions: TagPickerOption[] = allowedBusinessTagIdents.map((tagIdent) => ({
      ident: tagIdent,
      title: schemaCatalog?.tagsByIdent.get(tagIdent)?.title || tagIdent,
    }));

    const cardLabel =
      spec.cardinality === 'many' ? t.schema.cardinalityMany : t.schema.cardinalityOne;

    return (
      <div
        key={slot}
        class={`folio-flat-row ${slotCfg.enabled ? '' : 'folio-flat-row--off'}`}
        data-slot-kind="prop"
        data-slot={slot}
      >
        <div class="folio-flat-line">
          <div class="folio-flat-left">
            <FlatCheckbox
              checked={slotCfg.enabled}
              ariaLabel={t.schema.enablePropAriaLabel(spec.defaultDisplayName, slot)}
              disabled={disabled}
              onToggle={() => onPropEnabledChange(slot, !slotCfg.enabled)}
            />
            <span class="folio-flat-name">{spec.defaultDisplayName}</span>
            <span class="folio-flat-meta">
              {spec.type} · {cardLabel}
            </span>
          </div>

          <div class="folio-flat-right">
            {slotCfg.enabled && (
              <SearchSelect
                id={`folio-prop-select-${slot}`}
                ariaLabel={t.schema.propSlotAriaLabel(spec.defaultDisplayName, slot)}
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
            )}
          </div>
        </div>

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
              ariaLabel={t.schema.multiClassTagPickerAriaLabel(
                spec.defaultDisplayName,
                spec.slot,
              )}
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
                #{schemaCatalog?.tagsByIdent.get(allowedBusinessTagIdents[0])?.title ||
                  allowedBusinessTagIdents[0]}
              </span>
            </div>
          )}
      </div>
    );
  };

  return (
    <div class="folio-groups">
      <section class="folio-group" aria-label={t.schema.titleSanitizationTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.titleSanitizationTitle}</span>
        </div>

        <div class="folio-inline-pair">
          <div class="folio-inline-field">
            <div>
              <label class="folio-inline-title" for="folio-slash-replacement">
                {t.schema.slashReplacementLabel}
              </label>
              <div class="folio-inline-desc">{t.schema.replacementDesc}</div>
            </div>
            <input
              id="folio-slash-replacement"
              type="text"
              class="folio-rep-input"
              aria-label={t.schema.slashReplacementLabel}
              placeholder={t.schema.replacementPlaceholder}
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

          <div class="folio-inline-field">
            <div>
              <label class="folio-inline-title" for="folio-hash-replacement">
                {t.schema.hashReplacementLabel}
              </label>
              <div class="folio-inline-desc">{t.schema.replacementDesc}</div>
            </div>
            <input
              id="folio-hash-replacement"
              type="text"
              class="folio-rep-input"
              aria-label={t.schema.hashReplacementLabel}
              placeholder={t.schema.replacementPlaceholder}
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
        </div>
      </section>

      <section class="folio-group" aria-label={t.schema.referencePageTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.referencePageTitle}</span>
        </div>
        {renderTagRow('reference')}
        {refPropSlots.map(renderPropRow)}
      </section>

      <section class="folio-group" aria-label={t.schema.documentNoteBlockTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.documentNoteBlockTitle}</span>
        </div>
        {renderTagRow('documentNote')}
      </section>

      <section class="folio-group" aria-label={t.schema.highlightBlockTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.highlightBlockTitle}</span>
        </div>
        {renderTagRow('highlight')}
        {highlightPropSlots.map(renderPropRow)}
      </section>
    </div>
  );
}
