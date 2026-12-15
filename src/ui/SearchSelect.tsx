import type { RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BindingTarget } from '../config/graph-config';

export interface SearchSelectDefaultOption {
  readonly label: string;
  readonly ident: string;
  readonly existsInGraph: boolean;
  readonly metaText?: string;
}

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
  readonly options: readonly SearchSelectOption[];
  readonly value: BindingTarget;
  readonly disabled?: boolean;
  readonly onChange: (next: BindingTarget) => void;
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

function useDropdownDismiss(
  rootRef: RefObject<HTMLDivElement | null>,
  isOpen: boolean,
  disabled: boolean,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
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
  const { id, ariaLabel, defaultOption, options, value, disabled = false, onChange } = props;
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const closeOnly = () => {
    setIsOpen(false);
  };

  useDropdownDismiss(rootRef, isOpen, disabled, () => {
    setIsOpen(false);
    setQuery('');
  });

  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus();
    }
  }, [isOpen]);

  const selectedSummary = useMemo(() => {
    if (value.mode === 'default') {
      return {
        label: '默认',
        isCustom: false,
        warningText: null as string | null,
      };
    }

    const matched = options.find((opt) => opt.ident === value.ident);
    if (!matched) {
      return {
        label: `→ ${value.ident}`,
        isCustom: true,
        warningText: '图谱中未找到',
      };
    }

    return {
      label: `→ ${matched.title}`,
      isCustom: true,
      warningText: matched.compatible ? null : (matched.incompatibilityReason ?? '不兼容'),
    };
  }, [value, options]);

  const trimmedQuery = query.trim().toLowerCase();

  const showDefaultOption = useMemo(() => {
    if (trimmedQuery.length === 0) {
      return true;
    }
    const text = `默认 ${defaultOption.label} ${defaultOption.ident}`.toLowerCase();
    return text.includes(trimmedQuery);
  }, [trimmedQuery, defaultOption]);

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
    onChange(
      defaultOption.existsInGraph
        ? { mode: 'default', resolvedIdent: defaultOption.ident }
        : { mode: 'default' },
    );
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
          setIsOpen((prev) => !prev);
        }}
      >
        <span>{selectedSummary.label}</span>
        <span class="folio-map-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {isOpen && (
        <div class="folio-ss-dropdown" role="listbox" aria-label={`${ariaLabel} 选项`}>
          <input
            ref={searchInputRef}
            type="text"
            class="folio-input"
            aria-label={`搜索 ${ariaLabel}`}
            placeholder="搜索显示名或 ident..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div class="folio-ss-options">
            {showDefaultOption && (
              <button
                type="button"
                role="option"
                aria-selected={value.mode === 'default'}
                class={`folio-ss-opt ${value.mode === 'default' ? 'folio-ss-opt--selected' : ''}`}
                onClick={handleSelectDefault}
              >
                <span class="folio-ss-opt-left">
                  <span class="folio-ss-check" aria-hidden="true">
                    {value.mode === 'default' ? '✓' : ''}
                  </span>
                  <span>默认 · {defaultOption.label}</span>
                </span>
                <span class="folio-ss-opt-right">
                  <span class="folio-mono">{defaultOption.ident}</span>
                  {defaultOption.metaText && (
                    <span class="folio-ss-reason">{defaultOption.metaText}</span>
                  )}
                </span>
              </button>
            )}

            {visibleOptions.map((option) => {
              const isSelected = value.mode === 'existing' && value.ident === option.ident;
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
                    <span>{option.title}</span>
                  </span>
                  <span class="folio-ss-opt-right">
                    <span class="folio-mono">{option.ident}</span>
                    {option.metaText && <span class="folio-ss-reason">{option.metaText}</span>}
                    {!option.compatible && option.incompatibilityReason && (
                      <span class="folio-ss-reason">{option.incompatibilityReason}</span>
                    )}
                  </span>
                </button>
              );
            })}

            {!showDefaultOption && visibleOptions.length === 0 && (
              <div class="folio-ss-empty">未找到匹配项</div>
            )}
          </div>

          {filteredOptions.length > MAX_RENDERED_OPTIONS && (
            <div class="folio-ss-empty">
              已匹配 {filteredOptions.length} 项，仅显示前 {MAX_RENDERED_OPTIONS} 项，请继续输入关键词缩小范围。
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TagPicker(props: TagPickerProps) {
  const { id, ariaLabel, options, value, disabled = false, onChange } = props;
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const closeDropdown = () => {
    setIsOpen(false);
  };

  useDropdownDismiss(rootRef, isOpen, disabled, closeDropdown);

  const selectedOption = value ? (options.find((opt) => opt.ident === value) ?? null) : null;
  const hasSelection = selectedOption !== null;
  const warningText =
    value && !selectedOption
      ? '默认 Tag 不在当前属性限定列表中'
      : !value
        ? '请选择新建节点默认 Tag'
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
      : '选择默认 Tag';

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
          setIsOpen((prev) => !prev);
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
          role="listbox"
          aria-label={`${ariaLabel} 选项`}
        >
          <div class="folio-ss-section-label">新建节点默认 Tag</div>
          <div class="folio-ss-options">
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
                    <span>#{option.title}</span>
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
