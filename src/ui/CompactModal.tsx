import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

export interface CompactModalProps {
  readonly ariaLabel: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly footer: ComponentChildren;
  readonly children?: ComponentChildren;
}

export function CompactModal(props: CompactModalProps) {
  const { ariaLabel, title, onClose, footer, children } = props;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, []);

  return (
    <div
      class="folio-confirm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onCloseRef.current();
        }
      }}
    >
      <div class="folio-confirm-dialog folio-modal--compact">
        <div class="folio-confirm-title">{title}</div>
        {children}
        <div class="folio-modal-foot">{footer}</div>
      </div>
    </div>
  );
}
