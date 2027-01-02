import { Clock, Effect, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  CatalogStorage,
  catalogDocsFileKey,
  computeTokenFingerprint,
  parseCatalogDocsCache,
} from '../../src/catalog/storage';
import type { CatalogDocsCacheV2, CatalogStoragePort } from '../../src/catalog/types';
import {
  catalogHighlightsFileKey,
  parseCatalogHighlightsCache,
  type CatalogHighlightsCacheV1,
} from '../../src/sources/readwise/catalog-driver';
import {
  DEFAULT_READWISE_ADMISSION_RULES,
  DEFAULT_READWISE_IMPORT_RULES,
  DEFAULT_ZOTERO_ADMISSION_RULES,
  createDefaultGraphConfig,
  parseGraphSharedConfig,
  serializeGraphSharedConfig,
  type GraphSharedConfigV3,
} from '../../src/config/graph-config';
import {
  DEFAULT_PROP_SLOT_OPTIONS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
} from '../../src/domain/schema-specs';
import { SOURCE_IDS } from '../../src/domain/types';
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  createDefaultReadwiseLocalState,
  createDefaultZoteroLocalState,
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

describe('GraphSharedConfigV3 Schema codec', () => {
  it('round-trips serialized config through parseGraphSharedConfig', () => {
    const base = createDefaultGraphConfig('2026-12-16T08:00:00.000Z');
    const customized: GraphSharedConfigV3 = {
      ...base,
      titleSanitization: {
        slashReplacement: '_',
        hashReplacement: '',
        preserveTaxonomyHierarchy: false,
      },
      sources: {
        'readwise-reader': {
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
        zotero: {
          admission: {
            includeWithHighlights: true,
            includeWithDocumentNote: false,
            syncTags: ['  CaseTag  ', '', 'lower'],
            syncCollectionKeys: ['  COL1  ', '', 'COL2'],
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
        sourceTags: {
          'readwise-reader': {
            reference: {
              enabled: true,
              target: { mode: 'default', resolvedIdent: ':tag/RwRef' },
            },
            documentNote: { enabled: false, target: { mode: 'shared' } },
            highlight: { enabled: true, target: { mode: 'existing', ident: ':tag/RwHl' } },
          },
          zotero: {
            reference: { enabled: true, target: { mode: 'existing', ident: ':tag/Paper' } },
            documentNote: { enabled: true, target: { mode: 'default' } },
            highlight: { enabled: true, target: { mode: 'shared' } },
          },
        },
        props: {
          ...base.bindings.props,
          zoteroCollections: {
            enabled: true,
            target: { mode: 'default', defaultKey: 'tags', resolvedIdent: ':prop/Tags' },
          },
        },
        multiClassDefaultTagIdents: {
          author: ':tag/Person',
          zoteroCollections: ':tag/Folder',
        },
        propOptions: {
          author: { includeAllCreatorRoles: true },
          zoteroTags: { excludeAutoTags: false },
        },
      },
    };

    const json = serializeGraphSharedConfig(customized);
    const parsed = parseGraphSharedConfig(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.titleSanitization.preserveTaxonomyHierarchy).toBe(false);
      expect(parsed.value.sources['readwise-reader'].admission.syncTags).toEqual(['alpha', 'beta']);
      expect(parsed.value.sources.zotero.admission.syncTags).toEqual(['CaseTag', 'lower']);
      expect(parsed.value.sources.zotero.admission.syncCollectionKeys).toEqual(['COL1', 'COL2']);
      expect(parsed.value.bindings.tags.reference.target).toEqual({
        mode: 'default',
        resolvedIdent: ':tag/Ref',
      });
      expect(parsed.value.bindings.tags.highlight.target).toEqual({
        mode: 'existing',
        ident: ':tag/CustomHl',
      });
      expect(parsed.value.bindings.sourceTags).toEqual({
        'readwise-reader': {
          reference: {
            enabled: true,
            target: { mode: 'default', resolvedIdent: ':tag/RwRef' },
          },
          documentNote: { enabled: false, target: { mode: 'shared' } },
          highlight: { enabled: true, target: { mode: 'existing', ident: ':tag/RwHl' } },
        },
        zotero: {
          reference: { enabled: true, target: { mode: 'existing', ident: ':tag/Paper' } },
          documentNote: { enabled: true, target: { mode: 'default' } },
          highlight: { enabled: true, target: { mode: 'shared' } },
        },
      });
      expect(parsed.value.bindings.props.zoteroCollections.target).toEqual({
        mode: 'default',
        defaultKey: 'tags',
        resolvedIdent: ':prop/Tags',
      });
      expect(parsed.value.bindings.multiClassDefaultTagIdents).toEqual({
        author: ':tag/Person',
        zoteroCollections: ':tag/Folder',
      });
      expect(parsed.value.bindings.propOptions).toEqual({
        author: { includeAllCreatorRoles: true },
        zoteroTags: { excludeAutoTags: false },
      });
      expect(serializeGraphSharedConfig(parsed.value)).toBe(json);
    }
  });

  it('rejects wrong schemaVersion, invalid binding targets, and unsafe title replacements', () => {
    const base = createDefaultGraphConfig('2026-12-16T08:00:00.000Z');

    const v2 = parseGraphSharedConfig({ ...base, schemaVersion: 2 });
    expect(v2).toEqual({ ok: false, error: 'Unsupported schemaVersion: 2' });

    const v4 = parseGraphSharedConfig(JSON.stringify({ ...base, schemaVersion: 4 }));
    expect(v4).toEqual({ ok: false, error: 'Unsupported schemaVersion: 4' });

    expect(parseGraphSharedConfig('not-json').ok).toBe(false);
    expect(parseGraphSharedConfig([]).ok).toBe(false);

    for (const badChar of ['/', '#', '[', ']', '\n', '\r']) {
      expect(
        parseGraphSharedConfig({
          ...base,
          titleSanitization: {
            slashReplacement: badChar,
            hashReplacement: '＃',
            preserveTaxonomyHierarchy: true,
          },
        }).ok,
      ).toBe(false);
      expect(
        parseGraphSharedConfig({
          ...base,
          titleSanitization: {
            slashReplacement: '／',
            hashReplacement: badChar,
            preserveTaxonomyHierarchy: true,
          },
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

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            title: { enabled: true, target: { mode: 'default', defaultKey: 'not-a-key' } },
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

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            zotero: {
              ...base.bindings.sourceTags.zotero,
              reference: { enabled: true, target: { mode: 'bogus' } },
            },
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            zotero: {
              ...base.bindings.sourceTags.zotero,
              reference: { enabled: true, target: { mode: 'default', resolvedIdent: '   ' } },
            },
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            'readwise-reader': {
              ...base.bindings.sourceTags['readwise-reader'],
              highlight: { enabled: true, target: { mode: 'existing', ident: '' } },
            },
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('decodes old v3 payloads missing tag slots, prop slots, source entries, or inner propOptions keys with defaults', () => {
    const partialPayload = {
      schemaVersion: 3,
      updatedAt: '2026-12-16T08:00:00.000Z',
      titleSanitization: {
        slashReplacement: '／',
        hashReplacement: '＃',
      },
      sources: {},
      bindings: {
        tags: {
          reference: { enabled: false, target: { mode: 'existing', ident: ':user.class/Ref' } },
        },
        props: {
          title: { enabled: false, target: { mode: 'existing', ident: ':user.property/title' } },
        },
        propOptions: {
          author: { includeAllCreatorRoles: true },
        },
      },
    };

    const parsed = parseGraphSharedConfig(partialPayload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sources['readwise-reader']).toEqual({
        admission: DEFAULT_READWISE_ADMISSION_RULES,
        importRules: DEFAULT_READWISE_IMPORT_RULES,
      });
      expect(parsed.value.sources.zotero).toEqual({
        admission: DEFAULT_ZOTERO_ADMISSION_RULES,
      });
      expect(parsed.value.bindings.tags.reference).toEqual({
        enabled: false,
        target: { mode: 'existing', ident: ':user.class/Ref' },
      });
      for (const slot of PUBLIC_TAG_SLOTS) {
        if (slot !== 'reference') {
          expect(parsed.value.bindings.tags[slot]).toEqual({
            enabled: true,
            target: { mode: 'default' },
          });
        }
      }
      for (const sourceId of SOURCE_IDS) {
        for (const slot of PUBLIC_TAG_SLOTS) {
          expect(parsed.value.bindings.sourceTags[sourceId][slot]).toEqual({
            enabled: true,
            target: { mode: 'shared' },
          });
        }
      }
      expect(parsed.value.bindings.props.folioSources).toEqual({
        enabled: true,
        target: { mode: 'default', defaultKey: 'folio-sources' },
      });
      expect(parsed.value.bindings.props.title).toEqual({
        enabled: false,
        target: { mode: 'existing', ident: ':user.property/title' },
      });
      for (const slot of PUBLIC_PROP_SLOTS) {
        if (slot !== 'title') {
          expect(parsed.value.bindings.props[slot]).toEqual({
            enabled: true,
            target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
          });
        }
      }
      expect(parsed.value.bindings.propOptions).toEqual({
        author: { includeAllCreatorRoles: true },
        zoteroTags: { excludeAutoTags: DEFAULT_PROP_SLOT_OPTIONS.zoteroTags.excludeAutoTags },
      });
    }

    const partialInnerOpts = parseGraphSharedConfig({
      ...partialPayload,
      bindings: {
        ...partialPayload.bindings,
        propOptions: {
          author: {},
          zoteroTags: {},
        },
      },
    });
    expect(partialInnerOpts.ok).toBe(true);
    if (partialInnerOpts.ok) {
      expect(partialInnerOpts.value.bindings.propOptions).toEqual(DEFAULT_PROP_SLOT_OPTIONS);
    }

    const partialSourceTags = parseGraphSharedConfig({
      ...partialPayload,
      bindings: {
        ...partialPayload.bindings,
        sourceTags: {
          zotero: {
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
          },
        },
      },
    });
    expect(partialSourceTags.ok).toBe(true);
    if (partialSourceTags.ok) {
      expect(partialSourceTags.value.bindings.sourceTags.zotero).toEqual({
        reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
        documentNote: { enabled: true, target: { mode: 'shared' } },
        highlight: { enabled: true, target: { mode: 'shared' } },
      });
      expect(partialSourceTags.value.bindings.sourceTags['readwise-reader']).toEqual({
        reference: { enabled: true, target: { mode: 'shared' } },
        documentNote: { enabled: true, target: { mode: 'shared' } },
        highlight: { enabled: true, target: { mode: 'shared' } },
      });
    }

    const invalidInnerOpts = parseGraphSharedConfig({
      ...partialPayload,
      bindings: {
        ...partialPayload.bindings,
        propOptions: {
          author: { includeAllCreatorRoles: 'yes' },
        },
      },
    });
    expect(invalidInnerOpts.ok).toBe(false);
  });
});

describe('LocalPluginSettingsV2 Schema codec', () => {
  it('clamps intervals, skips malformed byConfigPageUuid entries, and dedupes pendingRetryDocIds', () => {
    expect(parseLocalPluginSettings([])).toEqual({ version: 2, byConfigPageUuid: {} });
    expect(parseLocalPluginSettings({ version: 1, byConfigPageUuid: {} })).toEqual({
      version: 2,
      byConfigPageUuid: {},
    });
    expect(parseLocalPluginSettings({ version: 2, byConfigPageUuid: [] })).toEqual({
      version: 2,
      byConfigPageUuid: {},
    });
    expect(parseLocalPluginSettings({ byGraphKey: { 'graph-a': {} } })).toEqual({
      version: 2,
      byConfigPageUuid: {},
    });

    const parsed = parseLocalPluginSettings({
      version: 2,
      byConfigPageUuid: {
        '': { sources: {} },
        '   ': { sources: {} },
        invalidPrimitive: 42,
        invalidArray: [],
        'cfg-uuid-a': {
          sources: {
            'readwise-reader': {
              accessToken: 999,
              connected: 'true',
              autoSyncEnabled: true,
              pollIntervalMinutes: 2.9,
              startupDelaySeconds: -5,
              cursor: {
                kind: 'readwise-reader',
                lastUpdatedAfter: '   ',
                lastAdmissionRuleHash: 'v1:abcd',
                pendingRetryDocIds: ['doc-1', '', '  ', 'doc-2', 'doc-1', 123],
                lastSuccessAt: null,
              },
            },
            zotero: {
              apiKey: 'z_key_123',
              keyInfo: {
                userId: '12345',
                username: 'alice',
                libraryRead: true,
                notesRead: false,
              },
              connected: true,
              autoSyncEnabled: false,
              pollIntervalMinutes: 15,
              startupDelaySeconds: 10,
              cursor: {
                kind: 'zotero',
                userId: '12345',
                lastLibraryVersion: 42,
                lastAdmissionRuleHash: 'v1:zot',
                pendingRetryDocIds: ['K1', 'K1', 'K2'],
                lastSuccessAt: '2026-12-16T00:00:00.000Z',
              },
            },
          },
        },
        'cfg-uuid-b': {
          sources: {
            'readwise-reader': {
              pollIntervalMinutes: Number.NaN,
              startupDelaySeconds: Number.POSITIVE_INFINITY,
              cursor: 'bad-cursor',
            },
            zotero: {
              keyInfo: { userId: '   ' },
              cursor: {
                lastLibraryVersion: -1,
              },
            },
          },
        },
      },
    });

    expect(Object.keys(parsed.byConfigPageUuid)).toEqual(['cfg-uuid-a', 'cfg-uuid-b']);

    expect(parsed.byConfigPageUuid['cfg-uuid-a']).toEqual({
      sources: {
        'readwise-reader': {
          accessToken: '',
          enabled: false,
          autoSyncEnabled: true,
          pollIntervalMinutes: MIN_POLL_INTERVAL_MINUTES,
          startupDelaySeconds: 0,
          cursor: {
            kind: 'readwise-reader',
            lastUpdatedAfter: null,
            lastAdmissionRuleHash: 'v1:abcd',
            pendingRetryDocIds: ['doc-1', 'doc-2'],
            lastSuccessAt: null,
          },
        },
        zotero: {
          apiKey: 'z_key_123',
          keyInfo: {
            userId: '12345',
            username: 'alice',
            libraryRead: true,
            notesRead: false,
          },
          enabled: true,
          autoSyncEnabled: false,
          pollIntervalMinutes: 15,
          startupDelaySeconds: 10,
          cursor: {
            kind: 'zotero',
            userId: '12345',
            lastLibraryVersion: 42,
            lastAdmissionRuleHash: 'v1:zot',
            pendingRetryDocIds: ['K1', 'K2'],
            lastSuccessAt: '2026-12-16T00:00:00.000Z',
          },
        },
      },
    });

    expect(parsed.byConfigPageUuid['cfg-uuid-b']).toEqual({
      sources: {
        'readwise-reader': {
          ...createDefaultReadwiseLocalState(),
          pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
          startupDelaySeconds: DEFAULT_STARTUP_DELAY_SECONDS,
        },
        zotero: createDefaultZoteroLocalState(),
      },
    });
  });

  it('supports forward-compatible enabled field with fallback to legacy connected field', () => {
    const parsed = parseLocalPluginSettings({
      version: 2,
      byConfigPageUuid: {
        'cfg-enabled-only': {
          sources: {
            'readwise-reader': { enabled: true },
            zotero: { enabled: true },
          },
        },
        'cfg-enabled-precedence': {
          sources: {
            'readwise-reader': { enabled: false, connected: true },
            zotero: { enabled: true, connected: false },
          },
        },
        'cfg-legacy-fallback': {
          sources: {
            'readwise-reader': { enabled: 'not-a-bool', connected: true },
            zotero: { connected: true },
          },
        },
      },
    });

    expect(parsed.byConfigPageUuid['cfg-enabled-only']?.sources['readwise-reader'].enabled).toBe(
      true,
    );
    expect(parsed.byConfigPageUuid['cfg-enabled-only']?.sources.zotero.enabled).toBe(true);

    expect(
      parsed.byConfigPageUuid['cfg-enabled-precedence']?.sources['readwise-reader'].enabled,
    ).toBe(false);
    expect(parsed.byConfigPageUuid['cfg-enabled-precedence']?.sources.zotero.enabled).toBe(true);

    expect(
      parsed.byConfigPageUuid['cfg-legacy-fallback']?.sources['readwise-reader'].enabled,
    ).toBe(true);
    expect(parsed.byConfigPageUuid['cfg-legacy-fallback']?.sources.zotero.enabled).toBe(true);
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
    const validDocs: CatalogDocsCacheV2 = {
      version: 2,
      sourceId: 'readwise-reader',
      tokenFingerprint: '0123456789abcdef',
      includesPureFeed: false,
      completeness: 'phase1_library_only',
      lastUpdatedAfter: null,
      lastVersion: null,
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
    expect(parseCatalogDocsCache(JSON.stringify({ ...validDocs, version: 1 }))).toBeNull();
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

    const makeDocs = (docId: string): CatalogDocsCacheV2 => ({
      version: 2,
      sourceId: 'readwise-reader',
      tokenFingerprint: '0123456789abcdef',
      includesPureFeed: false,
      completeness: 'complete',
      lastUpdatedAfter: null,
      lastVersion: null,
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

  it('provides default storage via CatalogStorage.layerDefault and runs scoped / TestClock helpers cleanly', async () => {
    const defaultLayer = CatalogStorage.layerDefault({ indexedDB: undefined });

    const key = catalogHighlightsFileKey('cfg-1');
    const ops = await runEffect(
      Effect.gen(function* () {
        const storage = yield* CatalogStorage;
        const initial = yield* storage.readText(key);
        yield* storage.writeText(key, '{"ok":true}');
        const written = yield* storage.readText(key);
        yield* storage.removeKey(key);
        const afterRemove = yield* storage.readText(key);
        return { initial, written, afterRemove };
      }),
      defaultLayer,
    );
    expect(ops.initial).toBeNull();
    expect(ops.written).toBe('{"ok":true}');
    expect(ops.afterRemove).toBeNull();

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
