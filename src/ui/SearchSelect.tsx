import { useCallback, useMemo } from 'preact/hooks';
import type { DefaultPropKey } from '../domain/types';
import {
  DropdownPopover,
  MAX_RENDERED_POPOVER_OPTIONS,
  type PopoverRow,
  type PopoverRowBuildResult,
} from './DropdownPopover';
import { useI18n } from './i18n';

export interface SearchSelectDefaultOption {
  readonly label: string;
  readonly ident: string;
  readonly existsInGraph: boolean;
  readonly metaText?: string;
  readonly defaultKey?: DefaultPropKey;
}

export interface SearchSelectSharedDefaultOption {
  readonly defaultKey: DefaultPropKey;
  readonly label: string;
  readonly ident: string;
  readonly metaText?: string;
}

export interface SearchSelectFollowSharedOption {
  readonly available: boolean;
  readonly sharedLabel: string;
  readonly sharedIdent: string;
  readonly unavailableWarning: string;
}

export type SearchSelectValue =
  | {
      readonly mode: 'default';
      readonly defaultKey?: DefaultPropKey;
      readonly resolvedIdent?: string;
    }
  | { readonly mode: 'existing'; readonly ident: string };

export type SearchSelectFollowSharedValue = SearchSelectValue | { readonly mode: 'shared' };

export interface SearchSelectOption {
  readonly ident: string;
  readonly title: string;
  readonly metaText?: string;
  readonly compatible: boolean;
  readonly incompatibilityReason?: string;
  readonly searchText: string;
}

interface SearchSelectBaseProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly defaultOption: SearchSelectDefaultOption;
  readonly sharedDefaultOptions?: readonly SearchSelectSharedDefaultOption[];
  readonly defaultTriggerLabel?: string;
  readonly defaultIsCustom?: boolean;
  readonly existingLabelPrefix?: string;
  readonly options: readonly SearchSelectOption[];
  readonly disabled?: boolean;
}

export type SearchSelectProps =
  | (SearchSelectBaseProps & {
      readonly followSharedOption?: undefined;
      readonly value: SearchSelectValue;
      readonly onChange: (next: SearchSelectValue) => void;
    })
  | (SearchSelectBaseProps & {
      readonly followSharedOption: SearchSelectFollowSharedOption;
      readonly value: SearchSelectFollowSharedValue;
      readonly onChange: (next: SearchSelectFollowSharedValue) => void;
    });

export interface TagPickerOption {
  readonly ident: string;
  readonly title: string;
}

export interface TagPickerProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly options: readonly TagPickerOption[];
  readonly value: string | null;
  readonly disabled?: boolean;
  readonly onChange: (tagIdent: string) => void;
}

