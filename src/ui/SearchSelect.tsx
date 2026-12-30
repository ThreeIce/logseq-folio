import type { RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DefaultPropKey } from '../domain/types';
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

export type SearchSelectValue =
  | {
      readonly mode: 'default';
      readonly defaultKey?: DefaultPropKey;
      readonly resolvedIdent?: string;
    }
  | { readonly mode: 'existing'; readonly ident: string };

export interface SearchSelectOption {
  readonly ident: string;
  readonly title: string;
  readonly metaText?: string;
  readonly compatible: boolean;
  readonly incompatibilityReason?: string;
  readonly searchText: string;
}

export interface SearchSelectProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly defaultOption: SearchSelectDefaultOption;
  readonly sharedDefaultOptions?: readonly SearchSelectSharedDefaultOption[];
  readonly defaultTriggerLabel?: string;
  readonly options: readonly SearchSelectOption[];
  readonly value: SearchSelectValue;
  readonly disabled?: boolean;
  readonly onChange: (next: SearchSelectValue) => void;
}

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

const MAX_RENDERED_OPTIONS = 120;

interface DropdownPlacement {
  readonly style: Record<string, string>;
  readonly optionsMaxHeight: number;
}

function computeDropdownPlacement(
  rootEl: HTMLDivElement | null,
  desiredWidth: number,
  chromeHeight: number,
): DropdownPlacement | null {
  if (!rootEl) {
    return null;
  }
  const triggerRect = rootEl.getBoundingClientRect();
  if (triggerRect.width === 0 && triggerRect.height === 0) {
    return null;
  }
  const shellEl = rootEl.closest('.folio-shell');
  const shellRect = shellEl?.getBoundingClientRect();
  const sidebarEl = shellEl?.querySelector('.folio-sidebar');
  const sidebarRight = sidebarEl ? sidebarEl.getBoundingClientRect().right : 0;

  const minLeft = Math.max(8, sidebarRight + 12);
  const maxRight = shellRect ? shellRect.right - 8 : window.innerWidth - 8;
  const rightEdge = Math.min(triggerRect.right, maxRight);
  const availableWidth = Math.max(180, rightEdge - minLeft);
  const width = Math.min(desiredWidth, availableWidth);
  const left = Math.max(minLeft, rightEdge - width);

  const boundTop = shellRect ? shellRect.top + 8 : 8;
  const boundBottom = shellRect ? shellRect.bottom - 8 : window.innerHeight - 8;
  const spaceBelow = boundBottom - triggerRect.bottom - 4;
  const spaceAbove = triggerRect.top - boundTop - 4;
  const openUpward = spaceBelow < 200 && spaceAbove > spaceBelow;

  const availableVertical = openUpward ? spaceAbove : spaceBelow;
  const optionsMaxHeight = Math.min(
    240,
    Math.max(96, Math.floor(availableVertical - chromeHeight)),
  );

  const style: Record<string, string> = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    right: 'auto',
    width: `${Math.round(width)}px`,
    zIndex: '1100',
  };

  if (openUpward) {
    style.top = 'auto';
    style.bottom = `${Math.round(window.innerHeight - triggerRect.top + 4)}px`;
  } else {
    style.top = `${Math.round(triggerRect.bottom + 4)}px`;
    style.bottom = 'auto';
  }

  return { style, optionsMaxHeight };
}

function isTriggerOutsideScrollView(rootEl: HTMLDivElement | null): boolean {
  if (!rootEl) {
    return false;
  }
  const scrollContainer = rootEl.closest('.folio-content');
  if (!scrollContainer) {
    return false;
  }
  const triggerRect = rootEl.getBoundingClientRect();
  if (triggerRect.width === 0 && triggerRect.height === 0) {
    return false;
  }
  const containerRect = scrollContainer.getBoundingClientRect();
  return triggerRect.bottom < containerRect.top || triggerRect.top > containerRect.bottom;
}

