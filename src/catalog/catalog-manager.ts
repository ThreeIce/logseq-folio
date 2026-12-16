import { redactError, redactText } from '../dev/redact';
import type { UserFacingError } from '../domain/types';
import { redactDescriptor, type ErrorDescriptor } from '../i18n/descriptors';
import {
  SourceAuthError,
  SourceRateLimitError,
  SourceTransientError,
} from '../sources/readwise/errors';
import type { RawReaderItem, ReaderHttpClient } from '../sources/readwise/http-client';
import {
  type CachedHighlightRecord,
  classifyRawItem,
  normalizeMultilineText,
  normalizeTimestamp,
  readNonEmptyString,
} from '../sources/readwise/parser';
import {
  maxIsoTimestamp,
  mergeHighlightsAndNotes,
  rawDocToCatalogEntry,
  runFeedOnlyScan,
  runFullAllScan,
  runIncrementalDeltaScan,
  runPhase1LibraryScan,
  runPhase2AnnotationScan,
} from './catalog-fetcher';
import { CatalogCacheStorage, computeTokenFingerprint } from './storage';
import {
  type CatalogCompleteness,
  type CatalogDocsCacheV1,
  type CatalogEntry,
  type CatalogFreshnessState,
  type CatalogHighlightsCacheV1,
  type CatalogIngestSyncParams,
  type CatalogSnapshotView,
  type CatalogStoragePort,
  isPureFeedCatalogEntry,
} from './types';

