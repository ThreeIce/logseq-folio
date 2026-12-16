import { Clock, Effect, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  CatalogStorage,
  catalogDocsFileKey,
  computeTokenFingerprint,
  parseCatalogDocsCache,
} from '../../src/catalog/storage';
import type { CatalogDocsCacheV1, CatalogStoragePort } from '../../src/catalog/types';
import {
  catalogHighlightsFileKey,
  parseCatalogHighlightsCache,
  type CatalogHighlightsCacheV1,
} from '../../src/sources/readwise/catalog-driver';
import {
  createDefaultGraphConfig,
  parseGraphSharedConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV2,
} from '../../src/config/graph-config';
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  parseLocalPluginSettings,
} from '../../src/config/local-config';
import { runEffect, runEffectScoped, runWithTestClock } from '../helpers/effect-test';

function createMemoryPort(): {
  readonly port: CatalogStoragePort;
  readonly files: Map<string, string>;
} {
  const files = new Map<string, string>();
  const port: CatalogStoragePort = {
    async readText(key) {
      return files.get(key) ?? null;
    },
    async writeText(key, content) {
      files.set(key, content);
    },
    async remove(key) {
      files.delete(key);
    },
  };
  return { port, files };
}

describe('GraphSharedConfigV2 Schema codec', () => {
  it('round-trips serialized config through parseGraphSharedConfig', () => {
    const base = createDefaultGraphConfig('2026-12-16T08:00:00.000Z');
    const customized: GraphSharedConfigV2 = {
      ...base,
      titleSanitization: {
        slashReplacement: '_',
        hashReplacement: '',
      },
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed: false,
            includeWithHighlights: true,
            includeWithDocumentNote: false,
            syncTags: ['  alpha  ', '', 'beta'],
          },
          importRules: {
            includePureFeed: true,
          },
        },
      },
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: true, target: { mode: 'default', resolvedIdent: ':tag/Ref' } },
          highlight: { enabled: false, target: { mode: 'existing', ident: ':tag/CustomHl' } },
        },
        multiClassDefaultTagIdents: {
          author: ':tag/Person',
        },
      },
    };

    const json = serializeGraphSharedConfig(customized);
    const parsed = parseGraphSharedConfig(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sources.readwiseReader.admission.syncTags).toEqual(['alpha', 'beta']);
      expect(parsed.value.bindings.tags.reference.target).toEqual({
        mode: 'default',
        resolvedIdent: ':tag/Ref',
      });
      expect(parsed.value.bindings.tags.highlight.target).toEqual({
        mode: 'existing',
        ident: ':tag/CustomHl',
      });
      expect(parsed.value.bindings.multiClassDefaultTagIdents).toEqual({
        author: ':tag/Person',
      });
      expect(serializeGraphSharedConfig(parsed.value)).toBe(json);
    }
  });

  it('rejects wrong schemaVersion, invalid binding targets, and unsafe title replacements', () => {
    const base = createDefaultGraphConfig('2026-12-16T08:00:00.000Z');

    const v1 = parseGraphSharedConfig({ ...base, schemaVersion: 1 });
    expect(v1).toEqual({ ok: false, error: 'Unsupported schemaVersion: 1' });

    const v3 = parseGraphSharedConfig(JSON.stringify({ ...base, schemaVersion: 3 }));
    expect(v3).toEqual({ ok: false, error: 'Unsupported schemaVersion: 3' });

    expect(parseGraphSharedConfig('not-json').ok).toBe(false);
    expect(parseGraphSharedConfig([]).ok).toBe(false);

    for (const badChar of ['/', '#', '[', ']', '\n', '\r']) {
      expect(
        parseGraphSharedConfig({
          ...base,
          titleSanitization: { slashReplacement: badChar, hashReplacement: '＃' },
        }).ok,
      ).toBe(false);
      expect(
        parseGraphSharedConfig({
          ...base,
          titleSanitization: { slashReplacement: '／', hashReplacement: badChar },
        }).ok,
      ).toBe(false);
    }

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          tags: {
            ...base.bindings.tags,
            reference: { enabled: true, target: { mode: 'default', resolvedIdent: '   ' } },
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            title: { enabled: true, target: { mode: 'existing', ident: '' } },
          },
        },
      }).ok,
    ).toBe(false);

    const withUndefinedResolved = parseGraphSharedConfig({
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: true, target: { mode: 'default', resolvedIdent: undefined } },
        },
      },
    });
    expect(withUndefinedResolved.ok).toBe(true);
    if (withUndefinedResolved.ok) {
      expect(withUndefinedResolved.value.bindings.tags.reference.target).toEqual({
        mode: 'default',
      });
      expect('resolvedIdent' in withUndefinedResolved.value.bindings.tags.reference.target).toBe(
        false,
      );
    }
  });
});

