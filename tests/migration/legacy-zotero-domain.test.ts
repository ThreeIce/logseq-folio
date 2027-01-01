import { describe, expect, it } from 'vitest';
import { createDefaultGraphConfig, type GraphSharedConfigV3 } from '../../src/config/graph-config';
import type { AnchorKey, SnapshotAnchoredPage } from '../../src/domain/types';
import {
  buildMigrationPrescanResult,
  classifyMigrationCandidates,
  computeSuspectedAccountMismatch,
  parseLegacyLibraryLink,
  parseLegacyPageLocators,
  type LegacyZoteroCandidatePage,
} from '../../src/migration/legacy-zotero-domain';
import {
  LEGACY_LOCATOR_PROP_IDENTS,
  LEGACY_ZOTERO_PROP_PREFIX,
  LEGACY_ZOTERO_TAG_PREFIX,
  collectProtectedLegacySchema,
} from '../../src/migration/protected-legacy-schema';

function makeCandidate(
  overrides: Partial<LegacyZoteroCandidatePage> & {
    readonly entityId: number;
    readonly uuid: string;
    readonly title: string;
  },
): LegacyZoteroCandidatePage {
  return {
    tagIdents: [':logseq.class/Page'],
    legacyTagIdents: [],
    legacyPropIdents: [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode],
    locatorRawValues: {},
    sourceAnchors: [],
    syncFingerprint: null,
    syncBaseline: null,
    publicProps: new Map(),
    childBlockResidues: [],
    ...overrides,
  };
}

function makeSnapshotPage(
  entityId: number,
  uuid: string,
  title: string,
  anchors: readonly AnchorKey[],
): SnapshotAnchoredPage {
  return {
    entityId,
    uuid,
    title,
    sourceAnchors: anchors,
    tagIdents: [':logseq.class/Page'],
    syncFingerprint: 'fp',
    syncBaseline: null,
    publicProps: new Map(),
  };
}

describe('collectProtectedLegacySchema', () => {
  it('collects only enabled tag and property slots directly bound to zotero-local idents', () => {
    const base = createDefaultGraphConfig('2026-12-31T00:00:00.000Z');
    const config: GraphSharedConfigV3 = {
      ...base,
      bindings: {
        ...base.bindings,
        tags: {
          ...base.bindings.tags,
          reference: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_TAG_PREFIX}Zotero` },
          },
          documentNote: {
            enabled: false,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_TAG_PREFIX}DisabledNote` },
          },
          highlight: {
            enabled: true,
            target: { mode: 'default', resolvedIdent: `${LEGACY_ZOTERO_TAG_PREFIX}ResolvedHl` },
          },
        },
        props: {
          ...base.bindings.props,
          doi: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}doi` },
          },
          zoteroTags: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}tags` },
          },
          readwiseTags: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}tags` },
          },
          summary: {
            enabled: false,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}abstract-note` },
          },
          citationKey: {
            enabled: true,
            target: {
              mode: 'default',
              defaultKey: 'citation-key',
              resolvedIdent: `${LEGACY_ZOTERO_PROP_PREFIX}cite-key`,
            },
          },
        },
        multiClassDefaultTagIdents: {
          zoteroTags: `${LEGACY_ZOTERO_TAG_PREFIX}MultiClassOnly`,
        },
      },
    };

    const protectedSet = collectProtectedLegacySchema(config);

    expect(Array.from(protectedSet.tagIdents).sort()).toEqual([
      `${LEGACY_ZOTERO_TAG_PREFIX}ResolvedHl`,
      `${LEGACY_ZOTERO_TAG_PREFIX}Zotero`,
    ]);
    expect(Array.from(protectedSet.propIdents).sort()).toEqual([
      `${LEGACY_ZOTERO_PROP_PREFIX}cite-key`,
      `${LEGACY_ZOTERO_PROP_PREFIX}doi`,
      `${LEGACY_ZOTERO_PROP_PREFIX}tags`,
    ]);
    expect(protectedSet.tagIdents.has(`${LEGACY_ZOTERO_TAG_PREFIX}DisabledNote`)).toBe(false);
    expect(protectedSet.tagIdents.has(`${LEGACY_ZOTERO_TAG_PREFIX}MultiClassOnly`)).toBe(false);
    expect(protectedSet.propIdents.has(`${LEGACY_ZOTERO_PROP_PREFIX}abstract-note`)).toBe(false);
    expect(protectedSet.propSlotsByIdent.get(`${LEGACY_ZOTERO_PROP_PREFIX}tags`)).toEqual([
      'readwiseTags',
      'zoteroTags',
    ]);
    expect(protectedSet.tagSlotsByIdent.get(`${LEGACY_ZOTERO_TAG_PREFIX}Zotero`)).toEqual([
      'reference',
    ]);
  });
});

