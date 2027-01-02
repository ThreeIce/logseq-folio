import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TITLE_SANITIZATION,
  type GraphSharedConfigV3,
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  extractPropEnablement,
  extractTagEnablement,
  isValidTitleReplacement,
  parseGraphSharedConfig,
  serializeGraphSharedConfig,
} from '../../src/config/graph-config';
import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_STARTUP_DELAY_SECONDS,
  MIN_POLL_INTERVAL_MINUTES,
  createDefaultGraphLocalState,
  deriveGraphKey,
  parseLocalPluginSettings,
} from '../../src/config/local-config';
import {
  deriveSourceStage,
  evaluateSharedSchemaReadiness,
  evaluateSourceSchemaReadiness,
  expandTagSubclasses,
  findPendingDefaultPropertyConflict,
  findPendingDefaultSourceTagConflict,
  resolveDefaultPropTargetIdent,
  resolveSharedTagTargetIdent,
  validateAndResolveConfig,
  type SourceSchemaReadinessMap,
} from '../../src/config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  DEFAULT_PROP_SLOT_OPTIONS,
  DEFAULT_PROP_TARGETS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SHARED_PROP_SLOTS,
  SOURCE_PROP_SLOTS,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  createAllEnabledPropsMap,
  createAllEnabledTagsMap,
  getUniqueDefaultPropTargets,
} from '../../src/domain/schema-specs';
import {
  SOURCE_IDS,
  type GraphLifecycleState,
  type GraphSchemaCatalog,
  type SnapshotPropertySchema,
  type SnapshotTagSchema,
  type SourceLifecycleState,
} from '../../src/domain/types';
import {
  computeAllowedPendingDefaultTagSlots,
  hasSourceSchemaBindingChanges,
  hasSourceSharedConfigChanges,
  hasSourceTagBindingChanges,
  mergeSharedSchemaIntoConfig,
  mergeSourceDraftIntoConfig,
} from '../../src/runtime/config-actions';

function createDefaultCatalog(overrides?: {
  tags?: SnapshotTagSchema[];
  properties?: SnapshotPropertySchema[];
}): GraphSchemaCatalog {
  const tagsByIdent = new Map<string, SnapshotTagSchema>();
  let nextId = 100;

  for (const slot of PUBLIC_TAG_SLOTS) {
    const spec = TAG_SPECS[slot];
    tagsByIdent.set(spec.defaultIdent, {
      entityId: nextId,
      uuid: `tag-uuid-${nextId}`,
      ident: spec.defaultIdent,
      title: spec.defaultName,
      extendsIdents: [],
      propertyIdents: [],
    });
    nextId += 1;
  }

  for (const tag of overrides?.tags ?? []) {
    tagsByIdent.set(tag.ident, tag);
  }

  const propertiesByIdent = new Map<string, SnapshotPropertySchema>();
  const uniqueTargets = getUniqueDefaultPropTargets(PUBLIC_PROP_SLOTS.map((s) => PROP_SPECS[s]));
  for (const target of uniqueTargets) {
    propertiesByIdent.set(target.ident, {
      entityId: nextId,
      uuid: `prop-uuid-${nextId}`,
      ident: target.ident,
      title: target.displayName,
      type: target.type,
      cardinality: target.cardinality,
      classes: [],
    });
    nextId += 1;
  }

  for (const prop of overrides?.properties ?? []) {
    propertiesByIdent.set(prop.ident, prop);
  }

  return { propertiesByIdent, tagsByIdent };
}

describe('graph-config serialization, parsing, and admissionRuleHash', () => {
  it('defaults all 3 tags, per-source tags, and 16 props to enabled with defaultKey targets and v3 defaults', () => {
    const cfg = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(cfg.schemaVersion).toBe(3);
    expect('features' in cfg).toBe(false);
    expect(cfg.titleSanitization).toEqual({
      slashReplacement: '／',
      hashReplacement: '＃',
      preserveTaxonomyHierarchy: true,
    });
    expect(cfg.sources['readwise-reader']).toEqual({
      admission: {
        excludePureFeed: true,
        includeWithHighlights: true,
        includeWithDocumentNote: true,
        syncTags: [],
      },
      importRules: {
        includePureFeed: false,
      },
    });
    expect(cfg.sources.zotero).toEqual({
      admission: {
        includeWithHighlights: true,
        includeWithDocumentNote: true,
        syncTags: [],
        syncCollectionKeys: [],
      },
    });
    expect(cfg.bindings.propOptions).toEqual(DEFAULT_PROP_SLOT_OPTIONS);

    for (const slot of PUBLIC_TAG_SLOTS) {
      expect(cfg.bindings.tags[slot]).toEqual({ enabled: true, target: { mode: 'default' } });
    }
    for (const sourceId of SOURCE_IDS) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        expect(cfg.bindings.sourceTags[sourceId][slot]).toEqual({
          enabled: true,
          target: { mode: 'shared' },
        });
      }
    }
    for (const slot of PUBLIC_PROP_SLOTS) {
      expect(cfg.bindings.props[slot]).toEqual({
        enabled: true,
        target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
      });
    }
    expect(extractTagEnablement(cfg)).toEqual(createAllEnabledTagsMap());
    expect(extractPropEnablement(cfg)).toEqual(createAllEnabledPropsMap());
  });

  it('parses both JSON string and object payloads and strips unknown fields', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const tainted = {
      ...base,
      readwiseAccessToken: 'rw_secret_leak',
      zoteroApiKey: 'z_secret_leak',
      unknownTop: true,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          readwiseNote: { enabled: true, target: { mode: 'default' } },
        },
        multiClassDefaultTagIdents: {
          author: ':user.class/Person',
          unknownSlot: ':user.class/Unknown',
        },
      },
    };

    const fromObj = parseGraphSharedConfig(tainted);
    expect(fromObj.ok).toBe(true);
    if (fromObj.ok) {
      expect('readwiseAccessToken' in fromObj.value).toBe(false);
      expect('zoteroApiKey' in fromObj.value).toBe(false);
      expect('unknownTop' in fromObj.value).toBe(false);
      expect('readwiseNote' in fromObj.value.bindings.tags).toBe(false);
      expect(fromObj.value.bindings.multiClassDefaultTagIdents).toEqual({
        author: ':user.class/Person',
      });
    }

    const fromJson = parseGraphSharedConfig(JSON.stringify(tainted));
    expect(fromJson.ok).toBe(true);
    if (fromObj.ok && fromJson.ok) {
      expect(fromJson.value).toEqual(fromObj.value);
    }
  });

  it('rejects malformed payloads and unsupported schemaVersion including v2', () => {
    expect(parseGraphSharedConfig('{bad json').ok).toBe(false);
    expect(parseGraphSharedConfig(null).ok).toBe(false);
    expect(parseGraphSharedConfig([]).ok).toBe(false);

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const v2Res = parseGraphSharedConfig({ ...base, schemaVersion: 2 });
    expect(v2Res).toEqual({ ok: false, error: 'Unsupported schemaVersion: 2' });
    expect(parseGraphSharedConfig({ ...base, schemaVersion: 1 }).ok).toBe(false);
    expect(parseGraphSharedConfig({ ...base, schemaVersion: 4 }).ok).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          ...base.sources,
          'readwise-reader': {
            ...base.sources['readwise-reader'],
            admission: {
              ...base.sources['readwise-reader'].admission,
              syncTags: [123],
            },
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          ...base.sources,
          zotero: {
            admission: {
              ...base.sources.zotero.admission,
              syncCollectionKeys: [123],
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
          props: {
            ...base.bindings.props,
            title: { enabled: 'yes', target: { mode: 'default', defaultKey: 'title' } },
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('never leaks secrets when serializing GraphSharedConfigV3', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const tainted = {
      ...base,
      readwiseAccessToken: 'rw_super_secret_token_999',
      zoteroApiKey: 'z_super_secret_key_999',
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: {
            enabled: false,
            target: { mode: 'default', secretKey: 'rw_super_secret_token_999' },
          },
        },
        sourceTags: {
          ...base.bindings.sourceTags,
          zotero: {
            ...base.bindings.sourceTags.zotero,
            reference: {
              enabled: true,
              target: { mode: 'shared', secretKey: 'z_super_secret_key_999' },
            },
          },
        },
      },
    } as unknown as GraphSharedConfigV3;

    const serialized = serializeGraphSharedConfig(tainted);
    expect(serialized).not.toContain('rw_super_secret_token_999');
    expect(serialized).not.toContain('z_super_secret_key_999');
    expect(serialized).not.toContain('readwiseAccessToken');
    expect(serialized).not.toContain('zoteroApiKey');

    const reparsed = parseGraphSharedConfig(serialized);
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      expect(reparsed.value.bindings.tags.reference.enabled).toBe(false);
    }
  });

  it('computes source-scoped admissionRuleHash for readwise-reader and zotero', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const makeRw = (
      syncTags: string[],
      includeWithHighlights = true,
      includeWithDocumentNote = true,
      excludePureFeed = true,
    ): GraphSharedConfigV3 => ({
      ...base,
      sources: {
        ...base.sources,
        'readwise-reader': {
          ...base.sources['readwise-reader'],
          admission: {
            excludePureFeed,
            includeWithHighlights,
            includeWithDocumentNote,
            syncTags,
          },
        },
      },
    });

    const rw1 = computeAdmissionRuleHash('readwise-reader', makeRw(['AI', 'Reading', 'to-read']));
    const rw2 = computeAdmissionRuleHash(
      'readwise-reader',
      makeRw([' to-read ', 'reading', 'ai', 'AI', '   ']),
    );
    expect(rw1).toBe(rw2);
    expect(rw1).toMatch(/^v1:[0-9a-f]{16}$/);
    expect(computeAdmissionRuleHash('readwise-reader', makeRw(['AI', 'Reading', 'to-read'], false))).not.toBe(rw1);
    expect(computeAdmissionRuleHash('readwise-reader', makeRw(['AI', 'Reading', 'to-read'], true, false))).not.toBe(rw1);
    expect(computeAdmissionRuleHash('readwise-reader', makeRw(['AI', 'Reading', 'to-read'], true, true, false))).not.toBe(rw1);

    const makeZotero = (
      syncTags: string[],
      syncCollectionKeys: string[] = [],
      includeWithHighlights = true,
      includeWithDocumentNote = true,
    ): GraphSharedConfigV3 => ({
      ...base,
      sources: {
        ...base.sources,
        zotero: {
          admission: {
            includeWithHighlights,
            includeWithDocumentNote,
            syncTags,
            syncCollectionKeys,
          },
        },
      },
    });

    const z1 = computeAdmissionRuleHash('zotero', makeZotero(['AI', 'Paper'], ['COL2', 'COL1']));
    const z2 = computeAdmissionRuleHash(
      'zotero',
      makeZotero([' Paper ', 'AI', 'AI', ''], [' COL1 ', 'COL2', 'COL1']),
    );
    const zLower = computeAdmissionRuleHash(
      'zotero',
      makeZotero(['ai', 'Paper'], ['COL1', 'COL2']),
    );
    expect(z1).toBe(z2);
    expect(z1).not.toBe(zLower);
  });

  it('defaults omitted importRules, preserveTaxonomyHierarchy, and propOptions when parsing v3', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const stripped = {
      schemaVersion: 3,
      updatedAt: base.updatedAt,
      titleSanitization: {
        slashReplacement: '/',
        hashReplacement: '＃',
      },
      sources: {
        'readwise-reader': {
          admission: base.sources['readwise-reader'].admission,
        },
        zotero: base.sources.zotero,
      },
      bindings: {
        tags: base.bindings.tags,
        props: base.bindings.props,
      },
    };
    expect(parseGraphSharedConfig(stripped).ok).toBe(false);

    const validStripped = {
      ...stripped,
      titleSanitization: {
        slashReplacement: '_',
        hashReplacement: '-',
      },
    };
    const parsed = parseGraphSharedConfig(validStripped);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.titleSanitization.preserveTaxonomyHierarchy).toBe(true);
      expect(parsed.value.sources['readwise-reader'].importRules).toEqual({
        includePureFeed: false,
      });
      expect(parsed.value.bindings.multiClassDefaultTagIdents).toEqual({});
      expect(parsed.value.bindings.propOptions).toEqual(DEFAULT_PROP_SLOT_OPTIONS);
    }
  });

  it('validates titleSanitization replacements cleanly', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(base.titleSanitization).toEqual(DEFAULT_TITLE_SANITIZATION);
    expect(isValidTitleReplacement('')).toBe(true);
    expect(isValidTitleReplacement('-')).toBe(true);
    expect(isValidTitleReplacement('_')).toBe(true);
    expect(isValidTitleReplacement('／')).toBe(true);
    expect(isValidTitleReplacement('＃')).toBe(true);
    expect(isValidTitleReplacement('/')).toBe(false);
    expect(isValidTitleReplacement('#')).toBe(false);
    expect(isValidTitleReplacement('[')).toBe(false);
    expect(isValidTitleReplacement(']')).toBe(false);
    expect(isValidTitleReplacement('\n')).toBe(false);
    expect(isValidTitleReplacement('\r')).toBe(false);
  });
});

