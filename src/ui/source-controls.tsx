import type { CatalogFreshnessState } from '../catalog/types';
import { formatProgress, formatUserError } from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';

export interface CacheFreshnessCopy {
  readonly empty: string;
  readonly fetching: string;
  readonly refreshing: string;
  readonly rebuilding: string;
  readonly readyComplete: string;
  readonly readyPartial: string;
  readonly readyPartialDetail: string;
}

export interface CacheStatusSummary {
  readonly dotClass: string | null;
  readonly label: string;
  readonly detail: string | null;
  readonly docCount: number;
  readonly isEmpty: boolean;
  readonly isActiveScan: boolean;
  readonly isRebuilding: boolean;
  readonly errorMessage: string | null;
}

export interface FlatSwitchProps {
  readonly id?: string;
  readonly label: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
}

export function formatCacheTime(iso: string | null | undefined): string {
  if (!iso) {
    return '—';
  }
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  const d = new Date(timestamp);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function summarizeCatalogFreshness(
  freshness: CatalogFreshnessState,
  entryCount: number,
  locale: SupportedLocale,
  cacheFreshness: CacheFreshnessCopy,
  nowMs?: number,
): CacheStatusSummary {
  switch (freshness.kind) {
    case 'empty':
      return {
        dotClass: null,
        label: cacheFreshness.empty,
        detail: null,
        docCount: entryCount,
        isEmpty: true,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'cold_phase1_library':
    case 'cold_phase2_annotations':
    case 'cold_full_all':
    case 'expanding_feed':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.fetching,
        detail: formatProgress(locale, freshness.detail, nowMs),
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'refreshing_incremental':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.refreshing,
        detail: null,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: null,
      };
    case 'rebuilding':
      return {
        dotClass: 'folio-dot--run',
        label: cacheFreshness.rebuilding,
        detail: formatProgress(locale, freshness.detail, nowMs),
        docCount: freshness.loadedCount,
        isEmpty: false,
        isActiveScan: true,
        isRebuilding: true,
        errorMessage: null,
      };
    case 'ready':
      return {
        dotClass: freshness.lastError ? 'folio-dot--err' : 'folio-dot--ok',
        label:
          freshness.completeness === 'complete'
            ? cacheFreshness.readyComplete
            : cacheFreshness.readyPartial,
        detail:
          freshness.completeness === 'phase1_library_only'
            ? cacheFreshness.readyPartialDetail
            : null,
        docCount: Math.max(entryCount, freshness.loadedCount),
        isEmpty: false,
        isActiveScan: false,
        isRebuilding: false,
        errorMessage: freshness.lastError ? formatUserError(locale, freshness.lastError) : null,
      };
  }
}

export function FlatSwitch(props: FlatSwitchProps) {
  const { id, label, checked, disabled = false, onChange } = props;
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      class="folio-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span class="folio-switch-knob" />
    </button>
  );
}