describe('LocalPluginSettings Schema codec', () => {
  it('clamps intervals, skips malformed byGraphKey entries, and dedupes pendingRetryDocIds', () => {
    expect(parseLocalPluginSettings([])).toEqual({ byGraphKey: {} });
    expect(parseLocalPluginSettings({ byGraphKey: [] })).toEqual({ byGraphKey: {} });

    const parsed = parseLocalPluginSettings({
      byGraphKey: {
        '': { enabled: true },
        '   ': { enabled: true },
        invalidPrimitive: 42,
        invalidArray: [],
        'graph-a': {
          readwiseAccessToken: 999,
          enabled: 'true',
          autoSyncEnabled: true,
          pollIntervalMinutes: 2.9,
          startupDelaySeconds: -5,
          readwiseCursor: {
            lastUpdatedAfter: '   ',
            lastAdmissionRuleHash: 'v1:abcd',
            pendingRetryDocIds: ['doc-1', '', '  ', 'doc-2', 'doc-1', 123],
            lastSuccessAt: null,
          },
        },
        'graph-b': {
          pollIntervalMinutes: Number.NaN,
          startupDelaySeconds: Number.POSITIVE_INFINITY,
          readwiseCursor: 'bad-cursor',
        },
      },
    });

    expect(Object.keys(parsed.byGraphKey)).toEqual(['graph-a', 'graph-b']);

    expect(parsed.byGraphKey['graph-a']).toEqual({
      readwiseAccessToken: '',
      enabled: false,
      autoSyncEnabled: true,
      pollIntervalMinutes: MIN_POLL_INTERVAL_MINUTES,
      startupDelaySeconds: 0,
      readwiseCursor: {
        lastUpdatedAfter: null,
        lastAdmissionRuleHash: 'v1:abcd',
        pendingRetryDocIds: ['doc-1', 'doc-2'],
        lastSuccessAt: null,
      },
    });

    expect(parsed.byGraphKey['graph-b']).toEqual({
      readwiseAccessToken: '',
      enabled: false,
      autoSyncEnabled: false,
      pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
      startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
      readwiseCursor: {
        lastUpdatedAfter: null,
        lastAdmissionRuleHash: null,
        pendingRetryDocIds: [],
        lastSuccessAt: null,
      },
    });
  });
});