export interface CatalogManagerOptions {
  readonly readerClient: Pick<ReaderHttpClient, 'listPage'>;
  readonly storage: CatalogCacheStorage | CatalogStoragePort;
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

export interface BindGraphParams {
  readonly configPageUuid: string;
  readonly token: string;
  readonly includePureFeed: boolean;
}

export interface EnsureFreshForPickerParams {
  readonly token: string;
  readonly includePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface AlignIncludePureFeedParams {
  readonly token: string;
  readonly nextIncludePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface RebuildFullParams {
  readonly token: string;
  readonly includePureFeed: boolean;
  readonly onAuthError?: (error: SourceAuthError) => void;
}

export interface MergeImportDeltaParams {
  readonly token: string;
  readonly rawDoc: RawReaderItem;
  readonly deltaHighlights: readonly RawReaderItem[];
  readonly deltaNotes: readonly RawReaderItem[];
  readonly nextHighlightsWatermark: string | null;
  readonly includePureFeed: boolean;
}

export interface HighlightsForImportResult {
  readonly highlightsSyncedThrough: string | null;
  readonly byDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
}

type ActiveScanKind = 'cold' | 'resume_phase2' | 'expand_feed' | 'incremental' | 'rebuild';

const DEFAULT_COOLDOWN_MS = 15_000;

function compareEntriesDesc(a: CatalogEntry, b: CatalogEntry): number {
  const timeDiff = b.sortTimestampMs - a.sortTimestampMs;
  if (timeDiff !== 0) {
    return timeDiff;
  }
  if (a.remoteDocId < b.remoteDocId) return -1;
  if (a.remoteDocId > b.remoteDocId) return 1;
  return 0;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function minIsoTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA <= msB ? a : b;
  }
  return a <= b ? a : b;
}

function isContiguousWindow(updatedAfterUsed: string | null, currentWatermark: string | null): boolean {
  if (updatedAfterUsed === null || currentWatermark === null) {
    return false;
  }
  const usedMs = Date.parse(updatedAfterUsed);
  const currentMs = Date.parse(currentWatermark);
  if (!Number.isFinite(usedMs) || !Number.isFinite(currentMs)) {
    return false;
  }
  return usedMs <= currentMs;
}

function getRawUpdatedAt(raw: RawReaderItem): string | null {
  return (
    normalizeTimestamp(raw.updated_at) ??
    normalizeTimestamp(raw.saved_at) ??
    normalizeTimestamp(raw.created_at)
  );
}

function buildTokenSecrets(token: string): readonly string[] {
  const trimmed = token.trim();
  const secrets: string[] = [];
  if (token.length > 0) {
    secrets.push(token);
  }
  if (trimmed.length > 0 && trimmed !== token) {
    secrets.push(trimmed);
  }
  return secrets;
}

function toUserFacingError(error: unknown, token: string, nowIso: string): UserFacingError {
  const secrets = buildTokenSecrets(token);
  if (error instanceof SourceAuthError) {
    return {
      code: error.code,
      descriptor: { kind: 'token_invalid' },
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  if (error instanceof SourceRateLimitError) {
    return {
      code: error.code,
      descriptor: { kind: 'rate_limited' },
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  if (error instanceof SourceTransientError) {
    const descriptor: ErrorDescriptor =
      error.status === 429 ? { kind: 'rate_limited' } : { kind: 'catalog_refresh_failed' };
    return {
      code: error.code,
      descriptor,
      rawDetail: redactText(error.message, secrets),
      recoverable: true,
      occurredAt: nowIso,
    };
  }
  return {
    code: 'CATALOG_ERROR',
    descriptor: { kind: 'catalog_error' },
    rawDetail: redactError(error, secrets),
    recoverable: true,
    occurredAt: nowIso,
  };
}

function resolveStorage(storage: CatalogCacheStorage | CatalogStoragePort): CatalogCacheStorage {
  if (storage instanceof CatalogCacheStorage) {
    return storage;
  }
  return new CatalogCacheStorage(storage);
}

export class CatalogManager {
  private readonly readerClient: Pick<ReaderHttpClient, 'listPage'>;
  private readonly storage: CatalogCacheStorage;
  private readonly now: () => number;
  private readonly cooldownMs: number;

  private boundConfigPageUuid: string | null = null;
  private tokenFingerprint: string | null = null;
  private docsById = new Map<string, CatalogEntry>();
  private cachedSortedEntries: readonly CatalogEntry[] | null = null;
  private completeness: CatalogCompleteness | null = null;
  private includesPureFeed = false;
  private lastUpdatedAfter: string | null = null;
  private lastSyncedAt: string | null = null;
  private lastRefreshCompletedAtMs: number | null = null;

  private highlightsLoaded = false;
  private highlightsCache: CatalogHighlightsCacheV1 | null = null;

  private freshness: CatalogFreshnessState = { kind: 'empty' };
  private activeAbortController: AbortController | null = null;
  private activeScanKind: ActiveScanKind | null = null;
  private activeScanPromise: Promise<void> | null = null;
  private bindEpoch = 0;
  private scanEpoch = 0;

  private readonly listeners = new Set<(view: CatalogSnapshotView) => void>();

  constructor(options: CatalogManagerOptions) {
    this.readerClient = options.readerClient;
    this.storage = resolveStorage(options.storage);
    this.now = options.now ?? (() => Date.now());
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  getView(): CatalogSnapshotView {
    return {
      freshness: this.freshness,
      entries: this.getSortedEntries(),
      includesPureFeed: this.includesPureFeed,
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  subscribe(listener: (view: CatalogSnapshotView) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private getSortedEntries(): readonly CatalogEntry[] {
    if (this.cachedSortedEntries === null) {
      this.cachedSortedEntries = Array.from(this.docsById.values()).sort(compareEntriesDesc);
    }
    return this.cachedSortedEntries;
  }

  private invalidateSortedEntries(): void {
    this.cachedSortedEntries = null;
  }

  private emit(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const view = this.getView();
    for (const listener of this.listeners) {
      listener(view);
    }
  }

  private resetInMemoryCache(includePureFeed: boolean): void {
    this.docsById.clear();
    this.invalidateSortedEntries();
    this.completeness = null;
    this.includesPureFeed = includePureFeed;
    this.lastUpdatedAfter = null;
    this.lastSyncedAt = null;
    this.lastRefreshCompletedAtMs = null;
    this.highlightsLoaded = false;
    this.highlightsCache = null;
    this.freshness = { kind: 'empty' };
  }

  private async persistDocsCache(): Promise<void> {
    if (
      this.boundConfigPageUuid === null ||
      this.tokenFingerprint === null ||
      this.tokenFingerprint.length === 0 ||
      this.completeness === null
    ) {
      return;
    }
    const payload: CatalogDocsCacheV1 = {
      version: 1,
      tokenFingerprint: this.tokenFingerprint,
      includesPureFeed: this.includesPureFeed,
      completeness: this.completeness,
      lastUpdatedAfter: this.lastUpdatedAfter,
      lastSyncedAt: this.lastSyncedAt,
      entries: this.getSortedEntries(),
    };
    await this.storage.writeDocs(this.boundConfigPageUuid, payload);
  }

  private async persistHighlightsCache(): Promise<void> {
    if (this.boundConfigPageUuid === null || this.highlightsCache === null) {
      return;
    }
    await this.storage.writeHighlights(this.boundConfigPageUuid, this.highlightsCache);
  }

  private async ensureHighlightsLoaded(expectedFingerprint: string): Promise<CatalogHighlightsCacheV1 | null> {
    if (this.highlightsLoaded) {
      if (this.highlightsCache && this.highlightsCache.tokenFingerprint === expectedFingerprint) {
        return this.highlightsCache;
      }
      return null;
    }
    if (this.boundConfigPageUuid !== null && expectedFingerprint.length > 0) {
      const persisted = await this.storage.readHighlights(this.boundConfigPageUuid);
      if (persisted !== null && persisted.tokenFingerprint === expectedFingerprint) {
        this.highlightsCache = persisted;
      } else {
        this.highlightsCache = null;
      }
    } else {
      this.highlightsCache = null;
    }
    this.highlightsLoaded = true;
    return this.highlightsCache;
  }

  private buildKnownHighlightParentDocMap(): ReadonlyMap<string, string> | undefined {
    if (!this.highlightsLoaded || !this.highlightsCache) {
      return undefined;
    }
    const map = new Map<string, string>();
    for (const [docId, records] of Object.entries(this.highlightsCache.byDocId)) {
      for (const record of records) {
        map.set(record.id, docId);
      }
    }
    return map;
  }

  private async ensureTokenAligned(token: string, includePureFeed: boolean): Promise<string> {
    const trimmed = token.trim();
    const fp = trimmed.length > 0 ? await computeTokenFingerprint(trimmed) : '';
    if (this.tokenFingerprint === fp) {
      return fp;
    }
    this.tokenFingerprint = fp;
    this.resetInMemoryCache(includePureFeed);
    if (this.boundConfigPageUuid !== null && fp.length > 0) {
      const persisted = await this.storage.readDocs(this.boundConfigPageUuid);
      if (persisted !== null && persisted.tokenFingerprint === fp) {
        this.hydrateFromDocsCache(persisted);
      }
    }
    this.emit();
    return fp;
  }

  private hydrateFromDocsCache(persisted: CatalogDocsCacheV1): void {
    this.docsById.clear();
    for (const entry of persisted.entries) {
      this.docsById.set(entry.remoteDocId, entry);
    }
    this.invalidateSortedEntries();
    this.completeness = persisted.completeness;
    this.includesPureFeed = persisted.includesPureFeed;
    this.lastUpdatedAfter = persisted.lastUpdatedAfter;
    this.lastSyncedAt = persisted.lastSyncedAt;
    this.lastRefreshCompletedAtMs = null;
    this.freshness = {
      kind: 'ready',
      completeness: persisted.completeness,
      loadedCount: this.docsById.size,
      lastSyncedAt: persisted.lastSyncedAt,
      lastError: null,
    };
  }

  async bindGraph(params: BindGraphParams): Promise<void> {
    this.bindEpoch += 1;
    const epoch = this.bindEpoch;
    this.cancelActiveScan();
    this.boundConfigPageUuid = params.configPageUuid;
    this.tokenFingerprint = null;
    this.resetInMemoryCache(params.includePureFeed);

    const trimmed = params.token.trim();
    const fp = trimmed.length > 0 ? await computeTokenFingerprint(trimmed) : '';
    if (epoch !== this.bindEpoch) {
      return;
    }
    this.tokenFingerprint = fp;

    const persisted = await this.storage.readDocs(params.configPageUuid);
    if (epoch !== this.bindEpoch) {
      return;
    }

    if (persisted !== null && fp.length > 0 && persisted.tokenFingerprint === fp) {
      this.hydrateFromDocsCache(persisted);
    }
    this.emit();
  }

  unbindGraph(): void {
    this.bindEpoch += 1;
    this.cancelActiveScan();
    this.boundConfigPageUuid = null;
    this.tokenFingerprint = null;
    this.resetInMemoryCache(false);
    this.emit();
  }

  cancelActiveScan(): void {
    if (this.activeAbortController !== null) {
      const controller = this.activeAbortController;
      this.activeAbortController = null;
      this.activeScanKind = null;
      controller.abort();
    }
  }

  pauseBackgroundRefresh(): void {
    if (
      this.activeAbortController !== null &&
      (this.activeScanKind === 'incremental' || this.activeScanKind === 'resume_phase2')
    ) {
      const controller = this.activeAbortController;
      this.activeAbortController = null;
      this.activeScanKind = null;
      controller.abort();
    }
  }

  private isCurrentScan(epoch: number, scanId: number): boolean {
    return epoch === this.bindEpoch && scanId === this.scanEpoch;
  }

  private runTrackedScan(
    kind: ActiveScanKind,
    executor: (signal: AbortSignal, epoch: number, scanId: number) => Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    const epoch = this.bindEpoch;
    this.scanEpoch += 1;
    const scanId = this.scanEpoch;
    this.activeAbortController = controller;
    this.activeScanKind = kind;

    let promise: Promise<void> | null = null;
    promise = (async () => {
      try {
        await executor(controller.signal, epoch, scanId);
      } finally {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
          this.activeScanKind = null;
        }
        if (this.activeScanPromise === promise) {
          this.activeScanPromise = null;
        }
      }
    })();

    this.activeScanPromise = promise;
    return promise;
  }

  async ensureFreshForPicker(params: EnsureFreshForPickerParams): Promise<void> {
    const fp = await this.ensureTokenAligned(params.token, params.includePureFeed);

    if (this.activeScanPromise !== null) {
      return this.activeScanPromise;
    }

    if (this.completeness === null) {
      return this.runColdStart(params.token, fp, params.includePureFeed, params.onAuthError);
    }

    if (this.completeness === 'phase1_library_only') {
      return this.runResumePhase2(params.token, fp, params.includePureFeed, params.onAuthError);
    }

    if (this.includesPureFeed !== params.includePureFeed) {
      return this.alignIncludePureFeed({
        token: params.token,
        nextIncludePureFeed: params.includePureFeed,
        onAuthError: params.onAuthError,
      });
    }

    if (
      this.lastRefreshCompletedAtMs !== null &&
      this.now() - this.lastRefreshCompletedAtMs < this.cooldownMs
    ) {
      return;
    }

    if (this.lastUpdatedAfter === null) {
      return this.rebuildFull({
        token: params.token,
        includePureFeed: params.includePureFeed,
        onAuthError: params.onAuthError,
      });
    }

    return this.runIncrementalRefresh(params.token, fp, params.onAuthError);
  }

  private runColdStart(
    token: string,
    fp: string,
    includePureFeed: boolean,
    onAuthError?: (error: SourceAuthError) => void,
  ): Promise<void> {
    return this.runTrackedScan('cold', async (signal, epoch, scanId) => {
      const scanStartedAt = new Date(this.now()).toISOString();

      const secrets = buildTokenSecrets(token);
      if (includePureFeed) {
        this.freshness = {
          kind: 'cold_full_all',
          loadedCount: 0,
          detail: { kind: 'catalog_fetching_all' },
        };
        this.emit();

        try {
          const fullResult = await runFullAllScan({
            client: this.readerClient,
            token,
            signal,
            onProgress: (detail) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              this.freshness = {
                kind: 'cold_full_all',
                loadedCount: this.docsById.size,
                detail: redactDescriptor(detail, secrets),
              };
              this.emit();
            },
            onBatch: (batch) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              for (const entry of batch) {
                this.docsById.set(entry.remoteDocId, entry);
              }
              this.invalidateSortedEntries();
              this.freshness = {
                kind: 'cold_full_all',
                loadedCount: this.docsById.size,
                detail:
                  this.freshness.kind === 'cold_full_all'
                    ? this.freshness.detail
                    : { kind: 'catalog_fetching_all' },
              };
              this.emit();
            },
          });

          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
            if (this.isCurrentScan(epoch, scanId)) {
              this.docsById.clear();
              this.invalidateSortedEntries();
              this.completeness = null;
              this.freshness = { kind: 'empty' };
              this.emit();
            }
            return;
          }

          this.docsById.clear();
          for (const entry of fullResult.entries) {
            this.docsById.set(entry.remoteDocId, entry);
          }
          this.invalidateSortedEntries();
          this.completeness = 'complete';
          this.includesPureFeed = true;
          this.lastUpdatedAfter = scanStartedAt;
          this.lastSyncedAt = new Date(this.now()).toISOString();
          this.lastRefreshCompletedAtMs = this.now();
          this.highlightsCache = {
            version: 1,
            tokenFingerprint: fp,
            highlightsSyncedThrough: scanStartedAt,
            byDocId: fullResult.highlightsByDocId,
          };
          this.highlightsLoaded = true;

          await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
          if (!this.isCurrentScan(epoch, scanId)) return;

          this.freshness = {
            kind: 'ready',
            completeness: 'complete',
            loadedCount: this.docsById.size,
            lastSyncedAt: this.lastSyncedAt,
            lastError: null,
          };
          this.emit();
        } catch (error) {
          if (!this.isCurrentScan(epoch, scanId)) return;
          if (error instanceof SourceAuthError) {
            onAuthError?.(error);
          }
          this.docsById.clear();
          this.invalidateSortedEntries();
          this.completeness = null;
          this.freshness = { kind: 'empty' };
          this.emit();
        }
        return;
      }

      this.freshness = {
        kind: 'cold_phase1_library',
        loadedCount: 0,
        currentLocation: 'new',
        detail: { kind: 'catalog_fetching_library' },
      };
      this.emit();

      try {
        await runPhase1LibraryScan({
          client: this.readerClient,
          token,
          signal,
          onLocationStart: (location) => {
            if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
            this.freshness = {
              kind: 'cold_phase1_library',
              loadedCount: this.docsById.size,
              currentLocation: location,
              detail: { kind: 'catalog_fetching_location', location },
            };
            this.emit();
          },
          onProgress: (detail, location) => {
            if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
            this.freshness = {
              kind: 'cold_phase1_library',
              loadedCount: this.docsById.size,
              currentLocation: location,
              detail: redactDescriptor(detail, secrets),
            };
            this.emit();
          },
          onBatch: (batch, location) => {
            if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
            for (const entry of batch) {
              this.docsById.set(entry.remoteDocId, entry);
            }
            this.invalidateSortedEntries();
            this.freshness = {
              kind: 'cold_phase1_library',
              loadedCount: this.docsById.size,
              currentLocation: location,
              detail:
                this.freshness.kind === 'cold_phase1_library'
                  ? this.freshness.detail
                  : { kind: 'catalog_fetching_location', location },
            };
            this.emit();
          },
        });
      } catch (error) {
        if (!this.isCurrentScan(epoch, scanId)) return;
        if (error instanceof SourceAuthError) {
          onAuthError?.(error);
        }
        this.docsById.clear();
        this.invalidateSortedEntries();
        this.completeness = null;
        this.freshness = { kind: 'empty' };
        this.emit();
        return;
      }

      if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
        if (this.isCurrentScan(epoch, scanId)) {
          this.docsById.clear();
          this.invalidateSortedEntries();
          this.completeness = null;
          this.freshness = { kind: 'empty' };
          this.emit();
        }
        return;
      }

      this.completeness = 'phase1_library_only';
      this.includesPureFeed = false;
      this.lastUpdatedAfter = null;
      this.lastSyncedAt = scanStartedAt;
      await this.persistDocsCache();
      if (!this.isCurrentScan(epoch, scanId)) return;

      if (signal.aborted) {
        this.freshness = {
          kind: 'ready',
          completeness: 'phase1_library_only',
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
          lastError: null,
        };
        this.emit();
        return;
      }

      await this.executePhase2Annotations(
        token,
        fp,
        scanStartedAt,
        scanStartedAt,
        signal,
        epoch,
        scanId,
        onAuthError,
      );
    });
  }

  private runResumePhase2(
    token: string,
    fp: string,
    includePureFeed: boolean,
    onAuthError?: (error: SourceAuthError) => void,
  ): Promise<void> {
    return this.runTrackedScan('resume_phase2', async (signal, epoch, scanId) => {
      const scanStartedAt = new Date(this.now()).toISOString();
      const docsWatermark = minIsoTimestamp(this.lastSyncedAt, scanStartedAt) ?? scanStartedAt;

      const phase2Succeeded = await this.executePhase2Annotations(
        token,
        fp,
        docsWatermark,
        scanStartedAt,
        signal,
        epoch,
        scanId,
        onAuthError,
      );

      if (!phase2Succeeded || !this.isCurrentScan(epoch, scanId) || signal.aborted) {
        return;
      }

      if (includePureFeed && !this.includesPureFeed) {
        await this.executeFeedWidening(token, signal, epoch, scanId, onAuthError);
      }
    });
  }

  private async executePhase2Annotations(
    token: string,
    fp: string,
    docsWatermark: string,
    highlightsWatermark: string,
    signal: AbortSignal,
    epoch: number,
    scanId: number,
    onAuthError?: (error: SourceAuthError) => void,
  ): Promise<boolean> {
    const secrets = buildTokenSecrets(token);
    this.freshness = {
      kind: 'cold_phase2_annotations',
      loadedCount: this.docsById.size,
      detail: { kind: 'catalog_hydrating_annotations' },
    };
    this.emit();

    try {
      const phase2 = await runPhase2AnnotationScan({
        client: this.readerClient,
        token,
        knownDocIds: new Set(this.docsById.keys()),
        existingEntries: this.docsById,
        signal,
        onHighlightsReady: async (highlightsByDocId) => {
          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
          this.highlightsCache = {
            version: 1,
            tokenFingerprint: fp,
            highlightsSyncedThrough: highlightsWatermark,
            byDocId: highlightsByDocId,
          };
          this.highlightsLoaded = true;
          await this.persistHighlightsCache();
        },
        onProgress: (detail) => {
          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
          this.freshness = {
            kind: 'cold_phase2_annotations',
            loadedCount: this.docsById.size,
            detail: redactDescriptor(detail, secrets),
          };
          this.emit();
        },
      });

      if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
        if (this.isCurrentScan(epoch, scanId)) {
          this.freshness = {
            kind: 'ready',
            completeness: 'phase1_library_only',
            loadedCount: this.docsById.size,
            lastSyncedAt: this.lastSyncedAt,
            lastError: null,
          };
          this.emit();
        }
        return false;
      }

      for (const docId of phase2.highlightDocIds) {
        const existing = this.docsById.get(docId);
        if (existing && !existing.hasHighlight) {
          this.docsById.set(docId, { ...existing, hasHighlight: true });
        }
      }
      for (const docId of phase2.documentNoteDocIds) {
        const existing = this.docsById.get(docId);
        if (existing && !existing.hasDocumentNote) {
          this.docsById.set(docId, { ...existing, hasDocumentNote: true });
        }
      }
      for (const hydrated of phase2.hydratedEntries) {
        this.docsById.set(hydrated.remoteDocId, hydrated);
      }
      this.invalidateSortedEntries();

      this.completeness = 'complete';
      this.includesPureFeed = false;
      this.lastUpdatedAfter = docsWatermark;
      this.lastSyncedAt = new Date(this.now()).toISOString();
      this.lastRefreshCompletedAtMs = this.now();
      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: highlightsWatermark,
        byDocId: phase2.highlightsByDocId,
      };
      this.highlightsLoaded = true;

      await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
      if (!this.isCurrentScan(epoch, scanId)) return false;

      this.freshness = {
        kind: 'ready',
        completeness: 'complete',
        loadedCount: this.docsById.size,
        lastSyncedAt: this.lastSyncedAt,
        lastError: null,
      };
      this.emit();
      return true;
    } catch (error) {
      if (!this.isCurrentScan(epoch, scanId)) return false;
      const aborted = isAbortError(error, signal);
      if (error instanceof SourceAuthError) {
        onAuthError?.(error);
      }
      this.freshness = {
        kind: 'ready',
        completeness: 'phase1_library_only',
        loadedCount: this.docsById.size,
        lastSyncedAt: this.lastSyncedAt,
        lastError: aborted ? null : toUserFacingError(error, token, new Date(this.now()).toISOString()),
      };
      this.emit();
      return false;
    }
  }

  private runIncrementalRefresh(
    token: string,
    fp: string,
    onAuthError?: (error: SourceAuthError) => void,
  ): Promise<void> {
    return this.runTrackedScan('incremental', async (signal, epoch, scanId) => {
      const scanStartedAt = new Date(this.now()).toISOString();
      const currentWatermark = this.lastUpdatedAfter;
      if (currentWatermark === null) {
        return;
      }

      this.freshness = {
        kind: 'refreshing_incremental',
        loadedCount: this.docsById.size,
      };
      this.emit();

      try {
        const delta = await runIncrementalDeltaScan({
          client: this.readerClient,
          token,
          lastUpdatedAfter: currentWatermark,
          knownDocIds: new Set(this.docsById.keys()),
          knownHighlightParentDocById: this.buildKnownHighlightParentDocMap(),
          signal,
        });

        if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
          if (this.isCurrentScan(epoch, scanId)) {
            this.freshness = {
              kind: 'ready',
              completeness: this.completeness ?? 'complete',
              loadedCount: this.docsById.size,
              lastSyncedAt: this.lastSyncedAt,
              lastError: null,
            };
            this.emit();
          }
          return;
        }

        const hasAnnotationItems = delta.rawItems.some((item) => {
          const kind = classifyRawItem(item);
          return kind === 'highlight' || kind === 'note';
        });

        let highlightsPersisted = false;
        let mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null =
          this.highlightsCache?.byDocId ?? null;

        if (hasAnnotationItems) {
          const loaded = await this.ensureHighlightsLoaded(fp);
          if (!this.isCurrentScan(epoch, scanId)) return;
          if (loaded !== null) {
            mergedHighlightsByDocId = mergeHighlightsAndNotes(loaded.byDocId, delta.rawItems);
            const nextHlWatermark = isContiguousWindow(
              delta.updatedAfterUsed,
              loaded.highlightsSyncedThrough,
            )
              ? maxIsoTimestamp(
                  loaded.highlightsSyncedThrough,
                  maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
                )
              : loaded.highlightsSyncedThrough;
            this.highlightsCache = {
              version: 1,
              tokenFingerprint: fp,
              highlightsSyncedThrough: nextHlWatermark,
              byDocId: mergedHighlightsByDocId,
            };
            highlightsPersisted = true;
          }
        } else if (
          this.highlightsCache !== null &&
          this.highlightsCache.tokenFingerprint === fp &&
          isContiguousWindow(delta.updatedAfterUsed, this.highlightsCache.highlightsSyncedThrough)
        ) {
          const nextHlWatermark = maxIsoTimestamp(
            this.highlightsCache.highlightsSyncedThrough,
            maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
          );
          if (nextHlWatermark !== this.highlightsCache.highlightsSyncedThrough) {
            this.highlightsCache = {
              ...this.highlightsCache,
              highlightsSyncedThrough: nextHlWatermark,
            };
            highlightsPersisted = true;
          }
        }

        this.applyDeltaRawItemsToDocs(delta.rawItems, mergedHighlightsByDocId);

        this.lastUpdatedAfter = maxIsoTimestamp(
          this.lastUpdatedAfter,
          maxIsoTimestamp(scanStartedAt, delta.maxRemoteUpdatedAt),
        );
        this.lastSyncedAt = new Date(this.now()).toISOString();
        this.lastRefreshCompletedAtMs = this.now();

        if (highlightsPersisted) {
          await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
        } else {
          await this.persistDocsCache();
        }
        if (!this.isCurrentScan(epoch, scanId)) return;

        this.freshness = {
          kind: 'ready',
          completeness: this.completeness ?? 'complete',
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
          lastError: null,
        };
        this.emit();
      } catch (error) {
        if (!this.isCurrentScan(epoch, scanId)) return;
        const aborted = isAbortError(error, signal);
        if (error instanceof SourceAuthError) {
          onAuthError?.(error);
        }
        this.freshness = {
          kind: 'ready',
          completeness: this.completeness ?? 'complete',
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
          lastError: aborted ? null : toUserFacingError(error, token, new Date(this.now()).toISOString()),
        };
        this.emit();
      }
    });
  }

  private applyDeltaRawItemsToDocs(
    rawItems: readonly RawReaderItem[],
    mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null,
  ): void {
    const highlightIds = new Set<string>();
    const highlightDocIdsFromDelta = new Set<string>();
    if (mergedHighlightsByDocId !== null) {
      for (const records of Object.values(mergedHighlightsByDocId)) {
        if (records.length > 0) {
          for (const record of records) {
            highlightIds.add(record.id);
          }
        }
      }
    }

    const docsInDelta = new Map<string, RawReaderItem>();
    const notesInDelta: RawReaderItem[] = [];

    for (const raw of rawItems) {
      const kind = classifyRawItem(raw);
      if (kind === 'doc') {
        const id = readNonEmptyString(raw.id);
        if (id !== null) {
          const prev = docsInDelta.get(id);
          if (!prev || (getRawUpdatedAt(raw) ?? '') >= (getRawUpdatedAt(prev) ?? '')) {
            docsInDelta.set(id, raw);
          }
        }
      } else if (kind === 'highlight') {
        const id = readNonEmptyString(raw.id);
        if (id !== null) {
          highlightIds.add(id);
        }
        const parentDocId = readNonEmptyString(raw.parent_id);
        if (parentDocId !== null) {
          highlightDocIdsFromDelta.add(parentDocId);
        }
      } else if (kind === 'note') {
        notesInDelta.push(raw);
      }
    }

    const affectedDocIds = new Set<string>();

    for (const [docId, rawDoc] of docsInDelta.entries()) {
      const existing = this.docsById.get(docId);
      const entry = rawDocToCatalogEntry(rawDoc, existing);
      if (entry === null) {
        continue;
      }
      const hasHighlight =
        entry.hasHighlight ||
        highlightDocIdsFromDelta.has(docId) ||
        (mergedHighlightsByDocId !== null && (mergedHighlightsByDocId[docId]?.length ?? 0) > 0);
      this.docsById.set(docId, {
        ...entry,
        hasHighlight,
      });
      affectedDocIds.add(docId);
    }

    for (const docId of highlightDocIdsFromDelta) {
      const existing = this.docsById.get(docId);
      if (existing && !existing.hasHighlight) {
        this.docsById.set(docId, { ...existing, hasHighlight: true });
        affectedDocIds.add(docId);
      }
    }

    for (const noteRaw of notesInDelta) {
      const parentId = readNonEmptyString(noteRaw.parent_id);
      if (parentId === null || highlightIds.has(parentId)) {
        continue;
      }
      const existing = this.docsById.get(parentId);
      if (!existing) {
        continue;
      }
      const noteText = normalizeMultilineText(noteRaw.content);
      if (noteText.length === 0) {
        continue;
      }
      const docWasInDelta = docsInDelta.has(parentId);
      if (!docWasInDelta) {
        if (!existing.hasDocumentNote) {
          this.docsById.set(parentId, { ...existing, hasDocumentNote: true });
          affectedDocIds.add(parentId);
        }
        continue;
      }
      const noteUpdatedAt = getRawUpdatedAt(noteRaw);
      const noteMs = noteUpdatedAt !== null ? Date.parse(noteUpdatedAt) : Number.NaN;
      const docMs = Date.parse(existing.updatedAt);
      if (Number.isFinite(noteMs) && Number.isFinite(docMs) && noteMs > docMs) {
        this.docsById.set(parentId, { ...existing, hasDocumentNote: true });
        affectedDocIds.add(parentId);
      }
    }

    if (!this.includesPureFeed) {
      for (const docId of affectedDocIds) {
        const entry = this.docsById.get(docId);
        if (entry && isPureFeedCatalogEntry(entry)) {
          this.docsById.delete(docId);
        }
      }
    }

    if (affectedDocIds.size > 0) {
      this.invalidateSortedEntries();
    }
  }

  async alignIncludePureFeed(params: AlignIncludePureFeedParams): Promise<void> {
    await this.ensureTokenAligned(params.token, params.nextIncludePureFeed);

    if (this.completeness === null) {
      this.includesPureFeed = params.nextIncludePureFeed;
      this.emit();
      return;
    }

    if (this.includesPureFeed === params.nextIncludePureFeed) {
      return;
    }

    if (!params.nextIncludePureFeed) {
      if (this.activeScanKind === 'expand_feed') {
        this.cancelActiveScan();
      }
      for (const [docId, entry] of this.docsById.entries()) {
        if (isPureFeedCatalogEntry(entry)) {
          this.docsById.delete(docId);
        }
      }
      this.invalidateSortedEntries();
      this.includesPureFeed = false;
      await this.persistDocsCache();
      if (this.freshness.kind === 'ready') {
        this.freshness = {
          ...this.freshness,
          loadedCount: this.docsById.size,
        };
      }
      this.emit();
      return;
    }

    this.cancelActiveScan();
    await this.runTrackedScan('expand_feed', async (signal, epoch, scanId) => {
      await this.executeFeedWidening(params.token, signal, epoch, scanId, params.onAuthError);
    });
  }

  private async executeFeedWidening(
    token: string,
    signal: AbortSignal,
    epoch: number,
    scanId: number,
    onAuthError?: (error: SourceAuthError) => void,
  ): Promise<void> {
    const secrets = buildTokenSecrets(token);
    this.freshness = {
      kind: 'expanding_feed',
      loadedCount: this.docsById.size,
      detail: { kind: 'catalog_expanding_feed' },
    };
    this.emit();

    try {
      await runFeedOnlyScan({
        client: this.readerClient,
        token,
        existingEntries: this.docsById,
        signal,
        onProgress: (detail) => {
          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
          this.freshness = {
            kind: 'expanding_feed',
            loadedCount: this.docsById.size,
            detail: redactDescriptor(detail, secrets),
          };
          this.emit();
        },
        onBatch: (batch) => {
          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
          for (const entry of batch) {
            this.docsById.set(entry.remoteDocId, entry);
          }
          this.invalidateSortedEntries();
          this.freshness = {
            kind: 'expanding_feed',
            loadedCount: this.docsById.size,
            detail:
              this.freshness.kind === 'expanding_feed'
                ? this.freshness.detail
                : { kind: 'catalog_expanding_feed' },
          };
          this.emit();
        },
      });

      if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
        if (this.isCurrentScan(epoch, scanId)) {
          this.prunePureFeedEntriesInMemory();
          this.freshness = {
            kind: 'ready',
            completeness: this.completeness ?? 'complete',
            loadedCount: this.docsById.size,
            lastSyncedAt: this.lastSyncedAt,
            lastError: null,
          };
          this.emit();
        }
        return;
      }

      this.includesPureFeed = true;
      this.lastSyncedAt = new Date(this.now()).toISOString();
      await this.persistDocsCache();
      if (!this.isCurrentScan(epoch, scanId)) return;

      this.freshness = {
        kind: 'ready',
        completeness: this.completeness ?? 'complete',
        loadedCount: this.docsById.size,
        lastSyncedAt: this.lastSyncedAt,
        lastError: null,
      };
      this.emit();
    } catch (error) {
      if (!this.isCurrentScan(epoch, scanId)) return;
      const aborted = isAbortError(error, signal);
      if (error instanceof SourceAuthError) {
        onAuthError?.(error);
      }
      this.prunePureFeedEntriesInMemory();
      this.freshness = {
        kind: 'ready',
        completeness: this.completeness ?? 'complete',
        loadedCount: this.docsById.size,
        lastSyncedAt: this.lastSyncedAt,
        lastError: aborted ? null : toUserFacingError(error, token, new Date(this.now()).toISOString()),
      };
      this.emit();
    }
  }

