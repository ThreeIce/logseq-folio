import type {
  GraphSharedConfigV3,
  PropBindingTarget,
  TagBindingTarget,
  TitleSanitizationConfig,
} from '../config/graph-config';
import { PUBLIC_TAG_SLOTS, SHARED_PROP_SLOTS } from '../domain/schema-specs';
import type {
  GraphSchemaCatalog,
  NodePropSlot,
  PropSlotOptions,
  PublicPropSlot,
  PublicTagSlot,
} from '../domain/types';
import { useI18n } from './i18n';
import { isTitleSanitizationFieldMarked } from './schema-markers';
import { SchemaPropMappingList, SchemaTagMappingList } from './SchemaFieldList';
import { FlatSwitch } from './source-controls';

export interface SchemaTabProps {
  readonly draftConfig: GraphSharedConfigV3;
  readonly persistedConfig: GraphSharedConfigV3 | null;
  readonly schemaCatalog: GraphSchemaCatalog | null;
  readonly graphUninitialized: boolean;
  readonly disabled?: boolean;
  readonly onTitleSanitizationChange: (next: TitleSanitizationConfig) => void;
  readonly onTagEnabledChange: (slot: PublicTagSlot, enabled: boolean) => void;
  readonly onPropEnabledChange: (slot: PublicPropSlot, enabled: boolean) => void;
  readonly onTagBindingChange: (slot: PublicTagSlot, target: TagBindingTarget) => void;
  readonly onPropBindingChange: (slot: PublicPropSlot, target: PropBindingTarget) => void;
  readonly onMultiClassDefaultChange: (slot: NodePropSlot, tagIdent: string | null) => void;
  readonly onPropOptionsChange: (next: PropSlotOptions) => void;
}

export function SchemaTab(props: SchemaTabProps) {
  const {
    draftConfig,
    persistedConfig,
    schemaCatalog,
    graphUninitialized,
    disabled = false,
    onTitleSanitizationChange,
    onTagEnabledChange,
    onPropEnabledChange,
    onTagBindingChange,
    onPropBindingChange,
    onMultiClassDefaultChange,
    onPropOptionsChange,
  } = props;
  const { t } = useI18n();

  const persistedSanitization = persistedConfig?.titleSanitization ?? null;
  const slashMarked = isTitleSanitizationFieldMarked({
    field: 'slashReplacement',
    draft: draftConfig.titleSanitization,
    persisted: persistedSanitization,
    graphUninitialized,
  });
  const hashMarked = isTitleSanitizationFieldMarked({
    field: 'hashReplacement',
    draft: draftConfig.titleSanitization,
    persisted: persistedSanitization,
    graphUninitialized,
  });
  const hierarchyMarked = isTitleSanitizationFieldMarked({
    field: 'preserveTaxonomyHierarchy',
    draft: draftConfig.titleSanitization,
    persisted: persistedSanitization,
    graphUninitialized,
  });

  return (
    <div class="folio-groups">
      <section class="folio-group" aria-label={t.schema.titleSanitizationTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.titleSanitizationTitle}</span>
        </div>

        <div class="folio-inline-pair">
          <div class="folio-inline-field" data-marked={slashMarked ? 'true' : 'false'}>
            <div>
              <label class="folio-inline-title" for="folio-slash-replacement">
                {t.schema.slashReplacementLabel}
                {slashMarked && (
                  <span class="folio-schema-mark" aria-hidden="true">
                    *
                  </span>
                )}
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

          <div class="folio-inline-field" data-marked={hashMarked ? 'true' : 'false'}>
            <div>
              <label class="folio-inline-title" for="folio-hash-replacement">
                {t.schema.hashReplacementLabel}
                {hashMarked && (
                  <span class="folio-schema-mark" aria-hidden="true">
                    *
                  </span>
                )}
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

        <div
          class="folio-item folio-sanitization-toggle"
          data-marked={hierarchyMarked ? 'true' : 'false'}
        >
          <div class="folio-row-text">
            <div class="folio-row-title">
              <span>
                {t.schema.preserveTaxonomyHierarchy}
                {hierarchyMarked && (
                  <span class="folio-schema-mark" aria-hidden="true">
                    *
                  </span>
                )}
              </span>
            </div>
            <div class="folio-row-desc">{t.schema.preserveTaxonomyHierarchyDesc}</div>
          </div>
          <FlatSwitch
            id="folio-preserve-taxonomy-hierarchy"
            label={t.schema.preserveTaxonomyHierarchy}
            checked={draftConfig.titleSanitization.preserveTaxonomyHierarchy}
            disabled={disabled}
            onChange={(checked) =>
              onTitleSanitizationChange({
                ...draftConfig.titleSanitization,
                preserveTaxonomyHierarchy: checked,
              })
            }
          />
        </div>
      </section>

      <section class="folio-group" aria-label={t.schema.publicTagsTitle}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.publicTagsTitle}</span>
        </div>
        <SchemaTagMappingList
          slots={PUBLIC_TAG_SLOTS}
          draftConfig={draftConfig}
          persistedConfig={persistedConfig}
          schemaCatalog={schemaCatalog}
          graphUninitialized={graphUninitialized}
          disabled={disabled}
          onTagEnabledChange={onTagEnabledChange}
          onTagBindingChange={onTagBindingChange}
        />
      </section>

      <section class="folio-group" aria-label={t.schema.sections.common}>
        <div class="folio-group-head">
          <span class="folio-group-title">{t.schema.sections.common}</span>
        </div>
        <SchemaPropMappingList
          slots={SHARED_PROP_SLOTS}
          draftConfig={draftConfig}
          persistedConfig={persistedConfig}
          schemaCatalog={schemaCatalog}
          graphUninitialized={graphUninitialized}
          disabled={disabled}
          onPropEnabledChange={onPropEnabledChange}
          onPropBindingChange={onPropBindingChange}
          onMultiClassDefaultChange={onMultiClassDefaultChange}
          onPropOptionsChange={onPropOptionsChange}
        />
      </section>
    </div>
  );
}
