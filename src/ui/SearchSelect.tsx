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

const MAX_RENDERED_OPTIONS = 120;

export function SearchSelect(props: SearchSelectProps) {
  const { id, ariaLabel, defaultOption, options, value, disabled = false, onChange } = props;
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (disabled && isOpen) {
      setIsOpen(false);
      setQuery('');
    }
  }, [disabled, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      searchInputRef.current?.focus();
    }
  }, [isOpen]);

  const selectedSummary = useMemo(() => {
    if (value.mode === 'default') {
      return {
        title: `默认 · ${defaultOption.label}`,
        ident: defaultOption.ident,
        warningText: null as string | null,
      };
    }

    const matched = options.find((opt) => opt.ident === value.ident);
    if (!matched) {
      return {
        title: value.ident,
        ident: value.ident,
        warningText: '图谱中未找到',
      };
    }

    return {
      title: matched.title,
      ident: matched.ident,
      warningText: matched.compatible ? null : (matched.incompatibilityReason ?? '不兼容'),
    };
  }, [value, defaultOption, options]);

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

  return (
    <div
      class="folio-search-select"
      ref={rootRef}
      onKeyDown={(e) => {
        if (isOpen && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setIsOpen(false);
        }
      }}
    >
      <button
        id={id}
        type="button"
        class="folio-search-trigger"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        disabled={disabled}
        onClick={() => {
          if (disabled) {
            return;
          }
          setIsOpen((prev) => !prev);
        }}
      >
        <span class="folio-search-title">{selectedSummary.title}</span>
        <span class="folio-search-right">
          {selectedSummary.warningText && (
            <span class="folio-search-warn" title={selectedSummary.warningText}>
              ⚠
            </span>
          )}
          <span class="folio-mono">{selectedSummary.ident} ▾</span>
        </span>
      </button>

      {isOpen && (
        <div class="folio-search-dropdown" role="listbox" aria-label={`${ariaLabel} 选项`}>
          <input
            ref={searchInputRef}
            type="text"
            class="folio-input"
            aria-label={`搜索 ${ariaLabel}`}
            placeholder="搜索显示名或 ident..."
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />

          <div class="folio-search-options">
            {showDefaultOption && (
              <button
                type="button"
                role="option"
                aria-selected={value.mode === 'default'}
                class={`folio-search-option ${
                  value.mode === 'default' ? 'folio-search-option--selected' : ''
                }`}
                onClick={handleSelectDefault}
              >
                <span class="folio-search-option-left">
                  <span>默认 · {defaultOption.label}</span>
                  <span class="folio-mono">{defaultOption.ident}</span>
                </span>
                {defaultOption.metaText && (
                  <span class="folio-search-option-right">
                    <span>{defaultOption.metaText}</span>
                  </span>
                )}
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
                  class={`folio-search-option ${
                    isSelected ? 'folio-search-option--selected' : ''
                  } ${!option.compatible ? 'folio-search-option--disabled' : ''}`}
                  onClick={() => handleSelectOption(option)}
                >
                  <span class="folio-search-option-left">
                    <span>{option.title}</span>
                    <span class="folio-mono">{option.ident}</span>
                  </span>
                  <span class="folio-search-option-right">
                    {option.metaText && <span>{option.metaText}</span>}
                    {!option.compatible && option.incompatibilityReason && (
                      <span>{option.incompatibilityReason}</span>
                    )}
                  </span>
                </button>
              );
            })}

            {!showDefaultOption && visibleOptions.length === 0 && (
              <div class="folio-search-empty">未找到匹配项</div>
            )}
          </div>

          {filteredOptions.length > MAX_RENDERED_OPTIONS && (
            <div class="folio-search-empty">
              已匹配 {filteredOptions.length} 项，仅显示前 {MAX_RENDERED_OPTIONS} 项，请继续输入关键词缩小范围。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