export function SearchSelect(props: SearchSelectProps) {
  const {
    id,
    ariaLabel,
    followSharedOption,
    defaultOption,
    sharedDefaultOptions = [],
    defaultTriggerLabel,
    defaultIsCustom,
    existingLabelPrefix = '',
    options,
    value,
    disabled = false,
    onChange,
  } = props;
  const { t } = useI18n();

  const dedupedSharedDefaults = useMemo(() => {
    if (sharedDefaultOptions.length === 0) {
      return [];
    }
    const existingIdents = new Set(options.map((opt) => opt.ident));
    return sharedDefaultOptions.filter((opt) => !existingIdents.has(opt.ident));
  }, [sharedDefaultOptions, options]);

  const isDefaultCoveredByShared = useMemo(
    () =>
      dedupedSharedDefaults.some(
        (opt) =>
          opt.ident === defaultOption.ident ||
          (defaultOption.defaultKey !== undefined && opt.defaultKey === defaultOption.defaultKey),
      ),
    [dedupedSharedDefaults, defaultOption],
  );

  const selectedSummary = useMemo(() => {
    if (value.mode === 'shared') {
      if (followSharedOption?.available === false) {
        return {
          label: t.schema.followShared,
          isCustom: false,
          warningText: followSharedOption.unavailableWarning,
        };
      }
      return {
        label: t.schema.followShared,
        isCustom: false,
        warningText: null as string | null,
      };
    }

    if (value.mode === 'default') {
      const isDifferentDefaultKey =
        value.defaultKey !== undefined &&
        defaultOption.defaultKey !== undefined &&
        value.defaultKey !== defaultOption.defaultKey;
      return {
        label: defaultTriggerLabel ?? t.searchSelect.defaultLabel,
        isCustom: Boolean(defaultIsCustom) || isDifferentDefaultKey,
        warningText: null as string | null,
      };
    }

    const matched = options.find((opt) => opt.ident === value.ident);
    if (!matched) {
      return {
        label: `→ ${value.ident}`,
        isCustom: true,
        warningText: t.searchSelect.notFoundInGraph,
      };
    }

    return {
      label: `→ ${existingLabelPrefix}${matched.title}`,
      isCustom: true,
      warningText: matched.compatible
        ? null
        : (matched.incompatibilityReason ?? t.searchSelect.incompatibleFallback),
    };
  }, [
    value,
    followSharedOption,
    defaultOption.defaultKey,
    defaultTriggerLabel,
    defaultIsCustom,
    existingLabelPrefix,
    options,
    t.schema.followShared,
    t.searchSelect,
  ]);

  const buildRows = useCallback(
    (query: string): PopoverRowBuildResult => {
      const trimmedQuery = query.trim().toLowerCase();
      const rows: PopoverRow[] = [];

      if (followSharedOption?.available === true) {
        const showFollowSharedOption =
          trimmedQuery.length === 0 ||
          `${t.schema.followShared} 跟随共享 follow shared ${followSharedOption.sharedLabel} ${followSharedOption.sharedIdent}`
            .toLowerCase()
            .includes(trimmedQuery);
        if (showFollowSharedOption) {
          const isFollowSharedSelected = value.mode === 'shared';
          const followSharedTitle = t.searchSelect.followSharedOptionTitle(
            followSharedOption.sharedLabel,
          );
          rows.push({
            id: 'shared',
            selected: isFollowSharedSelected,
            onSelect: () => (onChange as (next: SearchSelectFollowSharedValue) => void)({ mode: 'shared' }),
            renderContent: () => (
              <>
                <span class="folio-ss-opt-left">
                  <span class="folio-ss-check" aria-hidden="true">
                    {isFollowSharedSelected ? '✓' : ''}
                  </span>
                  <span class="folio-ss-opt-title" title={followSharedTitle}>
                    {followSharedTitle}
                  </span>
                </span>
                <span class="folio-ss-opt-right">
                  <span class="folio-mono">{followSharedOption.sharedIdent}</span>
                </span>
              </>
            ),
          });
        }
      }

      const showDefaultOption =
        !isDefaultCoveredByShared &&
        (trimmedQuery.length === 0 ||
          `${t.searchSelect.defaultLabel} default 默认 ${defaultOption.label} ${defaultOption.ident}`
            .toLowerCase()
            .includes(trimmedQuery));

      if (showDefaultOption) {
        const isDefaultSelected =
          value.mode === 'default' &&
          (value.defaultKey === undefined ||
            defaultOption.defaultKey === undefined ||
            value.defaultKey === defaultOption.defaultKey);
        const defaultTitle = t.searchSelect.defaultOptionTitle(defaultOption.label);
        rows.push({
          id: `default:${defaultOption.ident}`,
          selected: isDefaultSelected,
          onSelect: () =>
            onChange({
              mode: 'default',
              ...(defaultOption.defaultKey !== undefined
                ? { defaultKey: defaultOption.defaultKey }
                : {}),
              ...(defaultOption.existsInGraph ? { resolvedIdent: defaultOption.ident } : {}),
            }),
          renderContent: () => (
            <>
              <span class="folio-ss-opt-left">
                <span class="folio-ss-check" aria-hidden="true">
                  {isDefaultSelected ? '✓' : ''}
                </span>
                <span class="folio-ss-opt-title" title={defaultTitle}>
                  {defaultTitle}
                </span>
              </span>
              <span class="folio-ss-opt-right">
                <span class="folio-mono">{defaultOption.ident}</span>
                {defaultOption.metaText && (
                  <span class="folio-ss-reason">{defaultOption.metaText}</span>
                )}
              </span>
            </>
          ),
        });
      }

      const filteredSharedDefaults =
        trimmedQuery.length === 0
          ? dedupedSharedDefaults
          : dedupedSharedDefaults.filter((opt) =>
              `${t.searchSelect.defaultLabel} default 默认 ${opt.label} ${opt.defaultKey} ${opt.ident}`
                .toLowerCase()
                .includes(trimmedQuery),
            );

      for (const option of filteredSharedDefaults) {
        const isSelected = value.mode === 'default' && value.defaultKey === option.defaultKey;
        rows.push({
          id: `shared-default:${option.defaultKey}`,
          selected: isSelected,
          onSelect: () => onChange({ mode: 'default', defaultKey: option.defaultKey }),
          renderContent: () => (
            <>
              <span class="folio-ss-opt-left">
                <span class="folio-ss-check" aria-hidden="true">
                  {isSelected ? '✓' : ''}
                </span>
                <span class="folio-ss-opt-title" title={option.label}>
                  {option.label}
                </span>
              </span>
              <span class="folio-ss-opt-right">
                <span class="folio-mono">{option.ident}</span>
                {option.metaText && <span class="folio-ss-reason">{option.metaText}</span>}
              </span>
            </>
          ),
        });
      }

      const filteredOptions =
        trimmedQuery.length === 0
          ? options
          : options.filter((opt) => opt.searchText.includes(trimmedQuery));
      const visibleOptions =
        filteredOptions.length > MAX_RENDERED_POPOVER_OPTIONS
          ? filteredOptions.slice(0, MAX_RENDERED_POPOVER_OPTIONS)
          : filteredOptions;

      const hasMatchingSharedDefault =
        value.mode === 'default' &&
        dedupedSharedDefaults.some((shared) => shared.defaultKey === value.defaultKey);

      for (const option of visibleOptions) {
        const isSelected =
          (value.mode === 'existing' && value.ident === option.ident) ||
          (value.mode === 'default' &&
            !hasMatchingSharedDefault &&
            value.defaultKey !== undefined &&
            defaultOption.defaultKey !== undefined &&
            value.defaultKey !== defaultOption.defaultKey &&
            value.resolvedIdent === option.ident);
        rows.push({
          id: option.ident,
          selected: isSelected,
          disabled: !option.compatible,
          onSelect: () => onChange({ mode: 'existing', ident: option.ident }),
          renderContent: () => (
            <>
              <span class="folio-ss-opt-left">
                <span class="folio-ss-check" aria-hidden="true">
                  {isSelected ? '✓' : ''}
                </span>
                <span class="folio-ss-opt-title" title={option.title}>
                  {option.title}
                </span>
              </span>
              <span class="folio-ss-opt-right">
                <span class="folio-mono">{option.ident}</span>
                {option.metaText && <span class="folio-ss-reason">{option.metaText}</span>}
                {!option.compatible && option.incompatibilityReason && (
                  <span class="folio-ss-reason" title={option.incompatibilityReason}>
                    {option.incompatibilityReason}
                  </span>
                )}
              </span>
            </>
          ),
        });
      }

      return {
        rows,
        footerNotice:
          filteredOptions.length > MAX_RENDERED_POPOVER_OPTIONS
            ? t.searchSelect.truncatedNotice(
                filteredOptions.length,
                MAX_RENDERED_POPOVER_OPTIONS,
              )
            : undefined,
      };
    },
    [
      dedupedSharedDefaults,
      defaultOption,
      followSharedOption,
      isDefaultCoveredByShared,
      onChange,
      options,
      t.schema.followShared,
      t.searchSelect,
      value,
    ],
  );

  const triggerClassName = [
    'folio-map-btn',
    selectedSummary.warningText
      ? 'folio-map-btn--warn'
      : selectedSummary.isCustom
        ? 'folio-map-btn--custom'
        : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <DropdownPopover
      id={id}
      ariaLabel={ariaLabel}
      triggerClassName={triggerClassName}
      triggerOpenClassName="folio-map-btn--open"
      triggerTitle={selectedSummary.warningText ?? undefined}
      align="end"
      desiredWidth={430}
      chromeHeight={56}
      closeOnSelect
      disabled={disabled}
      searchable
      searchPlaceholder={t.searchSelect.searchPlaceholder}
      buildRows={buildRows}
      renderTrigger={() => (
        <>
          <span>{selectedSummary.label}</span>
          <span class="folio-map-caret" aria-hidden="true">
            ▾
          </span>
        </>
      )}
    />
  );
}