describe('CatalogStorage Schema codecs, Semaphore serialization, and Effect test helpers', () => {
  it('computes deterministic token fingerprints regardless of surrounding whitespace', async () => {
    const a = await computeTokenFingerprint('rw_token_123');
    const b = await computeTokenFingerprint('  rw_token_123  ');
    const c = await computeTokenFingerprint('rw_token_456');

    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('decodes valid and rejects corrupted docs and highlights cache payloads', () => {
    const validDocs: CatalogDocsCacheV1 = {
      version: 1,
      tokenFingerprint: '0123456789abcdef',
      includesPureFeed: false,
      completeness: 'phase1_library_only',
      lastUpdatedAfter: null,
      lastSyncedAt: '2026-12-16T08:00:00.000Z',
      entries: [
        {
          remoteDocId: 'doc-1',
          title: 'Title',
          authors: ['Author'],
          publication: null,
          sourceUrl: 'https://example.com',
          readerUrl: null,
          tags: ['t1'],
          category: 'article',
          location: 'new',
          hasHighlight: true,
          hasDocumentNote: false,
          savedAt: null,
          updatedAt: '2026-12-16T08:00:00.000Z',
          sortTimestampMs: 1700000000000,
        },
      ],
    };
    expect(parseCatalogDocsCache(JSON.stringify(validDocs))).toEqual(validDocs);
    expect(parseCatalogDocsCache('{bad json')).toBeNull();
    expect(parseCatalogDocsCache(JSON.stringify({ ...validDocs, version: 2 }))).toBeNull();
    expect(
      parseCatalogDocsCache(
        JSON.stringify({
          ...validDocs,
          entries: [{ ...validDocs.entries[0], remoteDocId: '' }],
        }),
      ),
    ).toBeNull();

    const validHighlights: CatalogHighlightsCacheV1 = {
      version: 1,
      tokenFingerprint: '0123456789abcdef',
      highlightsSyncedThrough: '2026-12-16T08:00:00.000Z',
      byDocId: {
        'doc-1': [
          {
            id: 'hl-1',
            parentDocId: 'doc-1',
            content: 'Quote',
            notes: '',
            tags: ['tag'],
            url: null,
            locationOffset: 10,
            createdAt: '2026-12-16T08:00:00.000Z',
            updatedAt: '2026-12-16T08:00:00.000Z',
          },
        ],
      },
    };
    expect(parseCatalogHighlightsCache(JSON.stringify(validHighlights))).toEqual(validHighlights);
    expect(parseCatalogHighlightsCache('{bad')).toBeNull();
    expect(
      parseCatalogHighlightsCache(JSON.stringify({ ...validHighlights, byDocId: [] })),
    ).toBeNull();
  });

  it('serializes concurrent writes per key via Effect Semaphore(1) in CatalogStorage', async () => {
    const events: string[] = [];
    let activeSameKey = 0;
    let maxConcurrentSameKey = 0;
    const files = new Map<string, string>();

    const port: CatalogStoragePort = {
      async readText(key) {
        return files.get(key) ?? null;
      },
      async writeText(key, content) {
        if (key === catalogDocsFileKey('graph-1')) {
          activeSameKey += 1;
          maxConcurrentSameKey = Math.max(maxConcurrentSameKey, activeSameKey);
        }
        events.push(`start:${key}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
        files.set(key, content);
        events.push(`end:${key}`);
        if (key === catalogDocsFileKey('graph-1')) {
          activeSameKey -= 1;
        }
      },
      async remove(key) {
        files.delete(key);
      },
    };

    const makeDocs = (docId: string): CatalogDocsCacheV1 => ({
      version: 1,
      tokenFingerprint: '0123456789abcdef',
      includesPureFeed: false,
      completeness: 'complete',
      lastUpdatedAfter: null,
      lastSyncedAt: '2026-12-16T08:00:00.000Z',
      entries: [
        {
          remoteDocId: docId,
          title: docId,
          authors: [],
          publication: null,
          sourceUrl: null,
          readerUrl: null,
          tags: [],
          category: null,
          location: null,
          hasHighlight: false,
          hasDocumentNote: false,
          savedAt: null,
          updatedAt: '2026-12-16T08:00:00.000Z',
          sortTimestampMs: 1,
        },
      ],
    });

    const result = await runEffect(
      Effect.gen(function* () {
        const storage = yield* CatalogStorage;
        yield* Effect.all(
          [
            storage.writeDocs('graph-1', makeDocs('first')),
            storage.writeDocs('graph-1', makeDocs('second')),
          ],
          { concurrency: 'unbounded' },
        );
        return yield* storage.readDocs('graph-1');
      }),
      CatalogStorage.layerFromPort(port),
    );

    expect(maxConcurrentSameKey).toBe(1);
    expect(result?.entries[0]?.remoteDocId).toBe('second');
    expect(events).toEqual([
      `start:${catalogDocsFileKey('graph-1')}`,
      `end:${catalogDocsFileKey('graph-1')}`,
      `start:${catalogDocsFileKey('graph-1')}`,
      `end:${catalogDocsFileKey('graph-1')}`,
    ]);

    const memPort = createMemoryPort().port;
    const hlCache: CatalogHighlightsCacheV1 = {
      version: 1,
      tokenFingerprint: '0123456789abcdef',
      highlightsSyncedThrough: null,
      byDocId: {},
    };
    const hlKey = catalogHighlightsFileKey('graph-2');
    const hlRead = await runEffect(
      Effect.gen(function* () {
        const storage = yield* CatalogStorage;
        yield* storage.writeText(hlKey, JSON.stringify(hlCache));
        const raw = yield* storage.readText(hlKey);
        const parsed = raw === null ? null : parseCatalogHighlightsCache(raw);
        yield* storage.removeKey(hlKey);
        const afterRemove = yield* storage.readText(hlKey);
        return { parsed, afterRemove };
      }),
      CatalogStorage.layerFromPort(memPort),
    );
    expect(hlRead.parsed).toEqual(hlCache);
    expect(hlRead.afterRemove).toBeNull();
  });

  it('adapts Logseq FileStorage via CatalogStorage.layerFromLogseqFileStorage and runs scoped / TestClock helpers cleanly', async () => {
    const store = new Map<string, string>();
    const fsLayer = CatalogStorage.layerFromLogseqFileStorage({
      FileStorage: {
        hasItem: async (k: string) => store.has(k),
        getItem: async (k: string) => store.get(k),
        setItem: async (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: async (k: string) => {
          store.delete(k);
        },
      } as never,
    });

    const key = catalogHighlightsFileKey('cfg-1');
    const fsOps = await runEffect(
      Effect.gen(function* () {
        const storage = yield* CatalogStorage;
        const initial = yield* storage.readText(key);
        yield* storage.writeText(key, '{"ok":true}');
        const written = yield* storage.readText(key);
        yield* storage.removeKey(key);
        const afterRemove = yield* storage.readText(key);
        return { initial, written, afterRemove };
      }),
      fsLayer,
    );
    expect(fsOps.initial).toBeNull();
    expect(fsOps.written).toBe('{"ok":true}');
    expect(fsOps.afterRemove).toBeNull();

    let finalized = false;
    const scopedValue = await runEffectScoped(
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            finalized = true;
          }),
        );
        return 42;
      }),
    );
    expect(scopedValue).toBe(42);
    expect(finalized).toBe(true);

    const elapsedMs = await runWithTestClock(
      Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        const fiber = yield* Effect.sleep('5 seconds').pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.forkChild,
        );
        yield* TestClock.adjust('5 seconds');
        const end = yield* Fiber.join(fiber);
        return end - start;
      }),
    );
    expect(elapsedMs).toBe(5000);
  });
});
