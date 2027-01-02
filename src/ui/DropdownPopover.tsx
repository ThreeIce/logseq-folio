import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useI18n } from './i18n';

export const MAX_RENDERED_POPOVER_OPTIONS = 120;

export interface PopoverRow {
  readonly id: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly dataAttributes?: Readonly<Record<string, string>>;
  readonly onSelect: () => void;
  readonly renderContent: () => ComponentChildren;
}

export interface PopoverRowBuildResult {
  readonly rows: readonly PopoverRow[];
  readonly emptyText?: string;
  readonly footerNotice?: string;
}

export interface DropdownPopoverProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly triggerClassName: string;
  readonly triggerOpenClassName?: string;
  readonly triggerTitle?: string;
  readonly wrapClassName?: string;
  readonly dropdownClassName?: string;
  readonly align?: 'end' | 'match-trigger';
  readonly desiredWidth?: number;
  readonly chromeHeight?: number;
  readonly multiSelect?: boolean;
  readonly closeOnSelect?: boolean;
  readonly disabled?: boolean;
  readonly sectionLabel?: string;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly buildRows: (query: string) => PopoverRowBuildResult;
  readonly renderTrigger: (isOpen: boolean) => ComponentChildren;
}

interface DropdownPlacement {
  readonly style: Record<string, string>;
  readonly optionsMaxHeight: number;
}

function computeDropdownPlacement(
  rootEl: HTMLDivElement | null,
  desiredWidth: number,
  chromeHeight: number,
  align: 'end' | 'match-trigger',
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

  let left: number;
  let width: number;
  if (align === 'match-trigger') {
    left = Math.max(minLeft, triggerRect.left);
    width = Math.max(180, Math.min(triggerRect.width, maxRight - left));
  } else {
    const rightEdge = Math.min(triggerRect.right, maxRight);
    const availableWidth = Math.max(180, rightEdge - minLeft);
    width = Math.min(desiredWidth, availableWidth);
    left = Math.max(minLeft, rightEdge - width);
  }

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

function findNextEnabledIndex(
  rows: readonly PopoverRow[],
  currentIndex: number,
  step: 1 | -1,
): number {
  const count = rows.length;
  if (count === 0) {
    return -1;
  }
  const start = currentIndex < 0 ? (step === 1 ? 0 : count - 1) : (currentIndex + step + count) % count;
  for (let offset = 0; offset < count; offset += 1) {
    const candidate = (start + offset * step + count) % count;
    if (!rows[candidate]?.disabled) {
      return candidate;
    }
  }
  return -1;
}

export function DropdownPopover(props: DropdownPopoverProps) {
  const {
    id,
    ariaLabel,
    triggerClassName,
    triggerOpenClassName,
    triggerTitle,
    wrapClassName,
    dropdownClassName,
    align = 'end',
    desiredWidth = 430,
    chromeHeight = 56,
    multiSelect = false,
    closeOnSelect = true,
    disabled = false,
    sectionLabel,
    searchable = false,
    searchPlaceholder,
    buildRows,
    renderTrigger,
  } = props;
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [placement, setPlacement] = useState<DropdownPlacement | null>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionsListRef = useRef<HTMLDivElement | null>(null);

  const closeDropdown = (restoreFocus = false) => {
    setIsOpen(false);
    setQuery('');
    setActiveIndex(-1);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const reposition = () => {
    setPlacement(computeDropdownPlacement(rootRef.current, desiredWidth, chromeHeight, align));
  };

  useDropdownDismiss(rootRef, isOpen, disabled, () => closeDropdown(false), reposition);

  useEffect(() => {
    if (isOpen && searchable) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, searchable]);

  const built = useMemo(
    () => (isOpen ? buildRows(query) : null),
    [isOpen, buildRows, query],
  );
  const rows = built?.rows ?? [];

  useEffect(() => {
    setActiveIndex(-1);
  }, [query, isOpen]);

  useEffect(() => {
    if (!isOpen || activeIndex < 0) {
      return;
    }
    const optionEls = optionsListRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    optionEls?.[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, isOpen]);

  const selectRow = (row: PopoverRow, restoreFocusOnClose: boolean) => {
    if (disabled || row.disabled) {
      return;
    }
    row.onSelect();
    if (closeOnSelect) {
      closeDropdown(restoreFocusOnClose);
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (!isOpen) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDropdown(true);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => findNextEnabledIndex(rows, prev, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => findNextEnabledIndex(rows, prev, -1));
    } else if (event.key === 'Enter' && activeIndex >= 0 && activeIndex < rows.length) {
      const target = rows[activeIndex];
      if (target && !target.disabled) {
        event.preventDefault();
        selectRow(target, true);
      }
    }
  };

  const wrapClasses = ['folio-ss-wrap', wrapClassName].filter(Boolean).join(' ');
  const triggerClasses = [triggerClassName, isOpen ? triggerOpenClassName : '']
    .filter(Boolean)
    .join(' ');
  const dropdownClasses = ['folio-ss-dropdown', dropdownClassName].filter(Boolean).join(' ');

  return (
    <div class={wrapClasses} ref={rootRef} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        class={triggerClasses}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        title={triggerTitle}
        disabled={disabled}
        onClick={() => {
          if (disabled) {
            return;
          }
          setIsOpen((prev) => {
            if (!prev) {
              setPlacement(
                computeDropdownPlacement(rootRef.current, desiredWidth, chromeHeight, align),
              );
              return true;
            }
            setQuery('');
            setActiveIndex(-1);
            return false;
          });
        }}
      >
        {renderTrigger(isOpen)}
      </button>

      {isOpen && built && (
        <div
          class={dropdownClasses}
          style={placement?.style}
          role="listbox"
          aria-multiselectable={multiSelect ? 'true' : undefined}
          aria-label={t.searchSelect.optionsAriaLabel(ariaLabel)}
        >
          {sectionLabel && <div class="folio-ss-section-label">{sectionLabel}</div>}
          {searchable && (
            <input
              ref={searchInputRef}
              type="text"
              class="folio-input folio-ss-search"
              aria-label={t.searchSelect.searchAriaLabel(ariaLabel)}
              placeholder={searchPlaceholder ?? t.searchSelect.searchPlaceholder}
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
          )}

          <div
            ref={optionsListRef}
            class="folio-ss-options"
            style={placement ? { maxHeight: `${placement.optionsMaxHeight}px` } : undefined}
          >
            {rows.map((row, index) => {
              const isActive = index === activeIndex && !row.disabled;
              const rowClasses = [
                'folio-ss-opt',
                row.selected ? 'folio-ss-opt--selected' : '',
                row.disabled ? 'folio-ss-opt--disabled' : '',
                isActive ? 'folio-ss-opt--active' : '',
                row.className ?? '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  key={row.id}
                  type="button"
                  role="option"
                  aria-selected={row.selected}
                  aria-disabled={row.disabled ? 'true' : undefined}
                  aria-label={row.ariaLabel}
                  title={row.title}
                  disabled={row.disabled}
                  class={rowClasses}
                  {...row.dataAttributes}
                  onMouseEnter={() => {
                    if (!row.disabled) {
                      setActiveIndex(index);
                    }
                  }}
                  onClick={() => selectRow(row, false)}
                >
                  {row.renderContent()}
                </button>
              );
            })}

            {rows.length === 0 && (
              <div class="folio-ss-empty">
                {built.emptyText ?? t.searchSelect.noMatchingItems}
              </div>
            )}
          </div>

          {built.footerNotice && <div class="folio-ss-empty">{built.footerNotice}</div>}
        </div>
      )}
    </div>
  );
}