export function TagPicker(props: TagPickerProps) {
  const { id, ariaLabel, options, value, disabled = false, onChange } = props;
  const { t } = useI18n();

  const selectedOption = value ? (options.find((opt) => opt.ident === value) ?? null) : null;
  const hasSelection = selectedOption !== null;
  const warningText =
    value && !selectedOption
      ? t.searchSelect.tagPickerNotAllowed
      : !value
        ? t.searchSelect.tagPickerEmpty
        : null;

  const triggerClassName = [
    'folio-map-btn',
    hasSelection ? 'folio-map-btn--custom' : 'folio-map-btn--warn',
  ].join(' ');

  const triggerText = selectedOption
    ? `#${selectedOption.title}`
    : value
      ? value
      : t.searchSelect.tagPickerPlaceholder;

  const buildRows = useCallback((): PopoverRowBuildResult => {
    const rows: PopoverRow[] = options.map((option) => {
      const isSelected = value === option.ident;
      return {
        id: option.ident,
        selected: isSelected,
        onSelect: () => onChange(option.ident),
        renderContent: () => (
          <>
            <span class="folio-ss-opt-left">
              <span class="folio-ss-check" aria-hidden="true">
                {isSelected ? '✓' : ''}
              </span>
              <span class="folio-ss-opt-title" title={`#${option.title}`}>
                #{option.title}
              </span>
            </span>
            <span class="folio-mono">{option.ident}</span>
          </>
        ),
      };
    });
    return { rows };
  }, [onChange, options, value]);

  return (
    <DropdownPopover
      id={id}
      ariaLabel={ariaLabel}
      triggerClassName={triggerClassName}
      triggerOpenClassName="folio-map-btn--open"
      triggerTitle={warningText ?? undefined}
      dropdownClassName="folio-ss-dropdown--narrow"
      align="end"
      desiredWidth={296}
      chromeHeight={38}
      closeOnSelect
      disabled={disabled}
      sectionLabel={t.searchSelect.tagPickerSectionLabel}
      buildRows={buildRows}
      renderTrigger={() => (
        <>
          <span>{triggerText}</span>
          <span class="folio-map-caret" aria-hidden="true">
            ▾
          </span>
        </>
      )}
    />
  );
}
