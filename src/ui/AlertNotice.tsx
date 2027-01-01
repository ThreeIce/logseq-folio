import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { useI18n } from './i18n';

export type AlertTone = 'error' | 'warn' | 'ok' | 'muted';

export interface AlertNoticeProps {
  readonly tone: AlertTone;
  readonly title: string;
  readonly subtitle?: string;
  readonly meta?: string;
  readonly action?: ComponentChildren;
  readonly collapsible?: boolean;
  readonly defaultOpen?: boolean;
  readonly open?: boolean;
  readonly onToggle?: (nextOpen: boolean) => void;
  readonly compact?: boolean;
  readonly role?: 'alert' | 'status';
  readonly bodyMaxHeight?: number;
  readonly className?: string;
  readonly children?: ComponentChildren;
}

export function AlertNotice(props: AlertNoticeProps) {
  const {
    tone,
    title,
    subtitle,
    meta,
    action,
    collapsible = false,
    defaultOpen = true,
    open,
    onToggle,
    compact = false,
    role,
    bodyMaxHeight = 240,
    className,
    children,
  } = props;
  const { t } = useI18n();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);

  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;
  const hasBody = children !== undefined && children !== null && children !== false;
  const showToggle = collapsible && hasBody;
  const showBody = hasBody && (!collapsible || isOpen);

  const handleToggle = () => {
    const nextOpen = !isOpen;
    if (!isControlled) {
      setInternalOpen(nextOpen);
    }
    onToggle?.(nextOpen);
  };

  return (
    <div
      class={className ? `folio-alert ${className}` : 'folio-alert'}
      data-tone={tone}
      role={role}
    >
      <div class={compact ? 'folio-alert-head folio-alert-head--compact' : 'folio-alert-head'}>
        <div class="folio-alert-left">
          <span class="folio-alert-dot-wrap" aria-hidden="true">
            <span class={`folio-alert-dot folio-alert-dot--${tone}`} />
          </span>
          <div class="folio-alert-text">
            <div class={`folio-alert-title folio-alert-title--${tone}`}>{title}</div>
            {subtitle && <div class="folio-alert-sub">{subtitle}</div>}
          </div>
        </div>
        {(meta || action || showToggle) && (
          <div class="folio-alert-right">
            {meta && <span class="folio-alert-meta">{meta}</span>}
            {action}
            {showToggle && (
              <button
                type="button"
                class="folio-alert-toggle"
                aria-expanded={isOpen}
                onClick={handleToggle}
              >
                {isOpen ? t.alerts.collapse : t.alerts.expand}
              </button>
            )}
          </div>
        )}
      </div>
      {showBody && (
        <div class="folio-alert-body" style={{ maxHeight: `${bodyMaxHeight}px` }}>
          {children}
        </div>
      )}
    </div>
  );
}