  private prunePureFeedEntriesInMemory(): void {
    let removed = false;
    for (const [docId, entry] of this.docsById.entries()) {
      if (isPureFeedCatalogEntry(entry)) {
        this.docsById.delete(docId);
        removed = true;
      }
    }
    if (removed) {
      this.invalidateSortedEntries();
    }
  }

  async rebuildFull(params: RebuildFullParams): Promise<void> {
    this.cancelActiveScan();
    const fp = await computeTokenFingerprint(params.token);

    return this.runTrackedScan('rebuild', async (signal, epoch, scanId) => {
      const scanStartedAt = new Date(this.now()).toISOString();
      const stagingDocs = new Map<string, CatalogEntry>();
      let stagingHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> = {};

      const secrets = buildTokenSecrets(params.token);
      const initialPhase = params.includePureFeed ? 'all' : 'library';
      this.freshness = {
        kind: 'rebuilding',
        phase: initialPhase,
        loadedCount: 0,
        detail: { kind: 'catalog_rebuilding_all' },
      };
      this.emit();

      try {
        if (params.includePureFeed) {
          const fullResult = await runFullAllScan({
            client: this.readerClient,
            token: params.token,
            signal,
            onProgress: (detail) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              this.freshness = {
                kind: 'rebuilding',
                phase: 'all',
                loadedCount: stagingDocs.size,
                detail: redactDescriptor(detail, secrets),
              };
              this.emit();
            },
            onBatch: (batch) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              for (const entry of batch) {
                stagingDocs.set(entry.remoteDocId, entry);
              }
              this.freshness = {
                kind: 'rebuilding',
                phase: 'all',
                loadedCount: stagingDocs.size,
                detail:
                  this.freshness.kind === 'rebuilding'
                    ? this.freshness.detail
                    : { kind: 'catalog_rebuilding_all' },
              };
              this.emit();
            },
          });

          stagingDocs.clear();
          for (const entry of fullResult.entries) {
            stagingDocs.set(entry.remoteDocId, entry);
          }
          stagingHighlightsByDocId = fullResult.highlightsByDocId;
        } else {
          await runPhase1LibraryScan({
            client: this.readerClient,
            token: params.token,
            signal,
            onProgress: (detail) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              this.freshness = {
                kind: 'rebuilding',
                phase: 'library',
                loadedCount: stagingDocs.size,
                detail: redactDescriptor(detail, secrets),
              };
              this.emit();
            },
            onBatch: (batch) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              for (const entry of batch) {
                stagingDocs.set(entry.remoteDocId, entry);
              }
              this.freshness = {
                kind: 'rebuilding',
                phase: 'library',
                loadedCount: stagingDocs.size,
                detail:
                  this.freshness.kind === 'rebuilding'
                    ? this.freshness.detail
                    : { kind: 'catalog_rebuilding_library' },
              };
              this.emit();
            },
          });

          if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
            this.restoreFreshnessAfterRebuildFailure(null, epoch, scanId);
            return;
          }