describe('local-config defaults, parsing, and graphKey derivation', () => {
  it('defaults both sources to disconnected with autoSyncEnabled false', () => {
    const state = createDefaultGraphLocalState();
    expect(state.sources['readwise-reader'].enabled).toBe(false);
    expect(state.sources['readwise-reader'].autoSyncEnabled).toBe(false);
    expect(state.sources['readwise-reader'].pollIntervalMinutes).toBe(
      DEFAULT_POLL_INTERVAL_MINUTES,
    );
    expect(state.sources['readwise-reader'].startupDelaySeconds).toBe(
      DEFAULT_STARTUP_DELAY_SECONDS,
    );
    expect(state.sources['readwise-reader'].cursor.kind).toBe('readwise-reader');

    expect(state.sources.zotero.enabled).toBe(false);
    expect(state.sources.zotero.autoSyncEnabled).toBe(false);
    expect(state.sources.zotero.keyInfo).toBeNull();
    expect(state.sources.zotero.cursor).toEqual({
      kind: 'zotero',
      userId: null,
      lastLibraryVersion: null,
      lastAdmissionRuleHash: null,
      pendingRetryDocIds: [],
      lastSuccessAt: null,
    });
  });

  it('rejects non-v2 payloads and safely parses malformed fields', () => {
    expect(parseLocalPluginSettings(null)).toEqual({ version: 2, byConfigPageUuid: {} });
    expect(parseLocalPluginSettings({ byGraphKey: {} })).toEqual({
      version: 2,
      byConfigPageUuid: {},
    });

    const parsed = parseLocalPluginSettings({
      version: 2,
      byConfigPageUuid: {
        'uuid-main': {
          sources: {
            'readwise-reader': {
              accessToken: 'tok_123',
              connected: true,
              pollIntervalMinutes: 1,
              startupDelaySeconds: -10,
              cursor: {
                lastUpdatedAfter: '2026-12-05T00:00:00Z',
                pendingRetryDocIds: ['d1', 'd2', 'd1', ''],
              },
            },
            zotero: {
              apiKey: 'z_tok',
              keyInfo: {
                userId: '99',
                username: null,
                libraryRead: true,
                notesRead: 'nope',
              },
              cursor: {
                userId: '99',
                lastLibraryVersion: 12.5,
              },
            },
          },
        },
        '': {},
        'bad-entry': 'not-an-object',
      },
    });

    expect(Object.keys(parsed.byConfigPageUuid)).toEqual(['uuid-main']);
    const rw = parsed.byConfigPageUuid['uuid-main']?.sources['readwise-reader'];
    expect(rw?.pollIntervalMinutes).toBe(MIN_POLL_INTERVAL_MINUTES);
    expect(rw?.startupDelaySeconds).toBe(0);
    expect(rw?.cursor.kind).toBe('readwise-reader');
    expect(rw?.cursor.pendingRetryDocIds).toEqual(['d1', 'd2']);

    const zot = parsed.byConfigPageUuid['uuid-main']?.sources.zotero;
    expect(zot?.keyInfo).toEqual({
      userId: '99',
      username: null,
      libraryRead: true,
      notesRead: false,
    });
    expect(zot?.cursor.lastLibraryVersion).toBeNull();
    expect(zot?.cursor.userId).toBe('99');
  });

  it('derives graphKey using url -> path -> name fallback', () => {
    expect(
      deriveGraphKey({
        url: 'logseq_db_folio test',
        path: 'C:/graphs/folio',
        name: 'folio',
      }),
    ).toBe('logseq_db_folio test');
    expect(deriveGraphKey({ url: '', path: 'C:/graphs/folio', name: 'folio' })).toBe(
      'C:/graphs/folio',
    );
    expect(deriveGraphKey({ name: 'folio' })).toBe('folio');
    expect(deriveGraphKey({})).toBeNull();
    expect(deriveGraphKey(null)).toBeNull();
  });
});