describe('parseLegacyLibraryLink & parseLegacyPageLocators', () => {
  const emptyProtected = collectProtectedLegacySchema(createDefaultGraphConfig());

  it('parses all supported personal library-link formats and rejects group URLs', () => {
    expect(parseLegacyLibraryLink('zotero://select/library/items/ab12cd34')).toEqual({
      kind: 'valid',
      key: 'AB12CD34',
    });
    expect(parseLegacyLibraryLink('zotero://select/users/12345/items/EF56GH78')).toEqual({
      kind: 'valid',
      key: 'EF56GH78',
    });
    expect(parseLegacyLibraryLink('https://www.zotero.org/users/12345/items/zx90cv12')).toEqual({
      kind: 'valid',
      key: 'ZX90CV12',
    });
    expect(parseLegacyLibraryLink('zotero://select/groups/999/items/AB12CD34')).toEqual({
      kind: 'group_library',
      raw: 'zotero://select/groups/999/items/AB12CD34',
    });
    expect(parseLegacyLibraryLink('https://www.zotero.org/groups/999/items/AB12CD34')).toEqual({
      kind: 'group_library',
      raw: 'https://www.zotero.org/groups/999/items/AB12CD34',
    });
    expect(parseLegacyLibraryLink('zotero://select/library/items/SHORT')).toEqual({
      kind: 'invalid',
      raw: 'zotero://select/library/items/SHORT',
    });
  });

  it('prioritizes zotero-code over key and library-link and normalizes uppercase', () => {
    expect(
      parseLegacyPageLocators(
        {
          zoteroCode: ['migdoc01'],
          key: ['MIGDOC01'],
          libraryLink: ['zotero://select/library/items/migdoc01'],
        },
        emptyProtected,
      ),
    ).toEqual({
      ok: true,
      zoteroKey: 'MIGDOC01',
      source: 'zotero-code',
    });

    expect(
      parseLegacyPageLocators(
        {
          key: ['migdoc02'],
          libraryLink: ['zotero://select/users/42/items/MIGDOC02'],
        },
        emptyProtected,
      ),
    ).toEqual({
      ok: true,
      zoteroKey: 'MIGDOC02',
      source: 'key',
    });

    expect(
      parseLegacyPageLocators(
        {
          libraryLink: ['https://www.zotero.org/users/42/items/migdoc03'],
        },
        emptyProtected,
      ),
    ).toEqual({
      ok: true,
      zoteroKey: 'MIGDOC03',
      source: 'library-link',
    });
  });

  it('detects same-page key conflicts, group libraries, invalid formats, and ignores protected locators', () => {
    expect(
      parseLegacyPageLocators(
        {
          zoteroCode: ['AAAA1111'],
          key: ['BBBB2222'],
        },
        emptyProtected,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'same_page_key_conflict',
    });

    expect(
      parseLegacyPageLocators(
        {
          zoteroCode: ['AAAA1111'],
          libraryLink: ['zotero://select/groups/123/items/AAAA1111'],
        },
        emptyProtected,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'invalid_or_unsupported',
      subReason: 'group_library',
    });

    expect(
      parseLegacyPageLocators(
        {
          zoteroCode: ['NOT_VALID_KEY'],
        },
        emptyProtected,
      ),
    ).toMatchObject({
      ok: false,
      reason: 'invalid_or_unsupported',
      subReason: 'invalid_key_format',
    });

    const base = createDefaultGraphConfig();
    const protectedCode = collectProtectedLegacySchema({
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          citationKey: {
            enabled: true,
            target: { mode: 'existing', ident: LEGACY_LOCATOR_PROP_IDENTS.zoteroCode },
          },
        },
      },
    });
    expect(
      parseLegacyPageLocators(
        {
          zoteroCode: ['AAAA1111'],
          key: ['BBBB2222'],
        },
        protectedCode,
      ),
    ).toEqual({
      ok: true,
      zoteroKey: 'BBBB2222',
      source: 'key',
    });
  });
});

