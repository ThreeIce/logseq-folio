import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TITLE_SANITIZATION,
  type GraphSharedConfigV2,
  computeAdmissionRuleHash,
  createDefaultGraphConfig,
  extractPropEnablement,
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
  expandTagSubclasses,
  validateAndResolveConfig,
} from '../../src/config/validator';
import {
  BUILTIN_CLASS_IDENTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  TAG_SPECS,
  getUniqueDefaultPropSpecs,
} from '../../src/domain/schema-specs';
import type {
  GraphSchemaCatalog,
  SnapshotPropertySchema,
  SnapshotTagSchema,
} from '../../src/domain/types';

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
  const uniqueProps = getUniqueDefaultPropSpecs(PUBLIC_PROP_SLOTS.map((s) => PROP_SPECS[s]));
  for (const spec of uniqueProps) {
    propertiesByIdent.set(spec.defaultIdent, {
      entityId: nextId,
      uuid: `prop-uuid-${nextId}`,
      ident: spec.defaultIdent,
      title: spec.defaultDisplayName,
      type: spec.type,
      cardinality: spec.cardinality,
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
  it('defaults all 3 tags and 11 props to enabled with default target and has no features field', () => {
    const cfg = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(cfg.schemaVersion).toBe(2);
    expect('features' in cfg).toBe(false);

    for (const slot of PUBLIC_TAG_SLOTS) {
      expect(cfg.bindings.tags[slot]).toEqual({ enabled: true, target: { mode: 'default' } });
    }
    for (const slot of PUBLIC_PROP_SLOTS) {
      expect(cfg.bindings.props[slot]).toEqual({ enabled: true, target: { mode: 'default' } });
    }
    expect(extractPropEnablement(cfg)).toEqual({
      title: true,
      author: true,
      sourceUrl: true,
      publication: true,
      summary: true,
      publishedDate: true,
      savedAt: true,
      docTags: true,
      docReaderUrl: true,
      highlightTags: true,
      highlightReaderUrl: true,
    });
  });

  it('parses both JSON string and object payloads and strips unknown fields', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const tainted = {
      ...base,
      readwiseAccessToken: 'rw_secret_leak',
      unknownTop: true,
      features: {
        importReaderTags: true,
      },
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
      expect('unknownTop' in fromObj.value).toBe(false);
      expect('features' in fromObj.value).toBe(false);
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

  it('rejects malformed payloads and unsupported schemaVersion including v1', () => {
    expect(parseGraphSharedConfig('{bad json').ok).toBe(false);
    expect(parseGraphSharedConfig(null).ok).toBe(false);
    expect(parseGraphSharedConfig([]).ok).toBe(false);

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const v1Res = parseGraphSharedConfig({ ...base, schemaVersion: 1 });
    expect(v1Res.ok).toBe(false);
    if (!v1Res.ok) {
      expect(v1Res.error).toBe('Unsupported schemaVersion: 1');
    }
    expect(parseGraphSharedConfig({ ...base, schemaVersion: 3 }).ok).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          readwiseReader: {
            admission: {
              ...base.sources.readwiseReader.admission,
              syncTags: [123],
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
          tags: {
            ...base.bindings.tags,
            reference: { enabled: true, target: { mode: 'existing', ident: '' } },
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
            title: { enabled: 'yes', target: { mode: 'default' } },
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('never leaks secrets when serializing GraphSharedConfigV2', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const tainted = {
      ...base,
      readwiseAccessToken: 'rw_super_secret_token_999',
      readwiseCursor: { lastUpdatedAfter: '2026-12-05T00:00:00Z' },
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: {
            enabled: false,
            target: { mode: 'default', secretKey: 'rw_super_secret_token_999' },
          },
        },
      },
    } as unknown as GraphSharedConfigV2;

    const serialized = serializeGraphSharedConfig(tainted);
    expect(serialized).not.toContain('rw_super_secret_token_999');
    expect(serialized).not.toContain('readwiseAccessToken');
    expect(serialized).not.toContain('readwiseCursor');

    const reparsed = parseGraphSharedConfig(serialized);
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      expect(reparsed.value.bindings.tags.reference.enabled).toBe(false);
    }
  });

  it('produces stable admissionRuleHash across tag casing, whitespace, order, duplicates, and tag/prop enablement toggles', () => {
    const makeCfg = (
      syncTags: string[],
      includeWithHighlights = true,
      includeWithDocumentNote = true,
    ): GraphSharedConfigV2 => {
      const cfg = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
      return {
        ...cfg,
        sources: {
          readwiseReader: {
            ...cfg.sources.readwiseReader,
            admission: {
              ...cfg.sources.readwiseReader.admission,
              includeWithHighlights,
              includeWithDocumentNote,
              syncTags,
            },
          },
        },
      };
    };

    const h1 = computeAdmissionRuleHash(makeCfg(['AI', 'Reading', 'to-read']));
    const h2 = computeAdmissionRuleHash(makeCfg([' to-read ', 'reading', 'ai', 'AI', '   ']));
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^v1:[0-9a-f]{16}$/);

    const baseCfg = makeCfg(['AI', 'Reading', 'to-read']);
    const toggledBindings: GraphSharedConfigV2 = {
      ...baseCfg,
      bindings: {
        ...baseCfg.bindings,
        tags: {
          ...baseCfg.bindings.tags,
          reference: { enabled: false, target: { mode: 'existing', ident: ':user.class/Ref' } },
          highlight: { enabled: false, target: { mode: 'default' } },
        },
        props: {
          ...baseCfg.bindings.props,
          docTags: { enabled: false, target: { mode: 'default' } },
          highlightTags: { enabled: false, target: { mode: 'default' } },
          author: { enabled: false, target: { mode: 'existing', ident: ':user.property/a' } },
        },
      },
    };
    expect(computeAdmissionRuleHash(toggledBindings)).toBe(h1);

    const hNoHighlights = computeAdmissionRuleHash(makeCfg(['AI', 'Reading', 'to-read'], false));
    expect(hNoHighlights).not.toBe(h1);

    const hNoDocNote = computeAdmissionRuleHash(
      makeCfg(['AI', 'Reading', 'to-read'], true, false),
    );
    expect(hNoDocNote).not.toBe(h1);

    const cfgIncludePureFeed: GraphSharedConfigV2 = {
      ...baseCfg,
      sources: {
        readwiseReader: {
          ...baseCfg.sources.readwiseReader,
          admission: {
            ...baseCfg.sources.readwiseReader.admission,
            excludePureFeed: false,
          },
        },
      },
    };
    expect(computeAdmissionRuleHash(cfgIncludePureFeed)).not.toBe(h1);
  });

  it('defaults importRules.includePureFeed to false, parses v2 JSON omitting importRules, validates boolean type, and keeps admissionRuleHash unchanged', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(base.sources.readwiseReader.importRules).toEqual({ includePureFeed: false });

    const v2WithoutImportRules = {
      ...base,
      sources: {
        readwiseReader: {
          admission: base.sources.readwiseReader.admission,
        },
      },
    };
    const parsedOmitted = parseGraphSharedConfig(JSON.stringify(v2WithoutImportRules));
    expect(parsedOmitted.ok).toBe(true);
    if (parsedOmitted.ok) {
      expect(parsedOmitted.value.sources.readwiseReader.importRules).toEqual({
        includePureFeed: false,
      });
      expect(computeAdmissionRuleHash(parsedOmitted.value)).toBe(computeAdmissionRuleHash(base));
    }

    const withTrue = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          ...base.sources.readwiseReader,
          importRules: { includePureFeed: true },
        },
      },
    });
    expect(withTrue.ok).toBe(true);
    if (withTrue.ok) {
      expect(withTrue.value.sources.readwiseReader.importRules).toEqual({
        includePureFeed: true,
      });
      const serialized = serializeGraphSharedConfig(withTrue.value);
      expect(serialized).toContain('"importRules":{"includePureFeed":true}');
      expect(computeAdmissionRuleHash(withTrue.value)).toBe(computeAdmissionRuleHash(base));
    }

    const withFalse = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          ...base.sources.readwiseReader,
          importRules: { includePureFeed: false },
        },
      },
    });
    expect(withFalse.ok).toBe(true);
    if (withFalse.ok) {
      expect(withFalse.value.sources.readwiseReader.importRules).toEqual({
        includePureFeed: false,
      });
    }

    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          readwiseReader: {
            ...base.sources.readwiseReader,
            importRules: 'invalid',
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          readwiseReader: {
            ...base.sources.readwiseReader,
            importRules: { includePureFeed: 'yes' },
          },
        },
      }).ok,
    ).toBe(false);

    expect(
      parseGraphSharedConfig({
        ...base,
        sources: {
          readwiseReader: {
            ...base.sources.readwiseReader,
            importRules: {},
          },
        },
      }).ok,
    ).toBe(false);
  });

  it('requires boolean excludePureFeed and rejects omitted or non-boolean values', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(base.sources.readwiseReader.admission.excludePureFeed).toBe(true);

    const withFalse = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed: false,
            includeWithHighlights: true,
            includeWithDocumentNote: true,
            syncTags: ['keep'],
          },
        },
      },
    });
    expect(withFalse.ok).toBe(true);
    if (withFalse.ok) {
      expect(withFalse.value.sources.readwiseReader.admission.excludePureFeed).toBe(false);
      const serialized = serializeGraphSharedConfig(withFalse.value);
      expect(serialized).toContain('"excludePureFeed":false');
    }

    const withTrue = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed: true,
            includeWithHighlights: true,
            includeWithDocumentNote: true,
            syncTags: [],
          },
        },
      },
    });
    expect(withTrue.ok).toBe(true);
    if (withTrue.ok) {
      expect(withTrue.value.sources.readwiseReader.admission.excludePureFeed).toBe(true);
    }

    const withOmitted = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          admission: {
            includeWithHighlights: true,
            includeWithDocumentNote: true,
            syncTags: [],
          },
        },
      },
    });
    expect(withOmitted.ok).toBe(false);

    const badExcludePureFeed = parseGraphSharedConfig({
      ...base,
      sources: {
        readwiseReader: {
          admission: {
            excludePureFeed: 'yes',
            includeWithHighlights: true,
            includeWithDocumentNote: true,
            syncTags: [],
          },
        },
      },
    });
    expect(badExcludePureFeed.ok).toBe(false);
  });

  it('requires titleSanitization object, allows empty string, rejects unsafe characters, and leaves admissionRuleHash unchanged', () => {
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    expect(base.titleSanitization).toEqual(DEFAULT_TITLE_SANITIZATION);
    expect(isValidTitleReplacement('')).toBe(true);
    expect(isValidTitleReplacement('-')).toBe(true);
    expect(isValidTitleReplacement('_')).toBe(true);
    expect(isValidTitleReplacement(' ')).toBe(true);
    expect(isValidTitleReplacement('／')).toBe(true);
    expect(isValidTitleReplacement('＃')).toBe(true);
    expect(isValidTitleReplacement('/')).toBe(false);
    expect(isValidTitleReplacement('#')).toBe(false);
    expect(isValidTitleReplacement('[')).toBe(false);
    expect(isValidTitleReplacement(']')).toBe(false);
    expect(isValidTitleReplacement('\n')).toBe(false);
    expect(isValidTitleReplacement('\r')).toBe(false);

    const withoutField: Record<string, unknown> = { ...base };
    delete withoutField.titleSanitization;
    expect(parseGraphSharedConfig(withoutField).ok).toBe(false);

    const withEmptyAndCustom = parseGraphSharedConfig({
      ...base,
      titleSanitization: {
        slashReplacement: '',
        hashReplacement: '-',
      },
    });
    expect(withEmptyAndCustom.ok).toBe(true);
    if (withEmptyAndCustom.ok) {
      expect(withEmptyAndCustom.value.titleSanitization).toEqual({
        slashReplacement: '',
        hashReplacement: '-',
      });
      const serialized = serializeGraphSharedConfig(withEmptyAndCustom.value);
      expect(serialized).toContain('"titleSanitization":{"slashReplacement":"","hashReplacement":"-"}');
      expect(computeAdmissionRuleHash(withEmptyAndCustom.value)).toBe(
        computeAdmissionRuleHash(base),
      );
    }

    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: { slashReplacement: '/', hashReplacement: '＃' },
      }).ok,
    ).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: { slashReplacement: '／', hashReplacement: '#' },
      }).ok,
    ).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: { slashReplacement: '[', hashReplacement: '＃' },
      }).ok,
    ).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: { slashReplacement: 'a\nb', hashReplacement: '＃' },
      }).ok,
    ).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: 'invalid',
      }).ok,
    ).toBe(false);
    expect(
      parseGraphSharedConfig({
        ...base,
        titleSanitization: { slashReplacement: 123, hashReplacement: '' },
      }).ok,
    ).toBe(false);
  });
});