          this.freshness = {
            kind: 'rebuilding',
            phase: 'annotations',
            loadedCount: stagingDocs.size,
            detail: { kind: 'catalog_rebuilding_annotations' },
          };
          this.emit();

          const phase2 = await runPhase2AnnotationScan({
            client: this.readerClient,
            token: params.token,
            knownDocIds: new Set(stagingDocs.keys()),
            existingEntries: stagingDocs,
            signal,
            onProgress: (detail) => {
              if (!this.isCurrentScan(epoch, scanId) || signal.aborted) return;
              this.freshness = {
                kind: 'rebuilding',
                phase: 'annotations',
                loadedCount: stagingDocs.size,
                detail: redactDescriptor(detail, secrets),
              };
              this.emit();
            },
          });

          for (const docId of phase2.highlightDocIds) {
            const existing = stagingDocs.get(docId);
            if (existing && !existing.hasHighlight) {
              stagingDocs.set(docId, { ...existing, hasHighlight: true });
            }
          }
          for (const docId of phase2.documentNoteDocIds) {
            const existing = stagingDocs.get(docId);
            if (existing && !existing.hasDocumentNote) {
              stagingDocs.set(docId, { ...existing, hasDocumentNote: true });
            }
          }
          for (const hydrated of phase2.hydratedEntries) {
            stagingDocs.set(hydrated.remoteDocId, hydrated);
          }
          stagingHighlightsByDocId = phase2.highlightsByDocId;
        }