function useDropdownDismiss(
  rootRef: RefObject<HTMLDivElement | null>,
  isOpen: boolean,
  disabled: boolean,
  onClose: () => void,
  onReposition: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onRepositionRef = useRef(onReposition);
  onRepositionRef.current = onReposition;

  useEffect(() => {
    if (disabled && isOpen) {
      onCloseRef.current();
    }
  }, [disabled, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        onCloseRef.current();
      }
    };
    const handleViewportChange = () => {
      if (isTriggerOutsideScrollView(rootRef.current)) {
        onCloseRef.current();
        return;
      }
      onRepositionRef.current();
    };
    const scrollContainer = rootRef.current?.closest('.folio-content') ?? null;
    document.addEventListener('mousedown', handlePointerDown);
    scrollContainer?.addEventListener('scroll', handleViewportChange, { passive: true });
    window.addEventListener('resize', handleViewportChange);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      scrollContainer?.removeEventListener('scroll', handleViewportChange);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [isOpen, rootRef]);
}

function handleDropdownKeyDown(
  isOpen: boolean,
  onClose: () => void,
): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent) => {
    if (isOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };
}

export function SearchSelect(props: SearchSelectProps) {
  const {
    id,
    ariaLabel,
    defaultOption,
    sharedDefaultOptions = [],
    defaultTriggerLabel,
    options,
    value,
    disabled = false,
    onChange,
  } = props;
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [placement, setPlacement] = useState<DropdownPlacement | null>(null);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const closeOnly = () => {
    setIsOpen(false);
    setQuery('');
  };

  useDropdownDismiss(
    rootRef,
    isOpen,
    disabled,
    () => {
      setIsOpen(false);
      setQuery('');
    },
    () => {
      setPlacement(computeDropdownPlacement(rootRef.current, 430, 56));
    },
  );

  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen]);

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
    if (value.mode === 'default') {
      const isDifferentDefaultKey =
        value.defaultKey !== undefined &&
        defaultOption.defaultKey !== undefined &&
        value.defaultKey !== defaultOption.defaultKey;
      return {
        label: defaultTriggerLabel ?? t.searchSelect.defaultLabel,
        isCustom: isDifferentDefaultKey,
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
      label: `→ ${matched.title}`,
      isCustom: true,
      warningText: matched.compatible
        ? null
        : (matched.incompatibilityReason ?? t.searchSelect.incompatibleFallback),
    };
  }, [value, defaultOption.defaultKey, defaultTriggerLabel, options, t.searchSelect]);

  const trimmedQuery = query.trim().toLowerCase();

  const showDefaultOption = useMemo(() => {
    if (isDefaultCoveredByShared) {
      return false;
    }
    if (trimmedQuery.length === 0) {
      return true;
    }
    const text =
      `${t.searchSelect.defaultLabel} default 默认 ${defaultOption.label} ${defaultOption.ident}`.toLowerCase();
    return text.includes(trimmedQuery);
  }, [isDefaultCoveredByShared, trimmedQuery, defaultOption, t.searchSelect.defaultLabel]);

  const filteredSharedDefaults = useMemo(() => {
    if (!isOpen || dedupedSharedDefaults.length === 0) {
      return [];
    }
    if (trimmedQuery.length === 0) {
      return dedupedSharedDefaults;
    }
    return dedupedSharedDefaults.filter((opt) => {
      const text =
        `${t.searchSelect.defaultLabel} default 默认 ${opt.label} ${opt.defaultKey} ${opt.ident}`.toLowerCase();
      return text.includes(trimmedQuery);
    });
  }, [isOpen, dedupedSharedDefaults, trimmedQuery, t.searchSelect.defaultLabel]);

  const filteredOptions = useMemo(() => {
    if (!isOpen) {
      return [];
    }
    if (trimmedQuery.length === 0) {
      return options;
    }
    return options.filter((opt) => opt.searchText.includes(trimmedQuery));
  }, [isOpen, options, trimmedQuery]);

  const visibleOptions =
    filteredOptions.length > MAX_RENDERED_OPTIONS
      ? filteredOptions.slice(0, MAX_RENDERED_OPTIONS)
      : filteredOptions;

  const handleSelectDefault = () => {
    if (disabled) {
      return;
    }
    onChange({
      mode: 'default',
      ...(defaultOption.defaultKey !== undefined ? { defaultKey: defaultOption.defaultKey } : {}),
      ...(defaultOption.existsInGraph ? { resolvedIdent: defaultOption.ident } : {}),
    });
    setIsOpen(false);
    setQuery('');
  };

  const handleSelectSharedDefault = (option: SearchSelectSharedDefaultOption) => {
    if (disabled) {
      return;
    }
    onChange({ mode: 'default', defaultKey: option.defaultKey });
    setIsOpen(false);
    setQuery('');
  };

  const handleSelectOption = (option: SearchSelectOption) => {
    if (disabled || !option.compatible) {
      return;
    }
    onChange({ mode: 'existing', ident: option.ident });
    setIsOpen(false);
    setQuery('');
  };

  const triggerClasses = [
    'folio-map-btn',
    selectedSummary.warningText
      ? 'folio-map-btn--warn'
      : selectedSummary.isCustom
        ? 'folio-map-btn--custom'
        : '',
    isOpen ? 'folio-map-btn--open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      class="folio-ss-wrap"
      ref={rootRef}
      onKeyDown={handleDropdownKeyDown(isOpen, closeOnly)}
    >
      <button
        id={id}
        type="button"
        class={triggerClasses}
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        title={selectedSummary.warningText ?? undefined}
        disabled={disabled}
        onClick={() => {
          if (disabled) {
            return;
          }
          setIsOpen((prev) => {
            if (!prev) {
              setPlacement(computeDropdownPlacement(rootRef.current, 430, 56));
            }
            return !prev;
          });
        }}
      >
        <span>{selectedSummary.label}</span>
        <span class="folio-map-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {isOpen && (
        <div
          class="folio-ss-dropdown"
          style={placement?.style}
          role="listbox"
          aria-label={t.searchSelect.optionsAriaLabel(ariaLabel)}
        >
          <input
            ref={searchInputRef}
            type="text"
            class="folio-input"
            aria-label={t.searchSelect.searchAriaLabel(ariaLabel)}
            placeholder={t.searchSelect.searchPlaceholder}
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div
            class="folio-ss-options"
            style={
              placement ? { maxHeight: `${placement.optionsMaxHeight}px` } : undefined
            }
          >
            {showDefaultOption &&
              (() => {
                const isDefaultSelected =
                  value.mode === 'default' &&
                  (value.defaultKey === undefined ||
                    defaultOption.defaultKey === undefined ||
                    value.defaultKey === defaultOption.defaultKey);
                return (
                  <button
                    type="button"
                    role="option"
                    aria-selected={isDefaultSelected}
                    class={`folio-ss-opt ${isDefaultSelected ? 'folio-ss-opt--selected' : ''}`}
                    onClick={handleSelectDefault}
                  >
                    <span class="folio-ss-opt-left">
                      <span class="folio-ss-check" aria-hidden="true">
                        {isDefaultSelected ? '✓' : ''}
                      </span>
                      <span
                        class="folio-ss-opt-title"
                        title={t.searchSelect.defaultOptionTitle(defaultOption.label)}
                      >
                        {t.searchSelect.defaultOptionTitle(defaultOption.label)}
                      </span>
                    </span>
                    <span class="folio-ss-opt-right">
                      <span class="folio-mono">{defaultOption.ident}</span>
                      {defaultOption.metaText && (
                        <span class="folio-ss-reason">{defaultOption.metaText}</span>
                      )}
                    </span>
                  </button>
                );
              })()}

            {filteredSharedDefaults.map((option) => {
              const isSelected = value.mode === 'default' && value.defaultKey === option.defaultKey;
              return (
                <button
                  key={`shared-default:${option.defaultKey}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  class={`folio-ss-opt ${isSelected ? 'folio-ss-opt--selected' : ''}`}
                  onClick={() => handleSelectSharedDefault(option)}
                >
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
                </button>
              );
            })}

            {visibleOptions.map((option) => {
              const hasMatchingSharedDefault =
                value.mode === 'default' &&
                dedupedSharedDefaults.some((shared) => shared.defaultKey === value.defaultKey);
              const isSelected =
                (value.mode === 'existing' && value.ident === option.ident) ||
                (value.mode === 'default' &&
                  !hasMatchingSharedDefault &&
                  value.defaultKey !== undefined &&
                  defaultOption.defaultKey !== undefined &&
                  value.defaultKey !== defaultOption.defaultKey &&
                  value.resolvedIdent === option.ident);
              return (
                <button
                  key={option.ident}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={!option.compatible}
                  disabled={!option.compatible}
                  class={`folio-ss-opt ${isSelected ? 'folio-ss-opt--selected' : ''} ${
                    !option.compatible ? 'folio-ss-opt--disabled' : ''
                  }`}
                  onClick={() => handleSelectOption(option)}
                >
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
                </button>
              );
            })}

            {!showDefaultOption &&
              filteredSharedDefaults.length === 0 &&
              visibleOptions.length === 0 && (
                <div class="folio-ss-empty">{t.searchSelect.noMatchingItems}</div>
              )}
          </div>

          {filteredOptions.length > MAX_RENDERED_OPTIONS && (
            <div class="folio-ss-empty">
              {t.searchSelect.truncatedNotice(filteredOptions.length, MAX_RENDERED_OPTIONS)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TagPicker(props: TagPickerProps) {
  const { id, ariaLabel, options, value, disabled = false, onChange } = props;
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [placement, setPlacement] = useState<DropdownPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const closeDropdown = () => {
    setIsOpen(false);
  };

  useDropdownDismiss(rootRef, isOpen, disabled, closeDropdown, () => {
    setPlacement(computeDropdownPlacement(rootRef.current, 296, 38));
  });

  const selectedOption = value ? (options.find((opt) => opt.ident === value) ?? null) : null;
  const hasSelection = selectedOption !== null;
  const warningText =
    value && !selectedOption
      ? t.searchSelect.tagPickerNotAllowed
      : !value
        ? t.searchSelect.tagPickerEmpty
        : null;

  const triggerClasses = [
    'folio-map-btn',
    hasSelection ? 'folio-map-btn--custom' : 'folio-map-btn--warn',
    isOpen ? 'folio-map-btn--open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const triggerText = selectedOption
    ? `#${selectedOption.title}`
    : value
      ? value
      : t.searchSelect.tagPickerPlaceholder;

  return (
    <div
      class="folio-ss-wrap"
      ref={rootRef}
      onKeyDown={handleDropdownKeyDown(isOpen, closeDropdown)}
    >
      <button
        id={id}
        type="button"
        class={triggerClasses}
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        title={warningText ?? undefined}
        disabled={disabled}
        onClick={() => {
          if (disabled) {
            return;
          }
          setIsOpen((prev) => {
            if (!prev) {
              setPlacement(computeDropdownPlacement(rootRef.current, 296, 38));
            }
            return !prev;
          });
        }}
      >
        <span>{triggerText}</span>
        <span class="folio-map-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {isOpen && (
        <div
          class="folio-ss-dropdown folio-ss-dropdown--narrow"
          style={placement?.style}
          role="listbox"
          aria-label={t.searchSelect.optionsAriaLabel(ariaLabel)}
        >
          <div class="folio-ss-section-label">{t.searchSelect.tagPickerSectionLabel}</div>
          <div
            class="folio-ss-options"
            style={
              placement ? { maxHeight: `${placement.optionsMaxHeight}px` } : undefined
            }
          >
            {options.map((option) => {
              const isSelected = value === option.ident;
              return (
                <button
                  key={option.ident}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  class={`folio-ss-opt ${isSelected ? 'folio-ss-opt--selected' : ''}`}
                  onClick={() => {
                    if (disabled) {
                      return;
                    }
                    onChange(option.ident);
                    setIsOpen(false);
                  }}
                >
                  <span class="folio-ss-opt-left">
                    <span class="folio-ss-check" aria-hidden="true">
                      {isSelected ? '✓' : ''}
                    </span>
                    <span class="folio-ss-opt-title" title={`#${option.title}`}>
                      #{option.title}
                    </span>
                  </span>
                  <span class="folio-mono">{option.ident}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