describe('local-config defaults, parsing, and graphKey derivation', () => {
  it('defaults autoSyncEnabled to false for both fresh_init and device_join modes', () => {
    const fresh = createDefaultGraphLocalState('fresh_init');
    expect(fresh.autoSyncEnabled).toBe(false);
    expect(fresh.enabled).toBe(false);
    expect(fresh.pollIntervalMinutes).toBe(DEFAULT_POLL_INTERVAL_MINUTES);
    expect(fresh.startupDelaySeconds).toBe(DEFAULT_STARTUP_DELAY_SECONDS);

    const join = createDefaultGraphLocalState('device_join');
    expect(join.autoSyncEnabled).toBe(false);
    expect(join.enabled).toBe(false);
  });

  it('clamps pollIntervalMinutes and parses malformed settings safely', () => {
    expect(parseLocalPluginSettings(null)).toEqual({ byGraphKey: {} });

    const parsed = parseLocalPluginSettings({
      byGraphKey: {
        'logseq_db_main': {
          readwiseAccessToken: 'tok_123',
          enabled: true,
          autoSyncEnabled: false,
          pollIntervalMinutes: 1,
          startupDelaySeconds: -10,
          readwiseCursor: {
            lastUpdatedAfter: '2026-12-05T00:00:00Z',
            lastAdmissionRuleHash: 'v1:0123456789abcdef',
            pendingRetryDocIds: ['d1', 'd2', 'd1', ''],
            lastSuccessAt: '2026-12-05T01:00:00Z',
          },
        },
        '': { enabled: true },
        'bad-entry': 'not-an-object',
      },
    });

    expect(Object.keys(parsed.byGraphKey)).toEqual(['logseq_db_main']);
    const state = parsed.byGraphKey['logseq_db_main'];
    expect(state?.pollIntervalMinutes).toBe(MIN_POLL_INTERVAL_MINUTES);
    expect(state?.startupDelaySeconds).toBe(0);
    expect(state?.readwiseCursor.pendingRetryDocIds).toEqual(['d1', 'd2']);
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
  it('allows pending default slots before init, requires enabled slots post-init, and skips disabled slots', () => {
    const emptyCatalog: GraphSchemaCatalog = {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    };
    const config = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const preInit = validateAndResolveConfig(config, emptyCatalog, { allowPendingDefaults: true });
    expect(preInit.ok).toBe(true);
    if (preInit.ok) {
      expect(preInit.resolved.tags.reference.enabled).toBe(true);
      if (preInit.resolved.tags.reference.enabled) {
        expect(preInit.resolved.tags.reference.existsInGraph).toBe(false);
      }
      expect(preInit.resolved.props.docTags.enabled).toBe(true);
      expect(preInit.resolved.nodeBindings.author?.defaultNewTagIdent).toBeNull();
      expect(preInit.resolved.nodeBindings.docTags?.defaultNewTagIdent).toBeNull();
    }

    const postInit = validateAndResolveConfig(config, emptyCatalog, {
      allowPendingDefaults: false,
    });
    expect(postInit.ok).toBe(false);
    if (!postInit.ok) {
      expect(postInit.issues.some((i) => i.code === 'MISSING_TAG')).toBe(true);
      expect(postInit.issues.some((i) => i.code === 'MISSING_PROPERTY')).toBe(true);
      expect(postInit.issues.some((i) => i.slot === 'docTags')).toBe(true);
      expect(postInit.issues.some((i) => i.slot === 'highlightTags')).toBe(true);
    }

    const withMissingExisting: GraphSharedConfigV2 = {
      ...config,
      bindings: {
        ...config.bindings,
        props: {
          ...config.bindings.props,
          author: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/missing-author' },
          },
        },
      },
    };
    const preInitMissingExisting = validateAndResolveConfig(withMissingExisting, emptyCatalog, {
      allowPendingDefaults: true,
    });
    expect(preInitMissingExisting.ok).toBe(false);
    if (!preInitMissingExisting.ok) {
      expect(preInitMissingExisting.issues).toHaveLength(1);
      expect(preInitMissingExisting.issues[0]?.code).toBe('MISSING_PROPERTY');
      expect(preInitMissingExisting.issues[0]?.slot).toBe('author');
    }
  });

  it('skips validation for disabled tags, disabled properties, and disabled multi-class node props', () => {
    const catalog = createDefaultCatalog({
      properties: [
        {
          entityId: 590,
          uuid: 'prop-bad',
          ident: ':user.property/incompatible',
          title: 'Bad',
          type: 'default',
          cardinality: 'one',
          classes: [],
        },
        {
          entityId: 591,
          uuid: 'prop-multi',
          ident: ':user.property/author-multi',
          title: 'Author Multi',
          type: 'node',
          cardinality: 'many',
          classes: [':user.class/A', ':user.class/B'],
        },
      ],
    });
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const cfg: GraphSharedConfigV2 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: {
            enabled: false,
            target: { mode: 'existing', ident: ':user.class/DeletedTag' },
          },
        },
        props: {
          ...base.bindings.props,
          docTags: {
            enabled: false,
            target: { mode: 'existing', ident: ':user.property/missing-prop' },
          },
          highlightTags: {
            enabled: false,
            target: { mode: 'existing', ident: ':user.property/incompatible' },
          },
          author: {
            enabled: false,
            target: { mode: 'existing', ident: ':user.property/author-multi' },
          },
        },
        multiClassDefaultTagIdents: {
          author: ':user.class/A',
        },
      },
    };

    const res = validateAndResolveConfig(cfg, catalog, { allowPendingDefaults: false });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolved.tags.reference).toEqual({ slot: 'reference', enabled: false });
      expect(res.resolved.props.docTags).toEqual({ slot: 'docTags', enabled: false });
      expect(res.resolved.props.highlightTags).toEqual({ slot: 'highlightTags', enabled: false });
      expect(res.resolved.props.author).toEqual({ slot: 'author', enabled: false });
      expect(res.resolved.nodeBindings.author).toBeUndefined();
      expect(cfg.bindings.multiClassDefaultTagIdents.author).toBe(':user.class/A');
    }
  });

  it('allows zero tags and zero properties enabled on an empty catalog', () => {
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
      props[slot] = { enabled: false, target: { mode: 'default' } };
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
      for (const slot of PUBLIC_TAG_SLOTS) {
        expect(res.resolved.tags[slot]).toEqual({ slot, enabled: false });
      }
      for (const slot of PUBLIC_PROP_SLOTS) {
        expect(res.resolved.props[slot]).toEqual({ slot, enabled: false });
      }
    }
  });

  it('rejects property type and cardinality mismatches and disambiguates same-name properties by ident', () => {
    const catalog = createDefaultCatalog({
      properties: [
        {
          entityId: 501,
          uuid: 'prop-author-good',
          ident: ':user.property/author-node',
          title: 'Author',
          type: 'node',
          cardinality: 'many',
          classes: [],
        },
        {
          entityId: 502,
          uuid: 'prop-author-bad-type',
          ident: ':user.property/author-text',
          title: 'Author',
          type: 'default',
          cardinality: 'one',
          classes: [],
        },
      ],
    });

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');
    const goodCfg: GraphSharedConfigV2 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          author: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/author-node' },
          },
        },
      },
    };
    const goodRes = validateAndResolveConfig(goodCfg, catalog, { allowPendingDefaults: false });
    expect(goodRes.ok).toBe(true);
    if (goodRes.ok) {
      expect(goodRes.resolved.props.author.enabled).toBe(true);
      if (goodRes.resolved.props.author.enabled) {
        expect(goodRes.resolved.props.author.entityId).toBe(501);
        expect(goodRes.resolved.props.author.ident).toBe(':user.property/author-node');
      }
    }

    const badCfg: GraphSharedConfigV2 = {
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          author: {
            enabled: true,
            target: { mode: 'existing', ident: ':user.property/author-text' },
          },
        },
      },
    };
    const badRes = validateAndResolveConfig(badCfg, catalog, { allowPendingDefaults: false });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      const codes = badRes.issues.map((i) => i.code);
      expect(codes).toContain('INCOMPATIBLE_PROPERTY_TYPE');
      expect(codes).toContain('INCOMPATIBLE_PROPERTY_CARDINALITY');
    }
  });

  it('resolves 0, 1, and multi-class node default tags and expands subclasses', () => {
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
        {
          entityId: 703,
          uuid: 't-org',
          ident: ':user.class/Organization',
          title: 'Organization',
          extendsIdents: [],
          propertyIdents: [],
        },
      ],
      properties: [
        {
          entityId: 801,
          uuid: 'p-zero',
          ident: ':user.property/author-page-only',
          title: 'Author Zero',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page],
        },
        {
          entityId: 802,
          uuid: 'p-one',
          ident: ':user.property/author-person',
          title: 'Author One',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person'],
        },
        {
          entityId: 803,
          uuid: 'p-multi',
          ident: ':user.property/author-multi',
          title: 'Author Multi',
          type: 'node',
          cardinality: 'many',
          classes: [BUILTIN_CLASS_IDENTS.page, ':user.class/Person', ':user.class/Organization'],
        },
      ],
    });

    const expanded = expandTagSubclasses([':user.class/Person'], catalog);
    expect(Array.from(expanded).sort()).toEqual([':user.class/Academic', ':user.class/Person']);

    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const zeroRes = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/author-page-only' },
            },
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(zeroRes.ok).toBe(true);
    if (zeroRes.ok) {
      expect(zeroRes.resolved.nodeBindings.author?.allowedBusinessTagIdents).toEqual([]);
      expect(zeroRes.resolved.nodeBindings.author?.defaultNewTagIdent).toBeNull();
    }

    const oneRes = validateAndResolveConfig(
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
    expect(oneRes.ok).toBe(true);
    if (oneRes.ok) {
      expect(oneRes.resolved.nodeBindings.author?.allowedBusinessTagIdents).toEqual([
        ':user.class/Person',
      ]);
      expect(oneRes.resolved.nodeBindings.author?.defaultNewTagIdent).toBe(':user.class/Person');
      expect(oneRes.resolved.nodeBindings.author?.effectiveAllowedTagIdents.has(':user.class/Academic')).toBe(
        true,
      );
    }

    const missingMultiRes = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/author-multi' },
            },
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(missingMultiRes.ok).toBe(false);
    if (!missingMultiRes.ok) {
      expect(missingMultiRes.issues[0]?.code).toBe('MISSING_MULTI_CLASS_DEFAULT');
    }

    const invalidMultiRes = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/author-multi' },
            },
          },
          multiClassDefaultTagIdents: {
            author: ':user.class/Academic',
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(invalidMultiRes.ok).toBe(false);
    if (!invalidMultiRes.ok) {
      expect(invalidMultiRes.issues[0]?.code).toBe('INVALID_MULTI_CLASS_DEFAULT');
    }

    const validMultiRes = validateAndResolveConfig(
      {
        ...base,
        bindings: {
          ...base.bindings,
          props: {
            ...base.bindings.props,
            author: {
              enabled: true,
              target: { mode: 'existing', ident: ':user.property/author-multi' },
            },
          },
          multiClassDefaultTagIdents: {
            author: ':user.class/Organization',
          },
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(validMultiRes.ok).toBe(true);
    if (validMultiRes.ok) {
      expect(validMultiRes.resolved.nodeBindings.author?.defaultNewTagIdent).toBe(
        ':user.class/Organization',
      );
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
    const cfg: GraphSharedConfigV2 = {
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

  it('flags invalid titleSanitization replacements and allows empty string', () => {
    const catalog = createDefaultCatalog();
    const base = createDefaultGraphConfig('2026-12-05T12:00:00.000Z');

    const emptyAllowed = validateAndResolveConfig(
      {
        ...base,
        titleSanitization: {
          slashReplacement: '',
          hashReplacement: '',
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(emptyAllowed.ok).toBe(true);

    const invalidSlash = validateAndResolveConfig(
      {
        ...base,
        titleSanitization: {
          slashReplacement: 'a/b',
          hashReplacement: '-',
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(invalidSlash.ok).toBe(false);
    if (!invalidSlash.ok) {
      expect(invalidSlash.issues).toEqual([
        {
          code: 'INVALID_TITLE_SANITIZATION',
          slot: 'titleSanitization',
          ident: 'titleSanitization',
          message: '页面标题替代符不能包含 /、#、[、] 或换行符',
        },
      ]);
    }

    const invalidHash = validateAndResolveConfig(
      {
        ...base,
        titleSanitization: {
          slashReplacement: '-',
          hashReplacement: '#',
        },
      },
      catalog,
      { allowPendingDefaults: false },
    );
    expect(invalidHash.ok).toBe(false);
    if (!invalidHash.ok) {
      expect(invalidHash.issues[0]?.code).toBe('INVALID_TITLE_SANITIZATION');
      expect(invalidHash.issues[0]?.slot).toBe('titleSanitization');
    }
  });
});