        if (!this.isCurrentScan(epoch, scanId) || signal.aborted) {
          this.restoreFreshnessAfterRebuildFailure(null, epoch, scanId);
          return;
        }

        this.tokenFingerprint = fp;
        this.docsById = stagingDocs;
        this.invalidateSortedEntries();
        this.completeness = 'complete';
        this.includesPureFeed = params.includePureFeed;
        this.lastUpdatedAfter = scanStartedAt;
        this.lastSyncedAt = new Date(this.now()).toISOString();
        this.lastRefreshCompletedAtMs = this.now();
        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: scanStartedAt,
          byDocId: stagingHighlightsByDocId,
        };
        this.highlightsLoaded = true;

        await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
        if (!this.isCurrentScan(epoch, scanId)) return;

        this.freshness = {
          kind: 'ready',
          completeness: 'complete',
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
          lastError: null,
        };
        this.emit();
      } catch (error) {
        if (!this.isCurrentScan(epoch, scanId)) return;
        const aborted = isAbortError(error, signal);
        if (error instanceof SourceAuthError) {
          params.onAuthError?.(error);
        }
        const userError = aborted
          ? null
          : toUserFacingError(error, params.token, new Date(this.now()).toISOString());
        this.restoreFreshnessAfterRebuildFailure(userError, epoch, scanId);
      }
    });
  }

  private restoreFreshnessAfterRebuildFailure(
    error: UserFacingError | null,
    epoch: number,
    scanId: number,
  ): void {
    if (!this.isCurrentScan(epoch, scanId)) {
      return;
    }
    if (this.completeness !== null) {
      this.freshness = {
        kind: 'ready',
        completeness: this.completeness,
        loadedCount: this.docsById.size,
        lastSyncedAt: this.lastSyncedAt,
        lastError: error,
      };
    } else {
      this.freshness = { kind: 'empty' };
    }
    this.emit();
  }

  async ingestFromSync(params: CatalogIngestSyncParams): Promise<void> {
    const trimmed = params.token.trim();
    if (trimmed.length === 0) {
      return;
    }
    const fp = await computeTokenFingerprint(trimmed);
    const epoch = this.bindEpoch;

    if (this.tokenFingerprint !== null && this.tokenFingerprint !== fp) {
      this.tokenFingerprint = fp;
      this.resetInMemoryCache(params.includePureFeed);
    } else if (this.tokenFingerprint === null) {
      this.tokenFingerprint = fp;
    }

    if (params.coverage === 'partial_highlights_only') {
      const existingHighlights = await this.ensureHighlightsLoaded(fp);
      if (epoch !== this.bindEpoch) return;
      const mergedByDocId = mergeHighlightsAndNotes(
        existingHighlights?.byDocId ?? {},
        params.rawItems,
      );
      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: maxIsoTimestamp(
          existingHighlights?.highlightsSyncedThrough ?? null,
          params.scanStartedAt,
        ),
        byDocId: mergedByDocId,
      };
      this.highlightsLoaded = true;
      await this.persistHighlightsCache();
      return;
    }

    if (params.coverage === 'full_all') {
      const { docsMap, highlightsByDocId } = this.buildFullSnapshotFromRawItems(
        params.rawItems,
        params.includePureFeed,
      );
      this.docsById = docsMap;
      this.invalidateSortedEntries();
      this.completeness = 'complete';
      this.includesPureFeed = params.includePureFeed;
      this.lastUpdatedAfter = params.scanStartedAt;
      this.lastSyncedAt = new Date(this.now()).toISOString();
      this.lastRefreshCompletedAtMs = this.now();
      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: params.scanStartedAt,
        byDocId: highlightsByDocId,
      };
      this.highlightsLoaded = true;
      await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
      if (epoch !== this.bindEpoch) return;
      if (this.activeScanPromise === null) {
        this.freshness = {
          kind: 'ready',
          completeness: 'complete',
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
          lastError: null,
        };
      }
      this.emit();
      return;
    }

    if (params.coverage === 'full_non_feed_and_annotated') {
      const { docsMap, highlightsByDocId } = this.buildFullSnapshotFromRawItems(
        params.rawItems,
        false,
      );
      this.highlightsCache = {
        version: 1,
        tokenFingerprint: fp,
        highlightsSyncedThrough: params.scanStartedAt,
        byDocId: highlightsByDocId,
      };
      this.highlightsLoaded = true;

      if (!params.includePureFeed) {
        this.docsById = docsMap;
        this.invalidateSortedEntries();
        this.completeness = 'complete';
        this.includesPureFeed = false;
        this.lastUpdatedAfter = params.scanStartedAt;
        this.lastSyncedAt = new Date(this.now()).toISOString();
        this.lastRefreshCompletedAtMs = this.now();
        await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
        if (epoch !== this.bindEpoch) return;
        if (this.activeScanPromise === null) {
          this.freshness = {
            kind: 'ready',
            completeness: 'complete',
            loadedCount: this.docsById.size,
            lastSyncedAt: this.lastSyncedAt,
            lastError: null,
          };
        }
        this.emit();
        return;
      }

      if (this.completeness === 'complete') {
        for (const [docId, entry] of docsMap.entries()) {
          this.docsById.set(docId, entry);
        }
        this.invalidateSortedEntries();
        await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
        if (epoch !== this.bindEpoch) return;
        if (this.freshness.kind === 'ready') {
          this.freshness = {
            ...this.freshness,
            loadedCount: this.docsById.size,
          };
        }
        this.emit();
        return;
      }

      await this.persistHighlightsCache();
      return;
    }

    const hasAnnotationItems = params.rawItems.some((item) => {
      const kind = classifyRawItem(item);
      return kind === 'highlight' || kind === 'note';
    });

    let highlightsChanged = false;
    let mergedHighlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>> | null =
      this.highlightsCache?.byDocId ?? null;

    const existingHighlights = await this.ensureHighlightsLoaded(fp);
    if (epoch !== this.bindEpoch) return;

    if (existingHighlights !== null) {
      const contiguousHighlights = isContiguousWindow(
        params.updatedAfterUsed,
        existingHighlights.highlightsSyncedThrough,
      );
      if (hasAnnotationItems || contiguousHighlights) {
        mergedHighlightsByDocId = hasAnnotationItems
          ? mergeHighlightsAndNotes(existingHighlights.byDocId, params.rawItems)
          : existingHighlights.byDocId;
        const nextHighlightsWatermark = contiguousHighlights
          ? maxIsoTimestamp(
              existingHighlights.highlightsSyncedThrough,
              maxIsoTimestamp(params.scanStartedAt, params.maxRemoteUpdatedAt),
            )
          : existingHighlights.highlightsSyncedThrough;
        this.highlightsCache = {
          version: 1,
          tokenFingerprint: fp,
          highlightsSyncedThrough: nextHighlightsWatermark,
          byDocId: mergedHighlightsByDocId,
        };
        highlightsChanged = true;
      }
    }

    let docsChanged = false;
    if (this.completeness === 'complete') {
      this.applyDeltaRawItemsToDocs(params.rawItems, mergedHighlightsByDocId);
      if (isContiguousWindow(params.updatedAfterUsed, this.lastUpdatedAfter)) {
        this.lastUpdatedAfter = maxIsoTimestamp(
          this.lastUpdatedAfter,
          maxIsoTimestamp(params.scanStartedAt, params.maxRemoteUpdatedAt),
        );
      }
      this.lastSyncedAt = new Date(this.now()).toISOString();
      docsChanged = true;
    }

    if (docsChanged && highlightsChanged) {
      await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
    } else if (docsChanged) {
      await this.persistDocsCache();
    } else if (highlightsChanged) {
      await this.persistHighlightsCache();
    }

    if (epoch !== this.bindEpoch) return;
    if (docsChanged) {
      if (this.freshness.kind === 'ready') {
        this.freshness = {
          ...this.freshness,
          loadedCount: this.docsById.size,
          lastSyncedAt: this.lastSyncedAt,
        };
      }
      this.emit();
    }
  }

  private buildFullSnapshotFromRawItems(
    rawItems: readonly RawReaderItem[],
    includePureFeed: boolean,
  ): {
    readonly docsMap: Map<string, CatalogEntry>;
    readonly highlightsByDocId: Readonly<Record<string, readonly CachedHighlightRecord[]>>;
  } {
    const docsMap = new Map<string, CatalogEntry>();
    for (const raw of rawItems) {
      if (classifyRawItem(raw) !== 'doc') {
        continue;
      }
      const id = readNonEmptyString(raw.id);
      const existing = id !== null ? docsMap.get(id) : undefined;
      const entry = rawDocToCatalogEntry(raw, existing);
      if (entry !== null) {
        if (!existing || entry.updatedAt >= existing.updatedAt) {
          docsMap.set(entry.remoteDocId, entry);
        }
      }
    }

    const highlightsByDocId = mergeHighlightsAndNotes({}, rawItems);
    const highlightIds = new Set<string>();
    for (const [docId, records] of Object.entries(highlightsByDocId)) {
      if (records.length > 0) {
        for (const record of records) {
          highlightIds.add(record.id);
        }
        const doc = docsMap.get(docId);
        if (doc && !doc.hasHighlight) {
          docsMap.set(docId, { ...doc, hasHighlight: true });
        }
      }
    }

    for (const raw of rawItems) {
      if (classifyRawItem(raw) !== 'note') {
        continue;
      }
      const parentId = readNonEmptyString(raw.parent_id);
      if (parentId === null || highlightIds.has(parentId)) {
        continue;
      }
      if (normalizeMultilineText(raw.content).length > 0) {
        const doc = docsMap.get(parentId);
        if (doc && !doc.hasDocumentNote) {
          docsMap.set(parentId, { ...doc, hasDocumentNote: true });
        }
      }
    }

    if (!includePureFeed) {
      for (const [docId, entry] of docsMap.entries()) {
        if (isPureFeedCatalogEntry(entry)) {
          docsMap.delete(docId);
        }
      }
    }

    return { docsMap, highlightsByDocId };
  }

  async getHighlightsForImport(token: string): Promise<HighlightsForImportResult> {
    const trimmed = token.trim();
    if (trimmed.length === 0) {
      return { highlightsSyncedThrough: null, byDocId: {} };
    }
    const fp = await computeTokenFingerprint(trimmed);
    const loaded = await this.ensureHighlightsLoaded(fp);
    if (loaded === null || loaded.tokenFingerprint !== fp) {
      return { highlightsSyncedThrough: null, byDocId: {} };
    }
    return {
      highlightsSyncedThrough: loaded.highlightsSyncedThrough,
      byDocId: loaded.byDocId,
    };
  }

  async mergeImportDelta(params: MergeImportDeltaParams): Promise<void> {
    const trimmed = params.token.trim();
    if (trimmed.length === 0) {
      return;
    }
    const fp = await computeTokenFingerprint(trimmed);
    const epoch = this.bindEpoch;

    const existingHighlights = await this.ensureHighlightsLoaded(fp);
    if (epoch !== this.bindEpoch) return;

    const baseByDocId = existingHighlights?.byDocId ?? {};
    const mergedByDocId = mergeHighlightsAndNotes(baseByDocId, [
      ...params.deltaHighlights,
      ...params.deltaNotes,
    ]);

    const nextWatermark =
      params.nextHighlightsWatermark !== null
        ? maxIsoTimestamp(
            existingHighlights?.highlightsSyncedThrough ?? null,
            params.nextHighlightsWatermark,
          )
        : (existingHighlights?.highlightsSyncedThrough ?? null);

    this.highlightsCache = {
      version: 1,
      tokenFingerprint: fp,
      highlightsSyncedThrough: nextWatermark,
      byDocId: mergedByDocId,
    };
    this.highlightsLoaded = true;

    let docsUpdated = false;
    if (this.completeness !== null && this.tokenFingerprint === fp) {
      const rawDocId = readNonEmptyString(params.rawDoc.id);
      const existingDoc = rawDocId !== null ? this.docsById.get(rawDocId) : undefined;
      const entry = rawDocToCatalogEntry(params.rawDoc, existingDoc);
      if (entry !== null) {
        const highlightIds = new Set<string>();
        for (const records of Object.values(mergedByDocId)) {
          for (const record of records) {
            highlightIds.add(record.id);
          }
        }
        const docHasHighlights = (mergedByDocId[entry.remoteDocId]?.length ?? 0) > 0;
        let docHasNote = entry.hasDocumentNote;
        if (!docHasNote) {
          const docMs = Date.parse(entry.updatedAt);
          for (const noteRaw of params.deltaNotes) {
            if (classifyRawItem(noteRaw) !== 'note') continue;
            const parentId = readNonEmptyString(noteRaw.parent_id);
            if (parentId !== entry.remoteDocId || highlightIds.has(parentId)) continue;
            if (normalizeMultilineText(noteRaw.content).length === 0) continue;
            const noteUpdatedAt = getRawUpdatedAt(noteRaw);
            const noteMs = noteUpdatedAt !== null ? Date.parse(noteUpdatedAt) : Number.NaN;
            if (Number.isFinite(noteMs) && Number.isFinite(docMs) && noteMs > docMs) {
              docHasNote = true;
              break;
            }
          }
        }

        const updatedEntry: CatalogEntry = {
          ...entry,
          hasHighlight: docHasHighlights,
          hasDocumentNote: docHasNote,
        };

        const allowPureFeed = this.includesPureFeed && params.includePureFeed;
        if (!allowPureFeed && isPureFeedCatalogEntry(updatedEntry)) {
          this.docsById.delete(updatedEntry.remoteDocId);
        } else {
          this.docsById.set(updatedEntry.remoteDocId, updatedEntry);
        }
        this.invalidateSortedEntries();
        docsUpdated = true;
      }
    }

    if (docsUpdated) {
      await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
      if (epoch !== this.bindEpoch) return;
      if (this.freshness.kind === 'ready') {
        this.freshness = {
          ...this.freshness,
          loadedCount: this.docsById.size,
        };
      }
      this.emit();
    } else {
      await this.persistHighlightsCache();
    }
  }

  async evictDoc(remoteDocId: string): Promise<void> {
    const epoch = this.bindEpoch;
    const docsHadEntry = this.docsById.delete(remoteDocId);
    if (docsHadEntry) {
      this.invalidateSortedEntries();
    }

    let highlightsChanged = false;
    if (!this.highlightsLoaded && this.boundConfigPageUuid !== null && this.tokenFingerprint) {
      await this.ensureHighlightsLoaded(this.tokenFingerprint);
      if (epoch !== this.bindEpoch) return;
    }

    if (
      this.highlightsCache !== null &&
      Object.prototype.hasOwnProperty.call(this.highlightsCache.byDocId, remoteDocId)
    ) {
      const nextByDocId: Record<string, readonly CachedHighlightRecord[]> = {};
      for (const [docId, records] of Object.entries(this.highlightsCache.byDocId)) {
        if (docId !== remoteDocId) {
          nextByDocId[docId] = records;
        }
      }
      this.highlightsCache = {
        ...this.highlightsCache,
        byDocId: nextByDocId,
      };
      highlightsChanged = true;
    }

    if (docsHadEntry && this.completeness !== null && highlightsChanged) {
      await Promise.all([this.persistDocsCache(), this.persistHighlightsCache()]);
    } else if (docsHadEntry && this.completeness !== null) {
      await this.persistDocsCache();
    } else if (highlightsChanged) {
      await this.persistHighlightsCache();
    }

    if (epoch !== this.bindEpoch) return;
    if (docsHadEntry) {
      if (this.freshness.kind === 'ready') {
        this.freshness = {
          ...this.freshness,
          loadedCount: this.docsById.size,
        };
      }
      this.emit();
    }
  }
}