describe('validateAndResolveConfig', () => {
  it('allows pending default slots before init, resolves defaultKey, and requires enabled slots post-init', () => {
    const emptyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    };
    const config = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const preInit = validateAndResolveConfig(config, emptyCatalog, { allowPendingDefaults: true });
    expect(preInit.ok).toBe(true);
    if (preInit.ok) {
      expect(preInit.resolved.tags.reference.enabled).toBe(true);
      const rwTags = preInit.resolved.props.readwiseTags;
      const zotTags = preInit.resolved.props.zoteroTags;
      expect(rwTags.enabled && rwTags.mode === 'default' && rwTags.defaultKey).toBe('tags');
      expect(zotTags.enabled && zotTags.mode === 'default' && zotTags.defaultKey).toBe('tags');
      expect(rwTags.enabled && rwTags.ident).toBe(':plugin.property.logseq-folio/tags');
      expect(zotTags.enabled && zotTags.ident).toBe(':plugin.property.logseq-folio/tags');
      expect(preInit.resolved.nodeBindings.author?.defaultNewTagIdent).toBeNull();
      expect(preInit.resolved.nodeBindings.zoteroCollections?.defaultNewTagIdent).toBeNull();
    }

    const postInit = validateAndResolveConfig(config, emptyCatalog, {
      allowPendingDefaults: false,
    });
    expect(postInit.ok).toBe(false);
    if (!postInit.ok) {
      expect(postInit.issues.some((i) => i.code === 'MISSING_TAG')).toBe(true);
      expect(postInit.issues.some((i) => i.code === 'MISSING_PROPERTY')).toBe(true);
      expect(postInit.issues.some((i) => i.slot === 'readwiseTags')).toBe(true);
      expect(postInit.issues.some((i) => i.slot === 'zoteroCollections')).toBe(true);
    }
  });

  it('rejects incompatible defaultKey type/cardinality and allows compatible shared taxonomy defaultKey', () => {
    const emptyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    };
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const sharedTagsCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          zoteroCollections: {
            enabled: true,
            target: { mode: 'default', defaultKey: 'tags' },
          },
        },
      },
    };
    const sharedRes = validateAndResolveConfig(sharedTagsCfg, emptyCatalog, {
      allowPendingDefaults: true,
    });
    expect(sharedRes.ok).toBe(true);
    if (sharedRes.ok) {
      const col = sharedRes.resolved.props.zoteroCollections;
      expect(col.enabled && col.mode === 'default' && col.defaultKey).toBe('tags');
      expect(col.enabled && col.displayName).toBe('Tags');
      expect(col.enabled && col.ident).toBe(':plugin.property.logseq-folio/tags');
    }

    const badDefaultCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          zoteroCollections: {
            enabled: true,
            target: { mode: 'default', defaultKey: 'reader-url' },
          },
        },
      },
    };
    const badRes = validateAndResolveConfig(badDefaultCfg, emptyCatalog, {
      allowPendingDefaults: true,
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.issues.map((i) => i.code)).toEqual([
        'INCOMPATIBLE_PROPERTY_TYPE',
        'INCOMPATIBLE_PROPERTY_CARDINALITY',
      ]);
      expect(badRes.issues[0]?.slot).toBe('zoteroCollections');
    }
  });

  it('validates multiClassDefaultTagIdents independently for all 4 NodePropSlots even on the same property', () => {
    const catalog = createDefaultCatalog({
      tags: [
        {
          entityId: 701,
          uuid: 't-topic',
          ident: ':user.class/Topic',
          title: 'Topic',
          extendsIdents: [],
          propertyIdents: [],
        },
        {
          entityId: 702,
          uuid: 't-folder',
          ident: ':user.class/Folder',
          title: 'Folder',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      properties: [
        {
          entityId: 801,
          uuid: 'p-shared-tax',
          ident: ':user.property/taxonomy',
          title: 'Taxonomy',
          type: 'node',
          cardinality: 'many',
          classes: [':user.class/Topic', ':user.class/Folder'],
        },
      ],
    });

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const cfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          readwiseTags: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/taxonomy' },
          },
          zoteroTags: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/taxonomy' },
          },
          zoteroCollections: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/taxonomy' },
          },
        },
        multiClassDefaultTagIdents: {
          readwiseTags: ':user.class/Topic',
          zoteroTags: ':user.class/Topic',
          zoteroCollections: ':user.class/Folder',
        },
      },
    };

    const res = validateAndResolveConfig(cfg, catalog, { allowPendingDefaults: false });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolved.nodeBindings.readwiseTags?.defaultNewTagIdent).toBe(':user.class/Topic');
      expect(res.resolved.nodeBindings.zoteroTags?.defaultNewTagIdent).toBe(':user.class/Topic');
      expect(res.resolved.nodeBindings.zoteroCollections?.defaultNewTagIdent).toBe(
        ':user.class/Folder',
      );
    }

    const missingOne = validateAndResolveConfig(
      {
        ...cfg,
        bindings: {
          ...cfg.bindings,
          multiClassDefaultTagIdents: {
            readwiseTags: ':user.class/Topic',
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(missingOne.ok).toBe(false);
    if (!missingOne.ok) {
      expect(missingOne.issues.map((i) => i.slot)).toEqual(['zoteroTags', 'zoteroCollections']);
    }
  });

  it('skips validation for disabled tags and properties and allows zero enabled slots on empty catalog', () => {
    const emptyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    };
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const tags = { ...base.bindings.tags };
    for (const slot of PUBLIC_TAG_SLOTS) {
      tags[slot] = { enabled: false, target: { mode: 'default' } };
    }
    const props = { ...base.bindings.props };
    for (const slot of PUBLIC_PROP_SLOTS) {
      props[slot] = {
        enabled: false,
        target: { mode: 'default', defaultKey: PROP_SPECS[slot].defaultKey },
      };
    }

    const res = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          tags,
          props,
        },
      },
      emptyCatalog,
      { allowPendingDefaults: false },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.warnings).toEqual([]);
      expect(res.resolved.nodeBindings).toEqual({});
    }
  });

  it('expands subclasses and ignores builtin Page class when computing business tags', () => {
    const catalog = createDefaultCatalog({
      tags: [
        {
          entityId: 701,
          uuid: 't-person',
          ident: ':user.class/Person',
          title: 'Person',
          extendsIdents: [],
          propertyIdents: [],
        },
        {
          entityId: 702,
          uuid: 't-academic',
          ident: ':user.class/Academic',
          title: 'Academic',
          extendsIdents: [':user.class/Person'],
          propertyIdents: [],
        },
      ],
      properties: [
        {
          entityId: 801,
          uuid: 'p-author',
          ident: ':user.property/author-person',
          title: 'Author',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person'],
        },
      ],
    });

    const expanded = expandTagSubclasses([':user.class/Person'], catalog);
    expect(Array.from(expanded).sort()).toEqual([':user.class/Academic', ':user.class/Person']);

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const res = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/author-person' },
            },
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolved.nodeBindings.author?.allowedBusinessTagIdents).toEqual([
        ':user.class/Person',
      ]);
      expect(res.resolved.nodeBindings.author?.defaultNewTagIdent).toBe(':user.class/Person');
      expect(
        res.resolved.nodeBindings.author?.effectiveAllowedTagIdents.has(':user.class/Academic'),
      ).toBe(true);
    }
  });

  it('validates 500 properties and 200 tags in under 15ms', () => {
    const extraTags: SnapshotTagSchema[] = [];
    for (let i = 0; i < 200; i += 1) {
      extraTags.push({
        entityId: 1000 + i,
        uuid: `bench-tag-${i}`,
        ident: `:user.class/BenchTag${i}`,
        title: `Bench Tag ${i}`,
        extendsIdents: i > 0 ? [`:user.class/BenchTag${Math.floor((i - 1) / 3)}`] : [],
        propertyIdents: [],
      });
    }

    const extraProps: SnapshotPropertySchema[] = [];
    for (let i = 0; i < 500; i += 1) {
      extraProps.push({
        entityId: 2000 + i,
        uuid: `bench-prop-${i}`,
        ident: `:user.property/bench-prop-${i}`,
        title: `Bench Prop ${i}`,
        type: i % 5 === 0 ? 'node' : 'default',
        cardinality: i % 5 === 0 ? 'many' : 'one',
        classes: i === 0 ? [':user.class/BenchTag0', ':user.class/BenchTag1'] : [],
      });
    }

    const catalog = createDefaultCatalog({ tags: extraTags, properties: extraProps });
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const cfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          author: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/bench-prop-0' },
          },
        },
        multiClassDefaultTagIdents: {
          author: ':user.class/BenchTag0',
        },
      },
    };

    const start = performance.now();
    const res = validateAndResolveConfig(cfg, catalog, { allowPendingDefaults: false });
    const elapsedMs = performance.now() - start;

    expect(res.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(15);
    if (res.ok) {
      expect(res.resolved.nodeBindings.author?.effectiveAllowedTagIdents.size).toBe(200);
    }
  });

  it('detects pending default property and tag name conflicts before any write and clears them when bound or disabled', () => {
    const emptyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          ':user.property/user-title',
          {
            entityId: 301,
            uuid: 'u-title',
            ident: ':user.property/user-title',
            title: 'Title',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
        [
          ':user.property/user-author',
          {
            entityId: 302,
            uuid: 'u-author',
            ident: ':user.property/user-author',
            title: 'author',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
      ]),
      tagsByIdent: new Map<string, SnapshotTagSchema>([
        [
          ':user.class/user-ref',
          {
            entityId: 401,
            uuid: 'u-ref',
            ident: ':user.class/user-ref',
            title: 'Reference',
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      ]),
    };

    const base = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    const failed = validateAndResolveConfig(base, emptyCatalog, { allowPendingDefaults: true });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.issues).toContainEqual({
        code: 'DEFAULT_TAG_NAME_CONFLICT',
        slot: 'reference',
        ident: ':plugin.class.logseq-folio/Reference',
        displayName: 'Reference',
        conflictingIdent: ':user.class/user-ref',
        conflictingTitle: 'Reference',
      });
      expect(failed.issues).toContainEqual({
        code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
        slot: 'title',
        ident: ':plugin.property.logseq-folio/title',
        displayName: 'Title',
        conflictingIdent: ':user.property/user-title',
        conflictingTitle: 'Title',
        compatible: true,
        actualType: 'default',
        actualCardinality: 'one',
        expectedType: 'default',
        expectedCardinality: 'one',
      });
      expect(failed.issues).toContainEqual({
        code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
        slot: 'author',
        ident: ':plugin.property.logseq-folio/author',
        displayName: 'Author',
        conflictingIdent: ':user.property/user-author',
        conflictingTitle: 'author',
        compatible: false,
        actualType: 'default',
        actualCardinality: 'one',
        expectedType: 'node',
        expectedCardinality: 'many',
      });
    }

    const resolvedCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/user-ref' } },
        },
        props: {
          ...base.bindings.props,
          title: { enabled: true, target: { mode: 'existing', ident: ':user.property/user-title' } },
          author: { ...base.bindings.props.author, enabled: false },
        },
      },
    };
    const passed = validateAndResolveConfig(resolvedCfg, emptyCatalog, {
      allowPendingDefaults: true,
    });
    expect(passed.ok).toBe(true);
  });

  it('ignores Logseq built-in properties and classes, blocks binding internal props, prefers compatible matches, and handles shared/sibling defaults', () => {
    const catalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          ':tags',
          {
            entityId: 23,
            uuid: 'builtin-tags',
            ident: ':tags',
            title: 'Tags',
            type: 'class',
            cardinality: 'many',
            builtIn: true,
            classes: [],
          },
        ],
        [
          ':plugin.property.logseq-folio/container-role',
          {
            entityId: 100,
            uuid: 'internal-title',
            ident: ':plugin.property.logseq-folio/container-role',
            title: 'Title',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
        [
          ':user.property/bad-source-url',
          {
            entityId: 200,
            uuid: 'bad-url',
            ident: ':user.property/bad-source-url',
            title: 'source-url',
            type: 'default',
            cardinality: 'one',
            classes: [],
          },
        ],
        [
          ':user.property/good-source-url',
          {
            entityId: 250,
            uuid: 'good-url',
            ident: ':user.property/good-source-url',
            title: 'Source URL',
            type: 'url',
            cardinality: 'one',
            classes: [],
          },
        ],
        [
          ':user.property/user-tags',
          {
            entityId: 300,
            uuid: 'user-tags',
            ident: ':user.property/user-tags',
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
      ]),
      tagsByIdent: new Map<string, SnapshotTagSchema>([
        [
          ':logseq.class/Page',
          {
            entityId: 4,
            uuid: 'builtin-page',
            ident: ':logseq.class/Page',
            title: 'Reference',
            builtIn: true,
            extendsIdents: [],
            propertyIdents: [],
          },
        ],
      ]),
    };

    const base = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    const failed = validateAndResolveConfig(base, catalog, { allowPendingDefaults: true });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.issues.some((i) => i.code === 'DEFAULT_TAG_NAME_CONFLICT')).toBe(false);
      expect(failed.issues).toContainEqual(
        expect.objectContaining({
          code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
          slot: 'title',
          conflictingIdent: ':plugin.property.logseq-folio/container-role',
          compatible: false,
        }),
      );
      expect(failed.issues).toContainEqual(
        expect.objectContaining({
          code: 'DEFAULT_PROPERTY_NAME_CONFLICT',
          slot: 'sourceUrl',
          conflictingIdent: ':user.property/good-source-url',
          compatible: true,
        }),
      );
      expect(
        failed.issues.filter(
          (i) => i.code === 'DEFAULT_PROPERTY_NAME_CONFLICT' && i.conflictingIdent === ':tags',
        ),
      ).toHaveLength(0);
      expect(
        failed.issues.filter(
          (i) =>
            i.code === 'DEFAULT_PROPERTY_NAME_CONFLICT' &&
            i.conflictingIdent === ':user.property/user-tags',
        ),
      ).toHaveLength(2);
    }

    const bindOnlyReadwiseTags: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          readwiseTags: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/user-tags' },
          },
        },
      },
    };
    const partialRes = validateAndResolveConfig(bindOnlyReadwiseTags, catalog, {
      allowPendingDefaults: true,
    });
    expect(partialRes.ok).toBe(false);
    if (!partialRes.ok) {
      const zoteroTagsIssues = partialRes.issues.filter(
        (i) => i.code === 'DEFAULT_PROPERTY_NAME_CONFLICT' && i.slot === 'zoteroTags',
      );
      expect(zoteroTagsIssues).toHaveLength(1);
    }

    const onlyBuiltInCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          ':tags',
          {
            entityId: 23,
            uuid: 'builtin-tags',
            ident: ':tags',
            title: 'Tags',
            type: 'class',
            cardinality: 'many',
            builtIn: true,
            classes: [],
          },
        ],
      ]),
      tagsByIdent: new Map(),
    };
    const cleanBuiltIn = validateAndResolveConfig(base, onlyBuiltInCatalog, {
      allowPendingDefaults: true,
    });
    expect(cleanBuiltIn.ok).toBe(true);

    const siblingResolvedCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          ':plugin.property.logseq-folio/custom-shared-tags',
          {
            entityId: 500,
            uuid: 'sibling-tags',
            ident: ':plugin.property.logseq-folio/custom-shared-tags',
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
      ]),
      tagsByIdent: new Map(),
    };
    const siblingCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          readwiseTags: {
            enabled: true,
            target: {
              mode: 'default',
              defaultKey: 'tags',
              resolvedIdent: ':plugin.property.logseq-folio/custom-shared-tags',
            },
          },
        },
      },
    };
    const siblingRes = validateAndResolveConfig(siblingCfg, siblingResolvedCatalog, {
      allowPendingDefaults: true,
    });
    expect(siblingRes.ok).toBe(true);

    const strictRes = validateAndResolveConfig(base, catalog, { allowPendingDefaults: false });
    expect(strictRes.ok).toBe(false);
    if (!strictRes.ok) {
      expect(
        strictRes.issues.some(
          (i) =>
            i.code === 'DEFAULT_PROPERTY_NAME_CONFLICT' || i.code === 'DEFAULT_TAG_NAME_CONFLICT',
        ),
      ).toBe(false);
    }
  });

  it('isolates validation and resolved bindings across shared, source_only, and source_effective scopes', () => {
    const fullCatalog = createDefaultCatalog();
    const sharedOnlyProps = new Map(fullCatalog.propertiesByIdent);
    for (const slot of [...SOURCE_PROP_SLOTS['readwise-reader'], ...SOURCE_PROP_SLOTS.zotero]) {
      sharedOnlyProps.delete(DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident);
    }
    const sharedOnlyCatalog: GraphSchemaCatalog = {
      tagsByIdent: new Map(fullCatalog.tagsByIdent),
      propertiesByIdent: sharedOnlyProps,
    };

    const base = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
    const sharedRes = validateAndResolveConfig(base, sharedOnlyCatalog, {
      scope: { kind: 'shared' },
      allowPendingDefaults: false,
    });
    expect(sharedRes.ok).toBe(true);
    if (sharedRes.ok) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        expect(sharedRes.resolved.tags[slot].enabled).toBe(true);
      }
      for (const slot of SHARED_PROP_SLOTS) {
        expect(sharedRes.resolved.props[slot].enabled).toBe(true);
      }
      for (const slot of [...SOURCE_PROP_SLOTS['readwise-reader'], ...SOURCE_PROP_SLOTS.zotero]) {
        expect(sharedRes.resolved.props[slot]).toEqual({ slot, enabled: false });
      }
      expect(Object.keys(sharedRes.resolved.nodeBindings)).toEqual(['author']);
    }

    const zoteroOnlyCatalog: GraphSchemaCatalog = {
      tagsByIdent: new Map(fullCatalog.tagsByIdent),
      propertiesByIdent: new Map<string, SnapshotPropertySchema>(
        getUniqueDefaultPropTargets(SOURCE_PROP_SLOTS.zotero.map((slot) => PROP_SPECS[slot])).map(
          (target, idx) => [
            target.ident,
            {
              entityId: 900 + idx,
              uuid: `zot-prop-${idx}`,
              ident: target.ident,
              title: target.displayName,
              type: target.type,
              cardinality: target.cardinality,
              classes: [],
            },
          ],
        ),
      ),
    };

    const badSharedTitleCfg: GraphSharedConfigV3 = {
      ...base,
      titleSanitization: {
        slashReplacement: '/',
        hashReplacement: '#',
        preserveTaxonomyHierarchy: true,
      },
    };
    const zoteroOnlyRes = validateAndResolveConfig(badSharedTitleCfg, zoteroOnlyCatalog, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: false,
    });
    expect(zoteroOnlyRes.ok).toBe(true);
    if (zoteroOnlyRes.ok) {
      for (const slot of PUBLIC_TAG_SLOTS) {
        expect(zoteroOnlyRes.resolved.tags[slot]).toMatchObject({
          slot,
          enabled: true,
          mode: 'shared',
          existsInGraph: true,
          ident: TAG_SPECS[slot].defaultIdent,
        });
      }
      for (const slot of [...SHARED_PROP_SLOTS, ...SOURCE_PROP_SLOTS['readwise-reader']]) {
        expect(zoteroOnlyRes.resolved.props[slot]).toEqual({ slot, enabled: false });
      }
      for (const slot of SOURCE_PROP_SLOTS.zotero) {
        expect(zoteroOnlyRes.resolved.props[slot].enabled).toBe(true);
      }
      expect(Object.keys(zoteroOnlyRes.resolved.nodeBindings).sort()).toEqual([
        'zoteroCollections',
        'zoteroTags',
      ]);
    }

    const sharedPlusZoteroCatalog: GraphSchemaCatalog = {
      tagsByIdent: new Map(sharedOnlyCatalog.tagsByIdent),
      propertiesByIdent: new Map([
        ...sharedOnlyCatalog.propertiesByIdent,
        ...zoteroOnlyCatalog.propertiesByIdent,
      ]),
    };

    const zoteroEffective = validateAndResolveConfig(base, sharedPlusZoteroCatalog, {
      scope: { kind: 'source_effective', sourceId: 'zotero' },
      allowPendingDefaults: false,
    });
    expect(zoteroEffective.ok).toBe(true);
    if (zoteroEffective.ok) {
      expect(zoteroEffective.resolved.props.readerUrl).toEqual({
        slot: 'readerUrl',
        enabled: false,
      });
      expect(zoteroEffective.resolved.props.readwiseTags).toEqual({
        slot: 'readwiseTags',
        enabled: false,
      });
      expect(zoteroEffective.resolved.props.zoteroUrl.enabled).toBe(true);
      expect(zoteroEffective.resolved.props.title.enabled).toBe(true);
    }

    const readwiseEffective = validateAndResolveConfig(base, sharedPlusZoteroCatalog, {
      scope: { kind: 'source_effective', sourceId: 'readwise-reader' },
      allowPendingDefaults: false,
    });
    expect(readwiseEffective.ok).toBe(false);
    if (!readwiseEffective.ok) {
      expect(readwiseEffective.issues).toEqual([
        {
          code: 'MISSING_PROPERTY',
          slot: 'readerUrl',
          ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
        },
      ]);
    }
  });

  it('enforces allowedPendingDefaultPropSlots to prevent silent recreation of deleted properties', () => {
    const base = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
    const catalogWithOnlyCollections: GraphSchemaCatalog = {
      tagsByIdent: new Map(createDefaultCatalog().tagsByIdent),
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          DEFAULT_PROP_TARGETS.collections.ident,
          {
            entityId: 910,
            uuid: 'zot-col',
            ident: DEFAULT_PROP_TARGETS.collections.ident,
            title: 'Collections',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
      ]),
    };

    const blocked = validateAndResolveConfig(base, catalogWithOnlyCollections, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
      allowedPendingDefaultPropSlots: new Set(['zoteroUrl']),
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.issues).toEqual([
        {
          code: 'MISSING_PROPERTY',
          slot: 'zoteroTags',
          ident: DEFAULT_PROP_TARGETS.tags.ident,
        },
      ]);
    }

    const allowed = validateAndResolveConfig(base, catalogWithOnlyCollections, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
      allowedPendingDefaultPropSlots: new Set(['zoteroTags', 'zoteroUrl']),
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.resolved.props.zoteroTags.enabled && allowed.resolved.props.zoteroTags.existsInGraph).toBe(false);
      expect(allowed.resolved.props.zoteroUrl.enabled && allowed.resolved.props.zoteroUrl.existsInGraph).toBe(false);
      expect(allowed.resolved.props.zoteroCollections.enabled && allowed.resolved.props.zoteroCollections.existsInGraph).toBe(true);
    }

    const disallowAll = validateAndResolveConfig(base, catalogWithOnlyCollections, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
      allowedPendingDefaultPropSlots: new Set(),
    });
    expect(disallowAll.ok).toBe(false);
    if (!disallowAll.ok) {
      expect(disallowAll.issues.map((issue) => issue.slot)).toEqual(['zoteroTags', 'zoteroUrl']);
    }

    const strictIgnoresAllowedSet = validateAndResolveConfig(base, catalogWithOnlyCollections, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: false,
      allowedPendingDefaultPropSlots: new Set(['zoteroTags', 'zoteroUrl']),
    });
    expect(strictIgnoresAllowedSet.ok).toBe(false);
    if (!strictIgnoresAllowedSet.ok) {
      expect(strictIgnoresAllowedSet.issues.map((issue) => issue.slot)).toEqual([
        'zoteroTags',
        'zoteroUrl',
      ]);
    }
  });

  it('reuses sibling resolvedIdent for shared default Tags even when sibling slot is disabled', () => {
    const base = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
    const customTagsIdent = ':plugin.property.logseq-folio/custom-shared-tags';
    const catalog: GraphSchemaCatalog = {
      tagsByIdent: new Map(createDefaultCatalog().tagsByIdent),
      propertiesByIdent: new Map<string, SnapshotPropertySchema>([
        [
          customTagsIdent,
          {
            entityId: 950,
            uuid: 'p-custom-tags',
            ident: customTagsIdent,
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
        [
          ':user.property/user-tags',
          {
            entityId: 951,
            uuid: 'p-user-tags',
            ident: ':user.property/user-tags',
            title: 'Tags',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
        [
          DEFAULT_PROP_TARGETS.collections.ident,
          {
            entityId: 952,
            uuid: 'p-col',
            ident: DEFAULT_PROP_TARGETS.collections.ident,
            title: 'Collections',
            type: 'node',
            cardinality: 'many',
            classes: [],
          },
        ],
        [
          DEFAULT_PROP_TARGETS['zotero-url'].ident,
          {
            entityId: 953,
            uuid: 'p-zurl',
            ident: DEFAULT_PROP_TARGETS['zotero-url'].ident,
            title: 'Zotero URL',
            type: 'url',
            cardinality: 'one',
            classes: [],
          },
        ],
      ]),
    };

    const disabledSiblingCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          readwiseTags: {
            enabled: false,
            target: {
              mode: 'default',
              defaultKey: 'tags',
              resolvedIdent: customTagsIdent,
            },
          },
          zoteroTags: {
            enabled: true,
            target: {
              mode: 'default',
              defaultKey: 'tags',
            },
          },
        },
      },
    };

    expect(resolveDefaultPropTargetIdent('zoteroTags', disabledSiblingCfg, catalog)).toBe(
      customTagsIdent,
    );
    expect(findPendingDefaultPropertyConflict('zoteroTags', disabledSiblingCfg, catalog)).toBeNull();

    const strictZotero = validateAndResolveConfig(disabledSiblingCfg, catalog, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: false,
    });
    expect(strictZotero.ok).toBe(true);
    if (strictZotero.ok) {
      const zt = strictZotero.resolved.props.zoteroTags;
      expect(zt.enabled && zt.ident).toBe(customTagsIdent);
      expect(zt.enabled && zt.existsInGraph).toBe(true);
    }

    const emptyCatalog: GraphSchemaCatalog = {
      tagsByIdent: new Map(),
      propertiesByIdent: new Map(),
    };
    expect(resolveDefaultPropTargetIdent('zoteroTags', disabledSiblingCfg, emptyCatalog)).toBe(
      DEFAULT_PROP_TARGETS.tags.ident,
    );
  });

  it('evaluates shared/source schema readiness and derives three-stage source lifecycle', () => {
    const base = createDefaultGraphConfig('2027-01-01T00:00:00.000Z');
    const baseCatalog = createDefaultCatalog();
    const sharedOnlyProps = new Map(baseCatalog.propertiesByIdent);
    for (const slot of [...SOURCE_PROP_SLOTS['readwise-reader'], ...SOURCE_PROP_SLOTS.zotero]) {
      sharedOnlyProps.delete(DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident);
    }
    const sharedOnlyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: sharedOnlyProps,
      tagsByIdent: new Map(baseCatalog.tagsByIdent),
    };

    expect(evaluateSharedSchemaReadiness(base, sharedOnlyCatalog)).toEqual({
      ready: true,
      hasUnconfigured: false,
      issues: [],
    });

    const missingRefTags = new Map(sharedOnlyCatalog.tagsByIdent);
    missingRefTags.delete(TAG_SPECS.reference.defaultIdent);
    const missingRefCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(sharedOnlyCatalog.propertiesByIdent),
      tagsByIdent: missingRefTags,
    };
    const sharedUnready = evaluateSharedSchemaReadiness(base, missingRefCatalog);
    expect(sharedUnready.ready).toBe(false);
    expect(sharedUnready.issues).toEqual([
      {
        code: 'MISSING_TAG',
        slot: 'reference',
        ident: TAG_SPECS.reference.defaultIdent,
      },
    ]);

    expect(evaluateSourceSchemaReadiness('zotero', null, sharedOnlyCatalog)).toEqual({
      status: 'unknown',
    });
    expect(evaluateSourceSchemaReadiness('zotero', base, null)).toEqual({
      status: 'unknown',
    });

    const zoteroUnready = evaluateSourceSchemaReadiness('zotero', base, sharedOnlyCatalog);
    expect(zoteroUnready.status).toBe('unready');
    if (zoteroUnready.status === 'unready') {
      expect(zoteroUnready.issues.map((issue) => issue.slot)).toEqual([
        'zoteroTags',
        'zoteroCollections',
        'zoteroUrl',
      ]);
    }

    const allZoteroDisabledCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          zoteroTags: { ...base.bindings.props.zoteroTags, enabled: false },
          zoteroCollections: { ...base.bindings.props.zoteroCollections, enabled: false },
          zoteroUrl: { ...base.bindings.props.zoteroUrl, enabled: false },
        },
      },
    };
    expect(evaluateSourceSchemaReadiness('zotero', allZoteroDisabledCfg, sharedOnlyCatalog)).toEqual({
      status: 'ready',
      warnings: [],
    });

    const fullCatalog = createDefaultCatalog();
    expect(evaluateSourceSchemaReadiness('readwise-reader', base, fullCatalog)).toEqual({
      status: 'ready',
      warnings: [],
    });

    const makeSnapshot = (
      graph: GraphLifecycleState,
      rwState: SourceLifecycleState,
      zoteroState: SourceLifecycleState,
      readiness: SourceSchemaReadinessMap,
    ) => ({
      graph,
      sources: {
        'readwise-reader': rwState,
        zotero: zoteroState,
      },
      sourceSchemaReadiness: readiness,
    });

    const readyGraph: GraphLifecycleState = {
      status: 'ready',
      graphKey: 'g1',
      configPageUuid: 'cfg-1',
    };
    const invalidGraph: GraphLifecycleState = {
      status: 'invalid_config',
      graphKey: 'g1',
      configPageUuid: 'cfg-1',
      error: {
        code: 'INVALID',
        descriptor: { kind: 'config_missing' },
        recoverable: true,
        occurredAt: '2027-01-01T00:00:00.000Z',
      },
    };
    const idleSource: SourceLifecycleState = {
      status: 'idle',
      nextPollAt: null,
      lastReport: null,
    };
    const disabledSource: SourceLifecycleState = {
      status: 'disconnected',
      reason: 'disabled',
      lastError: null,
    };
    const pausedSource: SourceLifecycleState = {
      status: 'disconnected',
      reason: 'shared_schema_paused',
      lastError: null,
    };

    expect(
      deriveSourceStage(
        makeSnapshot(readyGraph, idleSource, disabledSource, {
          'readwise-reader': { status: 'unknown' },
          zotero: { status: 'unready', hasUnconfigured: false, issues: [] },
        }),
        'readwise-reader',
      ),
    ).toBe('uninitialized');
    expect(
      deriveSourceStage(
        makeSnapshot(readyGraph, idleSource, disabledSource, {
          'readwise-reader': { status: 'unknown' },
          zotero: { status: 'unready', hasUnconfigured: false, issues: [] },
        }),
        'zotero',
      ),
    ).toBe('uninitialized');

    expect(
      deriveSourceStage(
        makeSnapshot(readyGraph, idleSource, disabledSource, {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        }),
        'readwise-reader',
      ),
    ).toBe('active');
    expect(
      deriveSourceStage(
        makeSnapshot(readyGraph, idleSource, disabledSource, {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        }),
        'zotero',
      ),
    ).toBe('disabled');
    expect(
      deriveSourceStage(
        makeSnapshot(invalidGraph, idleSource, pausedSource, {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        }),
        'readwise-reader',
      ),
    ).toBe('disabled');
    expect(
      deriveSourceStage(
        makeSnapshot(readyGraph, pausedSource, disabledSource, {
          'readwise-reader': { status: 'ready', warnings: [] },
          zotero: { status: 'ready', warnings: [] },
        }),
        'readwise-reader',
      ),
    ).toBe('disabled');
  });

  it('validates per-source tag overrides, shared-tag disabling, pending defaults, and conflicts', () => {
    const base = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
    const paperTag: SnapshotTagSchema = {
      entityId: 601,
      uuid: 't-paper',
      ident: ':user.class/Paper',
      title: 'Paper',
      extendsIdents: [],
      propertyIdents: [],
    };
    const zoteroRefConflictTag: SnapshotTagSchema = {
      entityId: 602,
      uuid: 't-zot-ref-conflict',
      ident: ':user.class/zotero-reference',
      title: 'ZoteroReference',
      extendsIdents: [],
      propertyIdents: [],
    };
    const rwRefTag: SnapshotTagSchema = {
      entityId: 603,
      uuid: 't-rw-ref',
      ident: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
      title: 'ReadwiseReference',
      extendsIdents: [],
      propertyIdents: [],
    };

    const fullCatalog = createDefaultCatalog({
      tags: [paperTag, zoteroRefConflictTag, rwRefTag],
    });

    expect(resolveSharedTagTargetIdent('reference', base)).toBe(TAG_SPECS.reference.defaultIdent);
    expect(
      resolveSharedTagTargetIdent('reference', {
        ...base,
        bindings: {
          ...base.bindings,
          tags: {
            ...base.bindings.tags,
            reference: {
              enabled: true,
              target: { mode: 'default', resolvedIdent: ':plugin.class.logseq-folio/RefCustom' },
            },
          },
        },
      }),
    ).toBe(':plugin.class.logseq-folio/RefCustom');
    expect(
      resolveSharedTagTargetIdent('reference', {
        ...base,
        bindings: {
          ...base.bindings,
          tags: {
            ...base.bindings.tags,
            reference: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.class/Paper' },
            },
          },
        },
      }),
    ).toBe(':user.class/Paper');

    const sharedDisabledCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
        },
      },
    };
    const blockedBySharedDisabled = validateAndResolveConfig(sharedDisabledCfg, fullCatalog, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
    });
    expect(blockedBySharedDisabled.ok).toBe(false);
    if (!blockedBySharedDisabled.ok) {
      expect(blockedBySharedDisabled.issues).toEqual([
        {
          code: 'SHARED_TAG_DISABLED',
          slot: 'reference',
          ident: TAG_SPECS.reference.defaultIdent,
        },
      ]);
    }
    const readinessSharedDisabled = evaluateSourceSchemaReadiness(
      'zotero',
      sharedDisabledCfg,
      fullCatalog,
    );
    expect(readinessSharedDisabled).toEqual({
      status: 'unready',
      hasUnconfigured: false,
      issues: [
        {
          code: 'SHARED_TAG_DISABLED',
          slot: 'reference',
          ident: TAG_SPECS.reference.defaultIdent,
        },
      ],
    });

    const sourceDisabledWhenSharedDisabled: GraphSharedConfigV3 = {
      ...sharedDisabledCfg,
      bindings: {
        ...sharedDisabledCfg.bindings,
        sourceTags: {
          ...sharedDisabledCfg.bindings.sourceTags,
          zotero: {
            ...sharedDisabledCfg.bindings.sourceTags.zotero,
            reference: { enabled: false, target: { mode: 'shared' } },
          },
        },
      },
    };
    const disabledSlotRes = validateAndResolveConfig(
      sourceDisabledWhenSharedDisabled,
      fullCatalog,
      {
        scope: { kind: 'source_only', sourceId: 'zotero' },
        allowPendingDefaults: false,
      },
    );
    expect(disabledSlotRes.ok).toBe(true);
    if (disabledSlotRes.ok) {
      expect(disabledSlotRes.resolved.tags.reference).toEqual({
        slot: 'reference',
        enabled: false,
      });
    }
    expect(
      evaluateSourceSchemaReadiness('zotero', sourceDisabledWhenSharedDisabled, fullCatalog),
    ).toEqual({ status: 'ready', warnings: [] });

    const overriddenWhenSharedDisabled: GraphSharedConfigV3 = {
      ...sharedDisabledCfg,
      bindings: {
        ...sharedDisabledCfg.bindings,
        sourceTags: {
          ...sharedDisabledCfg.bindings.sourceTags,
          zotero: {
            ...sharedDisabledCfg.bindings.sourceTags.zotero,
            reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
          },
        },
      },
    };
    const overriddenRes = validateAndResolveConfig(overriddenWhenSharedDisabled, fullCatalog, {
      scope: { kind: 'source_effective', sourceId: 'zotero' },
      allowPendingDefaults: false,
    });
    expect(overriddenRes.ok).toBe(true);
    if (overriddenRes.ok) {
      expect(overriddenRes.resolved.tags.reference).toEqual({
        slot: 'reference',
        enabled: true,
        ident: ':user.class/Paper',
        mode: 'existing',
        existsInGraph: true,
        entityId: 601,
        uuid: 't-paper',
        displayName: 'Paper',
      });
      expect(overriddenRes.resolved.tags.highlight).toMatchObject({
        slot: 'highlight',
        enabled: true,
        mode: 'shared',
        existsInGraph: true,
        ident: TAG_SPECS.highlight.defaultIdent,
      });
    }

    const zoteroDefaultCfg: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        sourceTags: {
          ...base.bindings.sourceTags,
          zotero: {
            reference: { enabled: true, target: { mode: 'default' } },
            documentNote: { enabled: true, target: { mode: 'default' } },
            highlight: { enabled: true, target: { mode: 'shared' } },
          },
        },
      },
    };
    expect(
      findPendingDefaultSourceTagConflict('zotero', 'reference', zoteroDefaultCfg, fullCatalog),
    ).toEqual({
      code: 'DEFAULT_TAG_NAME_CONFLICT',
      slot: 'reference',
      ident: SOURCE_TAG_SPECS.zotero.reference.defaultIdent,
      displayName: 'ZoteroReference',
      conflictingIdent: ':user.class/zotero-reference',
      conflictingTitle: 'ZoteroReference',
    });
    expect(
      findPendingDefaultSourceTagConflict('zotero', 'documentNote', zoteroDefaultCfg, fullCatalog),
    ).toBeNull();

    const conflictBlocked = validateAndResolveConfig(zoteroDefaultCfg, fullCatalog, {
      scope: { kind: 'source_only', sourceId: 'zotero' },
      allowPendingDefaults: true,
    });
    expect(conflictBlocked.ok).toBe(false);
    if (!conflictBlocked.ok) {
      expect(conflictBlocked.issues).toEqual([
        {
          code: 'DEFAULT_TAG_NAME_CONFLICT',
          slot: 'reference',
          ident: SOURCE_TAG_SPECS.zotero.reference.defaultIdent,
          displayName: 'ZoteroReference',
          conflictingIdent: ':user.class/zotero-reference',
          conflictingTitle: 'ZoteroReference',
        },
      ]);
    }

    const restrictedPending = validateAndResolveConfig(
      {
        ...zoteroDefaultCfg,
        bindings: {
          ...zoteroDefaultCfg.bindings,
          sourceTags: {
            ...zoteroDefaultCfg.bindings.sourceTags,
            zotero: {
              ...zoteroDefaultCfg.bindings.sourceTags.zotero,
              reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
            },
          },
        },
      },
      fullCatalog,
      {
        scope: { kind: 'source_only', sourceId: 'zotero' },
        allowPendingDefaults: true,
        allowedPendingDefaultTagSlots: new Set(),
      },
    );
    expect(restrictedPending.ok).toBe(false);
    if (!restrictedPending.ok) {
      expect(restrictedPending.issues).toEqual([
        {
          code: 'MISSING_TAG',
          slot: 'documentNote',
          ident: SOURCE_TAG_SPECS.zotero.documentNote.defaultIdent,
        },
      ]);
    }

    const allowedPending = validateAndResolveConfig(
      {
        ...zoteroDefaultCfg,
        bindings: {
          ...zoteroDefaultCfg.bindings,
          sourceTags: {
            ...zoteroDefaultCfg.bindings.sourceTags,
            zotero: {
              ...zoteroDefaultCfg.bindings.sourceTags.zotero,
              reference: { enabled: true, target: { mode: 'existing', ident: ':user.class/Paper' } },
            },
          },
        },
      },
      fullCatalog,
      {
        scope: { kind: 'source_only', sourceId: 'zotero' },
        allowPendingDefaults: true,
        allowedPendingDefaultTagSlots: new Set(['documentNote']),
      },
    );
    expect(allowedPending.ok).toBe(true);
    if (allowedPending.ok) {
      expect(allowedPending.resolved.tags.documentNote).toEqual({
        slot: 'documentNote',
        enabled: true,
        ident: SOURCE_TAG_SPECS.zotero.documentNote.defaultIdent,
        mode: 'default',
        existsInGraph: false,
        entityId: null,
        uuid: null,
        displayName: 'ZoteroDocumentNote',
      });
    }

    const missingSharedCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(fullCatalog.propertiesByIdent),
      tagsByIdent: new Map(),
    };
    const sourceOnlyMissingShared = validateAndResolveConfig(base, missingSharedCatalog, {
      scope: { kind: 'source_only', sourceId: 'readwise-reader' },
      allowPendingDefaults: true,
    });
    expect(sourceOnlyMissingShared.ok).toBe(false);
    if (!sourceOnlyMissingShared.ok) {
      expect(sourceOnlyMissingShared.issues.map((i) => i.code)).toEqual([
        'MISSING_TAG',
        'MISSING_TAG',
        'MISSING_TAG',
      ]);
    }

    const sourceEffectiveMissingShared = validateAndResolveConfig(base, missingSharedCatalog, {
      scope: { kind: 'source_effective', sourceId: 'readwise-reader' },
      allowPendingDefaults: true,
    });
    expect(sourceEffectiveMissingShared.ok).toBe(false);
    if (!sourceEffectiveMissingShared.ok) {
      expect(sourceEffectiveMissingShared.issues.map((i) => i.code)).toEqual([
        'MISSING_TAG',
        'MISSING_TAG',
        'MISSING_TAG',
      ]);
    }

    const rwDefaultResolved = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          sourceTags: {
            ...base.bindings.sourceTags,
            'readwise-reader': {
              ...base.bindings.sourceTags['readwise-reader'],
              reference: { enabled: true, target: { mode: 'default' } },
            },
          },
        },
      },
      fullCatalog,
      {
        scope: { kind: 'source_only', sourceId: 'readwise-reader' },
        allowPendingDefaults: false,
      },
    );
    expect(rwDefaultResolved.ok).toBe(true);
    if (rwDefaultResolved.ok) {
      expect(rwDefaultResolved.resolved.tags.reference).toEqual({
        slot: 'reference',
        enabled: true,
        ident: SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
        mode: 'default',
        existsInGraph: true,
        entityId: 603,
        uuid: 't-rw-ref',
        displayName: 'ReadwiseReference',
      });
    }
  });

  it('merges source tag drafts, preserves resolvedIdent, and computes pending/change helpers in config-actions', () => {
    const persisted = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
    const withResolvedSourceDefault: GraphSharedConfigV3 = {
      ...persisted,
      bindings: {
        ...persisted.bindings,
        sourceTags: {
          ...persisted.bindings.sourceTags,
          zotero: {
            ...persisted.bindings.sourceTags.zotero,
            reference: {
              enabled: true,
              target: { mode: 'default', resolvedIdent: ':plugin.class.logseq-folio/ZotRefCustom' },
            },
            highlight: {
              enabled: false,
              target: { mode: 'default' },
            },
          },
        },
      },
    };

    const nextSharedDraft: GraphSharedConfigV3 = {
      ...persisted,
      bindings: {
        ...persisted.bindings,
        tags: {
          ...persisted.bindings.tags,
          reference: { enabled: false, target: { mode: 'default' } },
        },
      },
    };
    const mergedShared = mergeSharedSchemaIntoConfig(withResolvedSourceDefault, nextSharedDraft);
    expect(mergedShared.bindings.tags.reference.enabled).toBe(false);
    expect(mergedShared.bindings.sourceTags).toEqual(withResolvedSourceDefault.bindings.sourceTags);

    const mergedSource = mergeSourceDraftIntoConfig(withResolvedSourceDefault, 'zotero', {
      schema: {
        tags: {
          reference: { enabled: true, target: { mode: 'default' } },
          documentNote: { enabled: true, target: { mode: 'default' } },
          highlight: { enabled: true, target: { mode: 'default' } },
        },
      },
    });
    expect(mergedSource.bindings.sourceTags.zotero.reference).toEqual({
      enabled: true,
      target: { mode: 'default', resolvedIdent: ':plugin.class.logseq-folio/ZotRefCustom' },
    });
    expect(mergedSource.bindings.sourceTags['readwise-reader']).toEqual(
      withResolvedSourceDefault.bindings.sourceTags['readwise-reader'],
    );

    const allowedPending = computeAllowedPendingDefaultTagSlots(
      withResolvedSourceDefault,
      mergedSource,
      'zotero',
    );
    expect(Array.from(allowedPending).sort()).toEqual(['documentNote', 'highlight']);

    expect(hasSourceTagBindingChanges(withResolvedSourceDefault, mergedSource, 'zotero')).toBe(true);
    expect(
      hasSourceTagBindingChanges(withResolvedSourceDefault, mergedSource, 'readwise-reader'),
    ).toBe(false);
    expect(hasSourceSchemaBindingChanges(withResolvedSourceDefault, mergedSource, 'zotero')).toBe(
      true,
    );
    expect(hasSourceSharedConfigChanges(withResolvedSourceDefault, mergedSource, 'zotero')).toBe(
      true,
    );

    const unchanged = mergeSourceDraftIntoConfig(withResolvedSourceDefault, 'zotero', {
      schema: {
        tags: {
          reference: { enabled: true, target: { mode: 'default' } },
        },
      },
    });
    expect(hasSourceTagBindingChanges(withResolvedSourceDefault, unchanged, 'zotero')).toBe(false);
    expect(hasSourceSchemaBindingChanges(withResolvedSourceDefault, unchanged, 'zotero')).toBe(
      false,
    );
    expect(hasSourceSharedConfigChanges(withResolvedSourceDefault, unchanged, 'zotero')).toBe(
      false,
    );
  });

  it('tracks unconfigured JSON slots separately from configured invalid slots and supports coexistence', () => {
    const base = createDefaultGraphConfig('2027-01-02T00:00:00.000Z');
    const raw = JSON.parse(serializeGraphSharedConfig(base)) as {
      bindings: {
        tags: Record<string, unknown>;
        props: Record<string, unknown>;
        sourceTags?: Record<string, unknown>;
      };
    };
    delete raw.bindings.props.folioSources;
    delete raw.bindings.sourceTags;

    const parsed = parseGraphSharedConfig(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }

    expect(parsed.value.unconfiguredSlots).toEqual({
      tags: [],
      props: ['folioSources'],
      sourceTags: {
        'readwise-reader': ['reference', 'documentNote', 'highlight'],
        zotero: ['reference', 'documentNote', 'highlight'],
      },
    });

    const reserialized = JSON.parse(serializeGraphSharedConfig(parsed.value)) as {
      bindings: {
        props: Record<string, unknown>;
        sourceTags?: Record<string, unknown>;
      };
    };
    expect('folioSources' in reserialized.bindings.props).toBe(false);
    expect('sourceTags' in reserialized.bindings).toBe(false);

    const defaultCatalog = createDefaultCatalog();
    const propsWithoutFolioSources = new Map(defaultCatalog.propertiesByIdent);
    propsWithoutFolioSources.delete(DEFAULT_PROP_TARGETS['folio-sources'].ident);
    const catalogWithoutFolioSources: GraphSchemaCatalog = {
      propertiesByIdent: propsWithoutFolioSources,
      tagsByIdent: new Map(defaultCatalog.tagsByIdent),
    };

    expect(evaluateSharedSchemaReadiness(parsed.value, catalogWithoutFolioSources)).toEqual({
      ready: false,
      hasUnconfigured: true,
      issues: [],
    });

    const tagsWithoutRef = new Map(catalogWithoutFolioSources.tagsByIdent);
    tagsWithoutRef.delete(TAG_SPECS.reference.defaultIdent);
    const catalogAlsoMissingRef: GraphSchemaCatalog = {
      propertiesByIdent: new Map(catalogWithoutFolioSources.propertiesByIdent),
      tagsByIdent: tagsWithoutRef,
    };

    expect(evaluateSharedSchemaReadiness(parsed.value, catalogAlsoMissingRef)).toEqual({
      ready: false,
      hasUnconfigured: true,
      issues: [
        {
          code: 'MISSING_TAG',
          slot: 'reference',
          ident: TAG_SPECS.reference.defaultIdent,
        },
      ],
    });

    expect(
      evaluateSourceSchemaReadiness('readwise-reader', parsed.value, catalogWithoutFolioSources),
    ).toEqual({
      status: 'unready',
      hasUnconfigured: true,
      issues: [],
    });

    const propsWithoutReaderUrl = new Map(catalogWithoutFolioSources.propertiesByIdent);
    propsWithoutReaderUrl.delete(DEFAULT_PROP_TARGETS['reader-url'].ident);
    const catalogAlsoMissingReaderUrl: GraphSchemaCatalog = {
      propertiesByIdent: propsWithoutReaderUrl,
      tagsByIdent: new Map(catalogWithoutFolioSources.tagsByIdent),
    };

    expect(
      evaluateSourceSchemaReadiness('readwise-reader', parsed.value, catalogAlsoMissingReaderUrl),
    ).toEqual({
      status: 'unready',
      hasUnconfigured: true,
      issues: [
        {
          code: 'MISSING_PROPERTY',
          slot: 'readerUrl',
          ident: DEFAULT_PROP_TARGETS['reader-url'].ident,
        },
      ],
    });
  });
});