describe('classifyMigrationCandidates', () => {
  it('classifies runnable, resumed, completed, same-page anchor conflict, duplicate legacy, and duplicate folio pages', () => {
    const base = createDefaultGraphConfig();
    const protectedSet = collectProtectedLegacySchema({
      ...base,
      bindings: {
        ...base.bindings,
        props: {
          ...base.bindings.props,
          doi: {
            enabled: true,
            target: { mode: 'existing', ident: `${LEGACY_ZOTERO_PROP_PREFIX}doi` },
          },
        },
      },
    });

    const folioPageA = makeSnapshotPage(100, 'folio-a', 'Existing Folio A', [
      'zotero:doc:DUPFOLIO',
    ]);
    const folioPageB = makeSnapshotPage(101, 'folio-b', 'Existing Folio B', [
      'zotero:doc:DUPFOLIO',
    ]);

    const snapshot = {
      pagesBySourceAnchor: new Map<AnchorKey, SnapshotAnchoredPage>([
        ['zotero:doc:DUPFOLIO', folioPageA],
      ]),
      duplicatePagesByAnchor: new Map<AnchorKey, readonly SnapshotAnchoredPage[]>([
        ['zotero:doc:DUPFOLIO', [folioPageA, folioPageB]],
      ]),
    };

    const candidates: LegacyZoteroCandidatePage[] = [
      makeCandidate({
        entityId: 1,
        uuid: 'u-1',
        title: 'Clean Runnable',
        locatorRawValues: { zoteroCode: ['MIGDOC01'] },
        sourceAnchors: ['readwise-reader:doc:rw-1'],
      }),
      makeCandidate({
        entityId: 2,
        uuid: 'u-2',
        title: 'Completed With Protected Prop Only',
        locatorRawValues: { zoteroCode: ['DONE0001'] },
        legacyPropIdents: [`${LEGACY_ZOTERO_PROP_PREFIX}doi`],
        sourceAnchors: ['zotero:doc:DONE0001'],
      }),
      makeCandidate({
        entityId: 3,
        uuid: 'u-3',
        title: 'Resumed Half-Migrated Page',
        locatorRawValues: { zoteroCode: ['RESUME01'] },
        legacyPropIdents: [LEGACY_LOCATOR_PROP_IDENTS.zoteroCode],
        sourceAnchors: ['zotero:doc:RESUME01'],
      }),
      makeCandidate({
        entityId: 4,
        uuid: 'u-4',
        title: 'Same Page Anchor Conflict',
        locatorRawValues: { zoteroCode: ['MIGDOC04'] },
        sourceAnchors: ['zotero:doc:OTHERKEY'],
      }),
      makeCandidate({
        entityId: 5,
        uuid: 'u-5',
        title: 'Duplicate Folio Candidate',
        locatorRawValues: { zoteroCode: ['DUPFOLIO'] },
      }),
      makeCandidate({
        entityId: 6,
        uuid: 'u-6',
        title: 'Duplicate Legacy One',
        locatorRawValues: { zoteroCode: ['DUPLEG01'] },
      }),
      makeCandidate({
        entityId: 7,
        uuid: 'u-7',
        title: 'Duplicate Legacy Two',
        locatorRawValues: { key: ['DUPLEG01'] },
      }),
    ];

    const classification = classifyMigrationCandidates(candidates, snapshot, protectedSet);

    expect(classification.skippedCompletedCount).toBe(1);
    expect(classification.runnable.map((r) => ({ id: r.candidate.entityId, isResume: r.isResume }))).toEqual([
      { id: 1, isResume: false },
      { id: 3, isResume: true },
    ]);

    const failureById = new Map(classification.preflightFailures.map((f) => [f.pageEntityId, f]));
    expect(failureById.get(4)?.reason).toBe('same_page_anchor_conflict');

    const dupFolio = failureById.get(5);
    expect(dupFolio?.reason).toBe('duplicate_folio_page');
    expect(dupFolio?.relatedNodes.map((n) => n.uuid)).toEqual(['folio-a', 'folio-b']);

    const dupLegacy1 = failureById.get(6);
    const dupLegacy2 = failureById.get(7);
    expect(dupLegacy1?.reason).toBe('duplicate_legacy_pages');
    expect(dupLegacy1?.relatedNodes.map((n) => n.uuid)).toEqual(['u-7']);
    expect(dupLegacy2?.reason).toBe('duplicate_legacy_pages');
    expect(dupLegacy2?.relatedNodes.map((n) => n.uuid)).toEqual(['u-6']);

    const prescan = buildMigrationPrescanResult(classification, protectedSet);
    expect(prescan).toEqual({
      totalCandidatePages: 6,
      runnableCount: 2,
      preflightFailureCount: 4,
      preflightFailures: classification.preflightFailures,
      skippedCompletedCount: 1,
      resumedCount: 1,
      protectedPropCount: 1,
      protectedTagCount: 0,
    });
    expect(prescan.preflightFailures).toHaveLength(4);
  });
});

describe('computeSuspectedAccountMismatch', () => {
  it('flags mismatch when all attempted failed or >= 50% of >= 3 attempted failed', () => {
    expect(computeSuspectedAccountMismatch(0, 0)).toBe(false);
    expect(computeSuspectedAccountMismatch(1, 1)).toBe(true);
    expect(computeSuspectedAccountMismatch(2, 2)).toBe(true);
    expect(computeSuspectedAccountMismatch(2, 1)).toBe(false);
    expect(computeSuspectedAccountMismatch(3, 1)).toBe(false);
    expect(computeSuspectedAccountMismatch(3, 2)).toBe(true);
    expect(computeSuspectedAccountMismatch(4, 2)).toBe(true);
    expect(computeSuspectedAccountMismatch(4, 1)).toBe(false);
  });
});
