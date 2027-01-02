import { describe, expect, it } from 'vitest';
import {
  CONTAINER_ROLES,
  generateDeterministicUuidV5,
  makeAnchorKey,
  makeContainerMapKey,
  makeContainerUuidSeed,
} from '../../src/domain/anchors';
import {
  DEFAULT_PROP_TARGETS,
  NODE_PROP_SLOTS,
  PROP_SPECS,
  PUBLIC_PROP_SLOTS,
  PUBLIC_TAG_SLOTS,
  SOURCE_DISPLAY_NAMES,
  SOURCE_TAG_SPECS,
  TAG_SPECS,
  createAllEnabledPropsMap,
} from '../../src/domain/schema-specs';
import type {
  AnchorKey,
  GraphSnapshot,
  NodePropSlot,
  PropEnablementMap,
  PublicPropSlot,
  PublicTagSlot,
  RemoteDocBundle,
  RemoteDocumentMeta,
  RemoteHighlight,
  ResolvedBindings,
  ResolvedPropBinding,
  ResolvedTagBinding,
  SnapshotAnchoredPage,
  SnapshotContainerBlock,
  SnapshotManagedBlock,
  SnapshotPageCandidate,
  SyncBaselineV1,
  TagEnablementMap,
} from '../../src/domain/types';
import {
  buildBlockDuplicateConflict,
  buildContainerDuplicateConflict,
  buildPageDuplicateConflict,
  collectSnapshotDuplicateConflicts,
  redactDuplicateConflict,
} from '../../src/reconcile/duplicate-conflicts';
import {
  computeDocFingerprint,
  computeDocumentNoteFingerprint,
  computeHighlightFingerprint,
  computeTextBlockFingerprint,
  formatPageFingerprints,
} from '../../src/reconcile/fingerprint';
import { reconcileBatch } from '../../src/reconcile/reconcile-batch';
import { createReconcileSharedState, reconcileDocument } from '../../src/reconcile/reconcile-doc';
import type { ReconcileContext } from '../../src/reconcile/reconcile-doc';

function makeAllEnabledTags(): TagEnablementMap {
  return {
    reference: true,
    documentNote: true,
    highlight: true,
  };
}

function makeDefaultBindings(
  overrides: {
    enabledTags?: Partial<Record<PublicTagSlot, boolean>>;
    enabledProps?: Partial<Record<PublicPropSlot, boolean>>;
    tags?: Partial<Record<PublicTagSlot, string>>;
    props?: Partial<Record<PublicPropSlot, string>>;
    authorClasses?: readonly string[];
    nodeDefaultTags?: Partial<Record<NodePropSlot, { classes: readonly string[]; defaultTag: string }>>;
  } = {},
): ResolvedBindings {
  const tagEnablement: TagEnablementMap = {
    ...makeAllEnabledTags(),
    ...overrides.enabledTags,
  };
  const propEnablement: PropEnablementMap = {
    ...createAllEnabledPropsMap(),
    ...overrides.enabledProps,
  };

  const tags = {} as Record<PublicTagSlot, ResolvedTagBinding>;
  for (const slot of PUBLIC_TAG_SLOTS) {
    if (!tagEnablement[slot]) {
      tags[slot] = { slot, enabled: false };
      continue;
    }
    const spec = TAG_SPECS[slot];
    const ident = overrides.tags?.[slot] ?? spec.defaultIdent;
    tags[slot] = {
      slot,
      enabled: true,
      ident,
      mode: overrides.tags?.[slot] ? 'existing' : 'default',
      existsInGraph: true,
      entityId: 1000,
      uuid: `tag-${slot}`,
      displayName: spec.defaultName,
    };
  }

  const props = {} as Record<PublicPropSlot, ResolvedPropBinding>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    if (!propEnablement[slot]) {
      props[slot] = { slot, enabled: false };
      continue;
    }
    const spec = PROP_SPECS[slot];
    const defaultTarget = DEFAULT_PROP_TARGETS[spec.defaultKey];
    const existingIdent = overrides.props?.[slot];
    props[slot] = existingIdent
      ? {
          slot,
          enabled: true,
          ident: existingIdent,
          mode: 'existing',
          existsInGraph: true,
          entityId: 2000,
          uuid: `prop-${slot}`,
          displayName: defaultTarget.displayName,
          type: spec.type,
          cardinality: spec.cardinality,
        }
      : {
          slot,
          enabled: true,
          ident: defaultTarget.ident,
          mode: 'default',
          defaultKey: spec.defaultKey,
          existsInGraph: true,
          entityId: 2000,
          uuid: `prop-${slot}`,
          displayName: defaultTarget.displayName,
          type: spec.type,
          cardinality: spec.cardinality,
        };
  }

  const authorClasses = overrides.authorClasses ?? [];
  const nodeBindings: Partial<Record<NodePropSlot, ResolvedBindings['nodeBindings'][NodePropSlot]>> = {};
  for (const slot of NODE_PROP_SLOTS) {
    const propBinding = props[slot];
    if (!propBinding.enabled) {
      continue;
    }
    const custom = overrides.nodeDefaultTags?.[slot];
    const classes = custom ? custom.classes : slot === 'author' ? authorClasses : [];
    const defaultTag = custom ? custom.defaultTag : classes[0] ?? null;
    nodeBindings[slot] = {
      slot,
      propIdent: propBinding.ident,
      allowedBusinessTagIdents: classes,
      effectiveAllowedTagIdents: new Set<string>(classes),
      defaultNewTagIdent: defaultTag,
    };
  }

  return { tags, props, nodeBindings };
}

function defaultIdentOf(slot: PublicPropSlot): string {
  return DEFAULT_PROP_TARGETS[PROP_SPECS[slot].defaultKey].ident;
}

function docNoteFp(
  text: string,
  enabledProps: PropEnablementMap,
  sourceId: 'readwise-reader' | 'zotero' = 'readwise-reader',
  sourceItemUrl: string | null = null,
): string {
  return computeDocumentNoteFingerprint(
    {
      sourceId,
      remoteNoteId: 'doc-100',
      text,
      sourceItemUrl,
      updatedAt: '',
    },
    enabledProps,
  );
}

function propEnablementFromBindings(bindings: ResolvedBindings): PropEnablementMap {
  const enabled = {} as Record<PublicPropSlot, boolean>;
  for (const slot of PUBLIC_PROP_SLOTS) {
    enabled[slot] = bindings.props[slot].enabled;
  }
  return enabled;
}

function identOfProp(binding: ResolvedPropBinding): string {
  return binding.enabled ? binding.ident : defaultIdentOf(binding.slot);
}

function identOfTag(binding: ResolvedTagBinding): string {
  return binding.enabled ? binding.ident : TAG_SPECS[binding.slot].defaultIdent;
}

const DEFAULT_SYNCED_AUTHOR_PAGE: SnapshotPageCandidate = {
  entityId: 501,
  uuid: 'author-501',
  title: 'Martin Kleppmann',
  aliases: [],
  tagIdents: [],
  effectiveTagIdents: new Set(),
};

function makeEmptySnapshot(partial: Partial<GraphSnapshot> = {}): GraphSnapshot {
  const hasAnchoredPages = (partial.pagesBySourceAnchor?.size ?? 0) > 0;
  const defaultAllPages =
    partial.allPages !== undefined
      ? partial.allPages
      : hasAnchoredPages
        ? [DEFAULT_SYNCED_AUTHOR_PAGE]
        : [];
  const defaultPagesByLowerTitle =
    partial.pagesByLowerTitle !== undefined
      ? partial.pagesByLowerTitle
      : hasAnchoredPages
        ? new Map([['martin kleppmann', [DEFAULT_SYNCED_AUTHOR_PAGE]]])
        : new Map();

  return {
    schema: {
      propertiesByIdent: new Map(),
      tagsByIdent: new Map(),
    },
    configPage: null,
    pagesBySourceAnchor: new Map(),
    managedBlocksBySourceAnchor: new Map(),
    containersByPageAndRole: new Map(),
    ...partial,
    allPages: defaultAllPages,
    pagesByLowerTitle: defaultPagesByLowerTitle,
    pagesByLowerAlias: partial.pagesByLowerAlias ?? new Map(),
  };
}

function makeDocMeta(overrides: Partial<RemoteDocumentMeta> = {}): RemoteDocumentMeta {
  return {
    sourceId: 'readwise-reader',
    remoteDocId: 'doc-100',
    title: 'Distributed Systems',
    authors: ['Martin Kleppmann'],
    sourceUrl: 'https://example.com/ddia',
    publication: 'O Reilly',
    summary: 'Data-intensive applications',
    publishedDate: '2026-12-01',
    savedAt: '2026-12-05T10:00:00Z',
    tags: [],
    sourceItemUrl: 'https://read.readwise.io/read/doc-100',
    location: 'later',
    category: 'article',
    updatedAt: '2026-12-05T10:05:00Z',
    ...overrides,
  };
}

function makeHighlight(overrides: Partial<RemoteHighlight> = {}): RemoteHighlight {
  return {
    sourceId: 'readwise-reader',
    remoteHighlightId: 'hl-1',
    text: 'Consensus is hard\nreally hard',
    note: '',
    tags: [],
    sourceItemUrl: 'https://read.readwise.io/read/hl-1',
    sortOrder: {
      locationOffset: 10,
      createdAt: '2026-12-05T10:01:00Z',
      remoteHighlightId: 'hl-1',
    },
    updatedAt: '2026-12-05T10:01:00Z',
    ...overrides,
  };
}

function makeSyncedPage(
  doc: RemoteDocumentMeta,
  bindings: ResolvedBindings,
  opts: {
    entityId?: number;
    pageTitle?: string;
    authorIds?: readonly number[];
    tagIds?: readonly number[];
    extraSourceAnchors?: readonly AnchorKey[];
    extraFpSegments?: ReadonlyMap<string, string>;
    overrideTagIdents?: readonly string[];
    overridePublicProps?: Map<string, unknown>;
    syncBaseline?: SyncBaselineV1 | null;
  } = {},
): SnapshotAnchoredPage {
  const docAnchor = makeAnchorKey(doc.sourceId, 'doc', doc.remoteDocId);
  const enabledProps = propEnablementFromBindings(bindings);
  const publicProps =
    opts.overridePublicProps ??
    new Map<string, unknown>([
      [identOfProp(bindings.props.title), doc.title],
      [identOfProp(bindings.props.author), opts.authorIds ?? [501]],
      [identOfProp(bindings.props.sourceUrl), doc.sourceUrl],
      [identOfProp(bindings.props.publication), doc.publication],
      [identOfProp(bindings.props.summary), doc.summary],
      [identOfProp(bindings.props.publishedDate), doc.publishedDate],
      [identOfProp(bindings.props.savedAt), doc.savedAt ? Date.parse(doc.savedAt) : null],
      ...(bindings.props.folioSources.enabled
        ? [[identOfProp(bindings.props.folioSources), [SOURCE_DISPLAY_NAMES[doc.sourceId]]] as const]
        : []),
      [identOfProp(bindings.props.readerUrl), doc.sourceItemUrl],
    ]);

  if (bindings.props.readwiseTags.enabled && doc.tags.length > 0 && !opts.overridePublicProps) {
    publicProps.set(bindings.props.readwiseTags.ident, opts.tagIds ?? [601]);
  }
  for (const [k, v] of Array.from(publicProps.entries())) {
    if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) {
      publicProps.delete(k);
    }
  }

  const fpMap = new Map<string, string>(opts.extraFpSegments);
  fpMap.set(doc.sourceId, computeDocFingerprint(doc, enabledProps));

  let defaultSyncBaseline: SyncBaselineV1 | null = null;
  if (opts.syncBaseline !== undefined) {
    defaultSyncBaseline = opts.syncBaseline;
  } else {
    const sourceEntries: Record<string, readonly string[]> = {};
    if (bindings.props.author.enabled && doc.authors.length > 0) {
      const authorIds = opts.authorIds ?? [501];
      sourceEntries[identOfProp(bindings.props.author)] = authorIds.map((id) =>
        id === 501 ? 'author-501' : `eid:${id}`,
      );
    }
    if (bindings.props.folioSources.enabled) {
      sourceEntries[identOfProp(bindings.props.folioSources)] = [SOURCE_DISPLAY_NAMES[doc.sourceId]];
    }
    if (Object.keys(sourceEntries).length > 0) {
      defaultSyncBaseline = {
        v: 1,
        sources: {
          [doc.sourceId]: sourceEntries,
        },
      };
    }
  }

  return {
    entityId: opts.entityId ?? 100,
    uuid: `page-uuid-${opts.entityId ?? 100}`,
    title: opts.pageTitle ?? doc.title,
    sourceAnchors: [docAnchor, ...(opts.extraSourceAnchors ?? [])],
    tagIdents:
      opts.overrideTagIdents ??
      (bindings.tags.reference.enabled ? [bindings.tags.reference.ident] : []),
    syncFingerprint: formatPageFingerprints(fpMap),
    syncBaseline: defaultSyncBaseline,
    publicProps,
  };
}

describe('reconcileDocument — INTENT.md Section 3 9-row behavior matrix', () => {
  it('Row 1: Remote unchanged -> strict No-op (0 ops)', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const hl = makeHighlight({ note: 'Note line 1\nline 2' });
    const page = makeSyncedPage(doc, bindings);

    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hl.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map<AnchorKey, SnapshotManagedBlock>([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'note-uuid-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Doc note text',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(bindings.tags.documentNote)],
            syncFingerprint: docNoteFp('Doc note text', enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-uuid-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), hl.sourceItemUrl]]),
          },
        ],
        [
          hlNoteAnchor,
          {
            entityId: 203,
            uuid: 'hln-uuid-203',
            pageEntityId: 100,
            parentEntityId: 202,
            title: hl.note,
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint(hl.note),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const bundle: RemoteDocBundle = {
      doc,
      documentNotes: [
        {
          sourceId: 'readwise-reader',
          remoteNoteId: doc.remoteDocId,
          text: 'Doc note text',
          updatedAt: '2026-12-05T10:05:00Z',
        },
      ],
      highlights: [hl],
      isCompleteChildrenSnapshot: true,
    };

    const plan = await reconcileDocument(bundle, { snapshot, bindings });
    expect(plan.isNoOp).toBe(true);
    expect(plan.ops).toEqual([]);
  });

  it('Row 2: New Document Note and new Highlight (with Highlight Note) inserted into containers', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: false },
    });
    const doc = makeDocMeta();
    const hl = makeHighlight({ note: 'First thought\nSecond line' });

    const bundle: RemoteDocBundle = {
      doc,
      documentNotes: [
        {
          sourceId: 'readwise-reader',
          remoteNoteId: doc.remoteDocId,
          text: 'Overall summary note\nwith newline',
          updatedAt: '2026-12-05T10:05:00Z',
        },
      ],
      highlights: [hl],
      isCompleteChildrenSnapshot: true,
    };

    const plan = await reconcileDocument(bundle, {
      snapshot: makeEmptySnapshot(),
      bindings,
    });

    expect(plan.isNoOp).toBe(false);
    expect(plan.ops[0]).toEqual({
      kind: 'create-node-page',
      tempId: 'node-page:1',
      title: 'Martin Kleppmann',
      tagIdents: [],
    });
    expect(plan.ops[1]?.kind).toBe('create-reference-page');
    if (plan.ops[1]?.kind === 'create-reference-page') {
      expect(plan.ops[1].customUuid).toBe(
        await generateDeterministicUuidV5(makeAnchorKey('readwise-reader', 'doc', doc.remoteDocId)),
      );
      expect(plan.ops[1].tagIdents).toEqual([identOfTag(bindings.tags.reference)]);
      const savedAtWrite = plan.ops[1].propertyWrites.find(
        (w) => w.propIdent === identOfProp(bindings.props.savedAt),
      );
      expect(savedAtWrite?.value).toBe(Date.parse(doc.savedAt!));
    }

    const insertOps = plan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps).toHaveLength(2);

    const docNoteInsert = insertOps[0]!;
    expect(docNoteInsert.position).toBe('last');
    expect(docNoteInsert.nodes[0]?.containerRole).toBe(CONTAINER_ROLES.documentNotes);
    expect(docNoteInsert.nodes[0]?.title).toBe('Document Notes');
    expect(docNoteInsert.nodes[0]?.children[0]?.title).toBe('Overall summary note\nwith newline');
    expect(docNoteInsert.nodes[0]?.children[0]?.tagIdents).toEqual([identOfTag(bindings.tags.documentNote)]);

    const hlInsert = insertOps[1]!;
    expect(hlInsert.position).toBe('last');
    expect(hlInsert.nodes[0]?.containerRole).toBe(CONTAINER_ROLES.highlights);
    expect(hlInsert.nodes[0]?.children[0]?.tagIdents).toEqual([identOfTag(bindings.tags.highlight)]);
    expect(hlInsert.nodes[0]?.children[0]?.children).toHaveLength(1);
    expect(hlInsert.nodes[0]?.children[0]?.children[0]?.title).toBe('First thought\nSecond line');
    expect(hlInsert.nodes[0]?.children[0]?.children[0]?.tagIdents).toEqual([]);
  });

  it('Row 3: Remote adds Highlight Note to existing Highlight -> insert-block-tree position="first" above Local Blocks', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const hl = makeHighlight({ note: 'New annotation\nline 2' });
    const page = makeSyncedPage(doc, bindings);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hl.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map([
        [
          hlAnchor,
          {
            entityId: 301,
            uuid: 'hl-uuid-301',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), hl.sourceItemUrl]]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [hl], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );

    expect(plan.ops).toHaveLength(1);
    const insertOp = plan.ops[0]!;
    expect(insertOp.kind).toBe('insert-block-tree');
    if (insertOp.kind === 'insert-block-tree') {
      expect(insertOp.parent).toEqual({ kind: 'existing', entityId: 301, uuid: 'hl-uuid-301' });
      expect(insertOp.position).toBe('first');
      expect(insertOp.nodes).toHaveLength(1);
      expect(insertOp.nodes[0]?.title).toBe('New annotation\nline 2');
      expect(insertOp.nodes[0]?.tagIdents).toEqual([]);
      expect(insertOp.nodes[0]?.sourceAnchor).toBe(hlNoteAnchor);
      expect(insertOp.nodes[0]?.customUuid).toBe(await generateDeterministicUuidV5(hlNoteAnchor));
    }
  });

  it('Row 4: Remote edits Document Note, Highlight, and Highlight Note -> in-place update preserving newlines', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const oldHl = makeHighlight({ text: 'Old highlight', note: 'Old note' });
    const newHl = makeHighlight({ text: 'Updated highlight\nline 2', note: 'Updated note\nline 2' });
    const page = makeSyncedPage(doc, bindings);

    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', oldHl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', oldHl.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Old doc note',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(bindings.tags.documentNote)],
            syncFingerprint: docNoteFp('Old doc note', enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: oldHl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(oldHl, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), oldHl.sourceItemUrl]]),
          },
        ],
        [
          hlNoteAnchor,
          {
            entityId: 203,
            uuid: 'hln-203',
            pageEntityId: 100,
            parentEntityId: 202,
            title: oldHl.note,
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint(oldHl.note),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'New doc note\nline 2',
            updatedAt: '2026-12-05T11:00:00Z',
          },
        ],
        highlights: [newHl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    expect(plan.ops).toEqual([
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        title: 'New doc note\nline 2',
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        fingerprint: docNoteFp('New doc note\nline 2', enabledProps),
      },
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
        title: 'Updated highlight\nline 2',
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
        fingerprint: computeHighlightFingerprint(newHl, enabledProps),
      },
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 203, uuid: 'hln-203' },
        title: 'Updated note\nline 2',
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 203, uuid: 'hln-203' },
        fingerprint: computeTextBlockFingerprint('Updated note\nline 2'),
      },
    ]);
  });

  it('Row 5: Remote clears Document Note and Highlight Note -> updates title to "" without deleting blocks', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const hl = makeHighlight({ note: '' });
    const page = makeSyncedPage(doc, bindings);

    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hl.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Had doc note',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(bindings.tags.documentNote)],
            syncFingerprint: docNoteFp('Had doc note', enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), hl.sourceItemUrl]]),
          },
        ],
        [
          hlNoteAnchor,
          {
            entityId: 203,
            uuid: 'hln-203',
            pageEntityId: 100,
            parentEntityId: 202,
            title: 'Had highlight note',
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint('Had highlight note'),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [hl], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );

    expect(plan.ops).toEqual([
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        title: '',
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        fingerprint: docNoteFp('', enabledProps),
      },
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 203, uuid: 'hln-203' },
        title: '',
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 203, uuid: 'hln-203' },
        fingerprint: computeTextBlockFingerprint(''),
      },
    ]);
  });

  it('Row 6: User renames #Reference page locally -> never renames page title, only updates Title property', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const oldDoc = makeDocMeta({ title: 'Original Title' });
    const newDoc = makeDocMeta({ title: 'Remote Updated Title' });
    const authorPage: SnapshotPageCandidate = {
      entityId: 501,
      uuid: 'author-501',
      title: 'Martin Kleppmann',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };

    const page = makeSyncedPage(oldDoc, bindings, {
      pageTitle: 'My Custom Local Page Name',
      authorIds: [501],
    });

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      allPages: [authorPage],
      pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
    });

    const plan = await reconcileDocument(
      { doc: newDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );

    expect(plan.ops.some((op) => op.kind === 'update-block-title')).toBe(false);
    expect(plan.ops).toEqual([
      {
        kind: 'upsert-properties',
        target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
        writes: [
          {
            propIdent: identOfProp(bindings.props.title),
            value: 'Remote Updated Title',
            mode: 'scalar',
          },
        ],
      },
      {
        kind: 'commit-fingerprint',
        target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
        fingerprint: formatPageFingerprints(
          new Map([['readwise-reader', computeDocFingerprint(newDoc, enabledProps)]]),
        ),
      },
    ]);
  });

  it('Row 7: User renames, collapses, or moves Container Block within page -> reuses container by role', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: false },
    });
    const doc = makeDocMeta();
    const newHl = makeHighlight({ remoteHighlightId: 'hl-new', text: 'Brand new highlight' });
    const page = makeSyncedPage(doc, bindings);

    const renamedContainer: SnapshotContainerBlock = {
      entityId: 777,
      uuid: 'container-777',
      pageEntityId: 100,
      parentEntityId: 100,
      role: CONTAINER_ROLES.highlights,
      title: 'My Custom Renamed Highlights Section',
    };

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      containersByPageAndRole: new Map([
        [makeContainerMapKey(100, CONTAINER_ROLES.highlights), renamedContainer],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [newHl], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );

    expect(plan.ops).toHaveLength(1);
    const op = plan.ops[0]!;
    expect(op.kind).toBe('insert-block-tree');
    if (op.kind === 'insert-block-tree') {
      expect(op.parent).toEqual({ kind: 'existing', entityId: 777, uuid: 'container-777' });
      expect(op.position).toBe('last');
      expect(op.nodes).toHaveLength(1);
      expect(op.nodes[0]?.containerRole).toBeNull();
      expect(op.nodes[0]?.title).toBe('Brand new highlight');
    }
  });

  it('Row 8: User moves Highlight across pages -> updates moved Highlight & adds Highlight Note in place, new items go to #Reference container', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const movedHlOld = makeHighlight({ remoteHighlightId: 'hl-moved', text: 'Old moved text', note: '' });
    const movedHlNew = makeHighlight({
      remoteHighlightId: 'hl-moved',
      text: 'Updated moved text',
      note: 'Added note on moved hl',
    });
    const freshHl = makeHighlight({ remoteHighlightId: 'hl-fresh', text: 'Fresh highlight' });
    const page = makeSyncedPage(doc, bindings);

    const movedAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-moved');
    const container: SnapshotContainerBlock = {
      entityId: 777,
      uuid: 'container-777',
      pageEntityId: 100,
      parentEntityId: 100,
      role: CONTAINER_ROLES.highlights,
      title: 'Highlights',
    };

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      containersByPageAndRole: new Map([
        [makeContainerMapKey(100, CONTAINER_ROLES.highlights), container],
      ]),
      managedBlocksBySourceAnchor: new Map([
        [
          movedAnchor,
          {
            entityId: 909,
            uuid: 'moved-hl-909',
            pageEntityId: 9999,
            parentEntityId: 9999,
            title: movedHlOld.text,
            sourceAnchors: [movedAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(movedHlOld, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), movedHlOld.sourceItemUrl]]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [movedHlNew, freshHl], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );

    expect(plan.ops[0]).toEqual({
      kind: 'update-block-title',
      target: { kind: 'existing', entityId: 909, uuid: 'moved-hl-909' },
      title: 'Updated moved text',
    });
    expect(plan.ops[1]?.kind).toBe('commit-fingerprint');
    expect(plan.ops[2]?.kind).toBe('insert-block-tree');
    if (plan.ops[2]?.kind === 'insert-block-tree') {
      expect(plan.ops[2].parent).toEqual({ kind: 'existing', entityId: 909, uuid: 'moved-hl-909' });
      expect(plan.ops[2].position).toBe('first');
      expect(plan.ops[2].nodes[0]?.title).toBe('Added note on moved hl');
    }
    expect(plan.ops[3]?.kind).toBe('insert-block-tree');
    if (plan.ops[3]?.kind === 'insert-block-tree') {
      expect(plan.ops[3].parent).toEqual({ kind: 'existing', entityId: 777, uuid: 'container-777' });
      expect(plan.ops[3].position).toBe('last');
      expect(plan.ops[3].nodes).toHaveLength(1);
      expect(plan.ops[3].nodes[0]?.title).toBe('Fresh highlight');
    }
  });

  it('Row 9: Container deleted or moved out of page -> self-heals container for deleted items while updating surviving moved items in place', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const survivingHlOld = makeHighlight({ remoteHighlightId: 'hl-kept', text: 'Kept old' });
    const survivingHlNew = makeHighlight({ remoteHighlightId: 'hl-kept', text: 'Kept updated' });
    const deletedHl = makeHighlight({ remoteHighlightId: 'hl-deleted', text: 'Deleted with container' });
    const page = makeSyncedPage(doc, bindings);
    const docAnchor = page.sourceAnchors[0]!;
    const keptAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-kept');

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[docAnchor, page]]),
      containersByPageAndRole: new Map([
        [
          makeContainerMapKey(8888, CONTAINER_ROLES.highlights),
          {
            entityId: 778,
            uuid: 'moved-container-778',
            pageEntityId: 8888,
            parentEntityId: 8888,
            role: CONTAINER_ROLES.highlights,
            title: 'Highlights',
          },
        ],
      ]),
      managedBlocksBySourceAnchor: new Map([
        [
          keptAnchor,
          {
            entityId: 910,
            uuid: 'kept-hl-910',
            pageEntityId: 8888,
            parentEntityId: 778,
            title: survivingHlOld.text,
            sourceAnchors: [keptAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(survivingHlOld, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), survivingHlOld.sourceItemUrl]]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [],
        highlights: [survivingHlNew, deletedHl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    expect(plan.ops[0]).toEqual({
      kind: 'update-block-title',
      target: { kind: 'existing', entityId: 910, uuid: 'kept-hl-910' },
      title: 'Kept updated',
    });
    expect(plan.ops[1]?.kind).toBe('commit-fingerprint');

    const healOp = plan.ops[2]!;
    expect(healOp.kind).toBe('insert-block-tree');
    if (healOp.kind === 'insert-block-tree') {
      expect(healOp.parent).toEqual({ kind: 'existing', entityId: 100, uuid: 'page-uuid-100' });
      expect(healOp.position).toBe('last');
      expect(healOp.nodes).toHaveLength(1);
      expect(healOp.nodes[0]?.containerRole).toBe(CONTAINER_ROLES.highlights);
      expect(healOp.nodes[0]?.customUuid).toBe(
        await generateDeterministicUuidV5(makeContainerUuidSeed(docAnchor, CONTAINER_ROLES.highlights)),
      );
      expect(healOp.nodes[0]?.children).toHaveLength(1);
      expect(healOp.nodes[0]?.children[0]?.title).toBe('Deleted with container');
    }
  });
});

describe('reconcileDocument — Rebind-on-touch, zero-churn toggle, and bitmask guards', () => {
  it('Rebind-on-touch: backfills only missing new tag and missing new prop without rewriting fingerprint or touching old props', async () => {
    const oldBindings = makeDefaultBindings({ enabledProps: { readwiseTags: false } });
    const newBindings = makeDefaultBindings({
      enabledProps: { readwiseTags: false },
      tags: { reference: ':user.class/Literature' },
      props: { summary: ':user.property/abstract' },
    });

    const doc = makeDocMeta();
    const page = makeSyncedPage(doc, oldBindings);
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      { snapshot, bindings: newBindings },
    );

    expect(plan.ops).toEqual([
      {
        kind: 'add-tags',
        target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
        tagIdents: [':user.class/Literature'],
      },
      {
        kind: 'upsert-properties',
        target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
        writes: [
          {
            propIdent: ':user.property/abstract',
            value: doc.summary,
            mode: 'scalar',
          },
        ],
      },
    ]);
  });

  it('Toggling docTags / highlightTags produces 0 ops for tagless documents and tagless highlights', async () => {
    const propsOff = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindingsOff = makeDefaultBindings({ enabledProps: propsOff });
    const bindingsOn = makeDefaultBindings();

    const doc = makeDocMeta({ tags: [] });
    const hl = makeHighlight({ tags: [] });
    const page = makeSyncedPage(doc, bindingsOff);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map([
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindingsOff.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, propsOff),
            publicProps: new Map([[identOfProp(bindingsOff.props.readerUrl), hl.sourceItemUrl]]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [hl], isCompleteChildrenSnapshot: true },
      { snapshot, bindings: bindingsOn },
    );

    expect(plan.isNoOp).toBe(true);
    expect(plan.ops).toEqual([]);
  });

  it('1->0 guard: removes cleared prop on single-source page, preserves user-entered value on 0->0, and preserves shared prop on multi-source page', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: false },
    });
    const authorPage: SnapshotPageCandidate = {
      entityId: 501,
      uuid: 'author-501',
      title: 'Martin Kleppmann',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };

    const prevDoc = makeDocMeta({ summary: 'Will be cleared', publication: null });
    const nextDoc = makeDocMeta({ summary: null, publication: null });

    const singleSourceProps = new Map<string, unknown>([
      [identOfProp(bindings.props.title), prevDoc.title],
      [identOfProp(bindings.props.author), [501]],
      [identOfProp(bindings.props.sourceUrl), prevDoc.sourceUrl],
      [identOfProp(bindings.props.publication), 'User Manual Publication'],
      [identOfProp(bindings.props.summary), prevDoc.summary],
      [identOfProp(bindings.props.publishedDate), prevDoc.publishedDate],
      [identOfProp(bindings.props.savedAt), Date.parse(prevDoc.savedAt!)],
      [identOfProp(bindings.props.readerUrl), prevDoc.sourceItemUrl],
    ]);

    const singleSourcePage = makeSyncedPage(prevDoc, bindings, {
      overridePublicProps: singleSourceProps,
    });
    const singlePlan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[singleSourcePage.sourceAnchors[0]!, singleSourcePage]]),
          allPages: [authorPage],
          pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
        }),
        bindings,
      },
    );

    const removeOp = singlePlan.ops.find((op) => op.kind === 'remove-properties');
    expect(removeOp).toEqual({
      kind: 'remove-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      propIdents: [identOfProp(bindings.props.summary)],
    });

    const multiSourcePage = makeSyncedPage(prevDoc, bindings, {
      extraSourceAnchors: ['zotero:doc:z-1' as AnchorKey],
      extraFpSegments: new Map([['zotero', 'v1:1234567890abcdef:1f']]),
      overridePublicProps: new Map(singleSourceProps),
    });
    const multiPlan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[multiSourcePage.sourceAnchors[0]!, multiSourcePage]]),
          allPages: [authorPage],
          pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
        }),
        bindings,
      },
    );

    expect(multiPlan.ops.some((op) => op.kind === 'remove-properties')).toBe(false);
    const commitOp = multiPlan.ops.find((op) => op.kind === 'commit-fingerprint');
    expect(commitOp?.kind === 'commit-fingerprint').toBe(true);
    if (commitOp?.kind === 'commit-fingerprint') {
      expect(commitOp.fingerprint).toContain('zotero=v1:1234567890abcdef:1f');
    }
  });

  it('Rebind-on-touch on Highlight and Document Note backfills missing tag/prop without rewriting fingerprint', async () => {
    const enabledProps = createAllEnabledPropsMap();
    const oldBindings = makeDefaultBindings();
    const newBindings = makeDefaultBindings({
      tags: {
        documentNote: ':user.class/MyDocNote',
        highlight: ':user.class/MyHighlight',
      },
      props: {
        readerUrl: ':user.property/my-hl-url',
      },
    });

    const doc = makeDocMeta();
    const hl = makeHighlight({ tags: ['systems'] });
    const page = makeSyncedPage(doc, newBindings);
    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);

    const systemsTagPage: SnapshotPageCandidate = {
      entityId: 601,
      uuid: 'tag-601',
      title: 'systems',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      allPages: [DEFAULT_SYNCED_AUTHOR_PAGE, systemsTagPage],
      pagesByLowerTitle: new Map([
        ['martin kleppmann', [DEFAULT_SYNCED_AUTHOR_PAGE]],
        ['systems', [systemsTagPage]],
      ]),
      managedBlocksBySourceAnchor: new Map([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Note body',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(oldBindings.tags.documentNote)],
            syncFingerprint: docNoteFp('Note body', enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(oldBindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            syncBaseline: {
              v: 1,
              sources: {
                'readwise-reader': {
                  [identOfProp(oldBindings.props.readwiseTags)]: ['tag-601'],
                },
              },
            },
            publicProps: new Map<string, unknown>([
              [identOfProp(oldBindings.props.readwiseTags), [{ id: 601 }]],
              [identOfProp(oldBindings.props.readerUrl), hl.sourceItemUrl],
            ]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Note body',
            updatedAt: '2026-12-05T10:05:00Z',
          },
        ],
        highlights: [hl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings: newBindings },
    );

    expect(plan.ops).toEqual([
      {
        kind: 'add-tags',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        tagIdents: [':user.class/MyDocNote'],
      },
      {
        kind: 'add-tags',
        target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
        tagIdents: [':user.class/MyHighlight'],
      },
      {
        kind: 'upsert-properties',
        target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
        writes: [
          {
            propIdent: ':user.property/my-hl-url',
            value: hl.sourceItemUrl,
            mode: 'scalar',
          },
        ],
      },
    ]);
  });

  it('compares Datascript node ref objects and numeric journal-day dates without redundant writes on Path 3', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: false },
    });
    const authorPage: SnapshotPageCandidate = {
      entityId: 501,
      uuid: 'author-501',
      title: 'Martin Kleppmann',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const prevDoc = makeDocMeta({ summary: 'Old summary', publishedDate: '2026-12-01' });
    const nextDoc = makeDocMeta({ summary: 'New summary', publishedDate: '2026-12-01' });

    const page = makeSyncedPage(prevDoc, bindings, {
      overridePublicProps: new Map<string, unknown>([
        [identOfProp(bindings.props.title), prevDoc.title],
        [identOfProp(bindings.props.author), [{ id: 501 }]],
        [identOfProp(bindings.props.sourceUrl), prevDoc.sourceUrl],
        [identOfProp(bindings.props.publication), prevDoc.publication],
        [identOfProp(bindings.props.summary), prevDoc.summary],
        [identOfProp(bindings.props.publishedDate), 20261201],
        [identOfProp(bindings.props.savedAt), Date.parse(prevDoc.savedAt!)],
        [identOfProp(bindings.props.folioSources), ['Readwise']],
        [identOfProp(bindings.props.readerUrl), prevDoc.sourceItemUrl],
      ]),
    });

    const plan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
          allPages: [authorPage],
          pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
        }),
        bindings,
      },
    );

    const upsertOp = plan.ops.find((op) => op.kind === 'upsert-properties');
    expect(upsertOp).toEqual({
      kind: 'upsert-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      writes: [
        {
          propIdent: identOfProp(bindings.props.summary),
          value: 'New summary',
          mode: 'scalar',
        },
      ],
    });
  });

  it('handles highlight 1->0 tag removal and emits create-node-page before insert-block-tree for new highlight tags', async () => {
    const enabledProps = createAllEnabledPropsMap();
    const bindings = makeDefaultBindings();
    const doc = makeDocMeta();
    const page = makeSyncedPage(doc, bindings);

    const existingHlPrev = makeHighlight({ remoteHighlightId: 'hl-clear', tags: ['oldtag'] });
    const existingHlNext = makeHighlight({ remoteHighlightId: 'hl-clear', tags: [] });
    const newHlWithTag = makeHighlight({ remoteHighlightId: 'hl-tagged', tags: ['New/Tag'] });

    const clearAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-clear');
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map([
        [
          clearAnchor,
          {
            entityId: 310,
            uuid: 'hl-310',
            pageEntityId: 100,
            parentEntityId: 151,
            title: existingHlPrev.text,
            sourceAnchors: [clearAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(existingHlPrev, enabledProps),
            syncBaseline: {
              v: 1,
              sources: {
                'readwise-reader': {
                  [identOfProp(bindings.props.readwiseTags)]: ['eid:701'],
                },
              },
            },
            publicProps: new Map<string, unknown>([
              [identOfProp(bindings.props.readwiseTags), [701]],
              [identOfProp(bindings.props.readerUrl), existingHlPrev.sourceItemUrl],
            ]),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [],
        highlights: [existingHlNext, newHlWithTag],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    expect(plan.ops[0]).toEqual({
      kind: 'create-node-page',
      tempId: 'node-page:1',
      title: 'New/Tag',
      tagIdents: [],
    });
    expect(plan.ops[1]).toEqual({
      kind: 'remove-properties',
      target: { kind: 'existing', entityId: 310, uuid: 'hl-310' },
      propIdents: [identOfProp(bindings.props.readwiseTags)],
    });
    expect(plan.ops[2]?.kind).toBe('commit-sync-baseline');
    expect(plan.ops[3]).toEqual({
      kind: 'commit-fingerprint',
      target: { kind: 'existing', entityId: 310, uuid: 'hl-310' },
      fingerprint: computeHighlightFingerprint(existingHlNext, enabledProps),
    });
    expect(plan.ops[4]?.kind).toBe('insert-block-tree');
  });
});

describe('reconcileBatch — cross-document deduplication and performance', () => {
  it('deduplicates shared new node pages and colliding page titles across documents while keeping plans isolated', async () => {
    const bindings = makeDefaultBindings({
      authorClasses: [':user.class/Person'],
    });

    const bundleA: RemoteDocBundle = {
      doc: makeDocMeta({
        remoteDocId: 'doc-aaaaaa',
        title: 'Same Title',
        authors: ['Shared Author'],
        tags: ['systems'],
      }),
      documentNotes: [],
      highlights: [],
      isCompleteChildrenSnapshot: true,
    };
    const bundleB: RemoteDocBundle = {
      doc: makeDocMeta({
        remoteDocId: 'doc-bbbbbb',
        title: 'Same Title',
        authors: ['Shared Author', 'Second Author'],
        tags: ['systems'],
      }),
      documentNotes: [],
      highlights: [],
      isCompleteChildrenSnapshot: true,
    };

    const result = await reconcileBatch([bundleA, bundleB], {
      snapshot: makeEmptySnapshot(),
      bindings,
    });

    expect(result.plans).toHaveLength(2);
    expect(result.nodePageOps).toEqual([
      { kind: 'create-node-page', tempId: 'node-page:1', title: 'Shared Author', tagIdents: [':user.class/Person'] },
      { kind: 'create-node-page', tempId: 'node-page:2', title: 'systems', tagIdents: [] },
      { kind: 'create-node-page', tempId: 'node-page:3', title: 'Second Author', tagIdents: [':user.class/Person'] },
    ]);

    const allCreateNodeOps = result.plans.flatMap((p) =>
      p.ops.filter((op) => op.kind === 'create-node-page'),
    );
    expect(allCreateNodeOps).toHaveLength(5);
    expect(new Set(allCreateNodeOps.map((op) => op.tempId)).size).toBe(3);

    const createPageA = result.plans[0]!.ops.find((op) => op.kind === 'create-reference-page');
    const createPageB = result.plans[1]!.ops.find((op) => op.kind === 'create-reference-page');
    expect(createPageA?.kind === 'create-reference-page' && createPageA.title).toBe('Same Title');
    expect(createPageB?.kind === 'create-reference-page' && createPageB.title).toBe(
      'Same Title (bbbbbb)',
    );
  });

  it('perf: reconciles 500 synced docs + 2,500 highlights in strict No-op under 150ms with 0 ops', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });

    const pagesBySourceAnchor = new Map<AnchorKey, SnapshotAnchoredPage>();
    const managedBlocksBySourceAnchor = new Map<AnchorKey, SnapshotManagedBlock>();
    const bundles: RemoteDocBundle[] = [];

    let nextEntityId = 1000;
    for (let d = 0; d < 500; d += 1) {
      const doc = makeDocMeta({
        remoteDocId: `perf-doc-${d}`,
        title: `Performance Document ${d}`,
        sourceItemUrl: `https://read.readwise.io/read/perf-doc-${d}`,
      });
      const pageEntityId = nextEntityId++;
      const page = makeSyncedPage(doc, bindings, { entityId: pageEntityId });
      pagesBySourceAnchor.set(page.sourceAnchors[0]!, page);

      const highlights: RemoteHighlight[] = [];
      for (let h = 0; h < 5; h += 1) {
        const hl = makeHighlight({
          remoteHighlightId: `perf-hl-${d}-${h}`,
          text: `Highlight ${d}-${h} body content with enough text to be realistic`,
          note: h === 0 ? `Annotation for ${d}-${h}` : '',
          sourceItemUrl: `https://read.readwise.io/read/perf-hl-${d}-${h}`,
        });
        highlights.push(hl);

        const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
        const hlEntityId = nextEntityId++;
        managedBlocksBySourceAnchor.set(hlAnchor, {
          entityId: hlEntityId,
          uuid: `hl-uuid-${hlEntityId}`,
          pageEntityId,
          parentEntityId: pageEntityId,
          title: hl.text,
          sourceAnchors: [hlAnchor],
          tagIdents: [identOfTag(bindings.tags.highlight)],
          syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
          publicProps: new Map([[identOfProp(bindings.props.readerUrl), hl.sourceItemUrl]]),
        });

        if (hl.note.length > 0) {
          const hlNoteAnchor = makeAnchorKey(
            'readwise-reader',
            'highlight-note',
            hl.remoteHighlightId,
          );
          const noteEntityId = nextEntityId++;
          managedBlocksBySourceAnchor.set(hlNoteAnchor, {
            entityId: noteEntityId,
            uuid: `hln-uuid-${noteEntityId}`,
            pageEntityId,
            parentEntityId: hlEntityId,
            title: hl.note,
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint(hl.note),
            publicProps: new Map(),
          });
        }
      }

      bundles.push({
        doc,
        documentNotes: [],
        highlights,
        isCompleteChildrenSnapshot: true,
      });
    }

    const ctx: ReconcileContext = {
      snapshot: makeEmptySnapshot({
        pagesBySourceAnchor,
        managedBlocksBySourceAnchor,
      }),
      bindings,
    };

    const start = performance.now();
    const result = await reconcileBatch(bundles, ctx);
    const elapsedMs = performance.now() - start;

    const totalOps = result.plans.reduce((sum, p) => sum + p.ops.length, 0);
    expect(result.plans).toHaveLength(500);
    expect(totalOps).toBe(0);
    expect(result.plans.every((p) => p.isNoOp)).toBe(true);
    expect(elapsedMs).toBeLessThan(150);
  });
});

describe('reconcileDocument — block content escaping and raw-text fingerprints', () => {
  it('escapes new Document Notes, Highlights, and Highlight Notes while keeping raw-text fingerprints and 0-write No-op on matching fingerprint', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const rawDocNote = 'Author:: Tiago Forte\nSee [[prefix/page/test]]';
    const rawHighlight = 'Principle #1: Collapse [[prefix/page/test]] -> [[../test]]';
    const rawHighlightNote = 'foo:: bar\nstarting at #1';
    const hl = makeHighlight({ text: rawHighlight, note: rawHighlightNote });

    const bundle: RemoteDocBundle = {
      doc,
      documentNotes: [
        {
          sourceId: 'readwise-reader',
          remoteNoteId: doc.remoteDocId,
          text: rawDocNote,
          updatedAt: '2026-12-05T10:05:00Z',
        },
      ],
      highlights: [hl],
      isCompleteChildrenSnapshot: true,
    };

    const createPlan = await reconcileDocument(bundle, {
      snapshot: makeEmptySnapshot(),
      bindings,
    });

    const insertOps = createPlan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps).toHaveLength(2);

    const docNoteNode = insertOps[0]!.nodes[0]!.children[0]!;
    expect(docNoteNode.title).toBe('Author:\\: Tiago Forte\nSee \\[[prefix/page/test]]');
    expect(docNoteNode.syncFingerprint).toBe(docNoteFp(rawDocNote, enabledProps));

    const hlNode = insertOps[1]!.nodes[0]!.children[0]!;
    expect(hlNode.title).toBe('Principle \\#1: Collapse \\[[prefix/page/test]] -> \\[[../test]]');
    expect(hlNode.syncFingerprint).toBe(computeHighlightFingerprint(hl, enabledProps));

    const hlNoteNode = hlNode.children[0]!;
    expect(hlNoteNode.title).toBe('foo:\\: bar\nstarting at \\#1');
    expect(hlNoteNode.syncFingerprint).toBe(computeTextBlockFingerprint(rawHighlightNote));

    const page = makeSyncedPage(doc, bindings);
    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hl.remoteHighlightId);

    const syncedSnapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map<AnchorKey, SnapshotManagedBlock>([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: docNoteNode.title,
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(bindings.tags.documentNote)],
            syncFingerprint: docNoteFp(rawDocNote, enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hlNode.title,
            sourceAnchors: [hlAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), hl.sourceItemUrl]]),
          },
        ],
        [
          hlNoteAnchor,
          {
            entityId: 203,
            uuid: 'hln-203',
            pageEntityId: 100,
            parentEntityId: 202,
            title: hlNoteNode.title,
            sourceAnchors: [hlNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint(rawHighlightNote),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const noopPlan = await reconcileDocument(bundle, {
      snapshot: syncedSnapshot,
      bindings,
    });
    expect(noopPlan.isNoOp).toBe(true);
    expect(noopPlan.ops).toEqual([]);
  });

  it('compares existing block titles against escaped content on updates and skips redundant update-block-title when already escaped', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta();
    const page = makeSyncedPage(doc, bindings);

    const hlEdited = makeHighlight({
      remoteHighlightId: 'hl-edit',
      text: 'Principle #1: updated [[a/b]]',
      note: 'foo:: updated',
    });
    const hlAlreadyEscaped = makeHighlight({
      remoteHighlightId: 'hl-same-escaped',
      text: 'Principle #1: same',
      note: 'bar:: same',
      sourceItemUrl: 'https://read.readwise.io/read/hl-same-escaped-new-url',
    });

    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlEditAnchor = makeAnchorKey('readwise-reader', 'highlight', hlEdited.remoteHighlightId);
    const hlEditNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hlEdited.remoteHighlightId);
    const hlSameAnchor = makeAnchorKey('readwise-reader', 'highlight', hlAlreadyEscaped.remoteHighlightId);
    const hlSameNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', hlAlreadyEscaped.remoteHighlightId);

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      managedBlocksBySourceAnchor: new Map<AnchorKey, SnapshotManagedBlock>([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Old note',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [identOfTag(bindings.tags.documentNote)],
            syncFingerprint: docNoteFp('Old note', enabledProps),
            publicProps: new Map(),
          },
        ],
        [
          hlEditAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: 'Old highlight',
            sourceAnchors: [hlEditAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(
              makeHighlight({ remoteHighlightId: 'hl-edit', text: 'Old highlight' }),
              enabledProps,
            ),
            publicProps: new Map([[identOfProp(bindings.props.readerUrl), hlEdited.sourceItemUrl]]),
          },
        ],
        [
          hlEditNoteAnchor,
          {
            entityId: 203,
            uuid: 'hln-203',
            pageEntityId: 100,
            parentEntityId: 202,
            title: 'Old hl note',
            sourceAnchors: [hlEditNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint('Old hl note'),
            publicProps: new Map(),
          },
        ],
        [
          hlSameAnchor,
          {
            entityId: 204,
            uuid: 'hl-204',
            pageEntityId: 100,
            parentEntityId: 151,
            title: 'Principle \\#1: same',
            sourceAnchors: [hlSameAnchor],
            tagIdents: [identOfTag(bindings.tags.highlight)],
            syncFingerprint: computeHighlightFingerprint(
              makeHighlight({
                remoteHighlightId: 'hl-same-escaped',
                text: 'Principle #1: same',
                sourceItemUrl: 'https://read.readwise.io/read/hl-same-escaped-old-url',
              }),
              enabledProps,
            ),
            publicProps: new Map([
              [identOfProp(bindings.props.readerUrl), 'https://read.readwise.io/read/hl-same-escaped-old-url'],
            ]),
          },
        ],
        [
          hlSameNoteAnchor,
          {
            entityId: 205,
            uuid: 'hln-205',
            pageEntityId: 100,
            parentEntityId: 204,
            title: 'bar:\\: same',
            sourceAnchors: [hlSameNoteAnchor],
            tagIdents: [],
            syncFingerprint: computeTextBlockFingerprint('stale-fp'),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Author:: Alice\nNote #2',
            updatedAt: '2026-12-05T11:00:00Z',
          },
        ],
        highlights: [hlEdited, hlAlreadyEscaped],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    const titleUpdates = plan.ops.filter((op) => op.kind === 'update-block-title');
    expect(titleUpdates).toEqual([
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
        title: 'Author:\\: Alice\nNote \\#2',
      },
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
        title: 'Principle \\#1: updated \\[[a/b]]',
      },
      {
        kind: 'update-block-title',
        target: { kind: 'existing', entityId: 203, uuid: 'hln-203' },
        title: 'foo:\\: updated',
      },
    ]);
  });

  it('disambiguates new Reference page title when it collides with a new Author or Tag node page in the same batch', async () => {
    const bindings = makeDefaultBindings();
    const bundleA: RemoteDocBundle = {
      doc: makeDocMeta({
        remoteDocId: 'doc-pg0001',
        title: 'Paul Graham',
        authors: ['Paul Graham'],
        tags: ['AI'],
      }),
      documentNotes: [],
      highlights: [],
      isCompleteChildrenSnapshot: true,
    };
    const bundleB: RemoteDocBundle = {
      doc: makeDocMeta({
        remoteDocId: 'doc-ai0002',
        title: 'AI',
        authors: [],
        tags: [],
      }),
      documentNotes: [],
      highlights: [],
      isCompleteChildrenSnapshot: true,
    };

    const result = await reconcileBatch([bundleA, bundleB], {
      snapshot: makeEmptySnapshot(),
      bindings,
    });

    const refA = result.plans[0]!.ops.find((op) => op.kind === 'create-reference-page');
    const refB = result.plans[1]!.ops.find((op) => op.kind === 'create-reference-page');
    expect(refA?.kind === 'create-reference-page' && refA.title).toBe('Paul Graham (pg0001)');
    expect(refB?.kind === 'create-reference-page' && refB.title).toBe('AI (ai0002)');
  });

  it('populates targetPage for both newly created and existing anchored Reference pages', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const createdBundle: RemoteDocBundle = {
      doc: makeDocMeta({
        remoteDocId: 'doc-new-target',
        title: 'Fresh Article',
      }),
      documentNotes: [],
      highlights: [],
      isCompleteChildrenSnapshot: true,
    };

    const createdPlan = await reconcileDocument(createdBundle, {
      snapshot: makeEmptySnapshot(),
      bindings,
    });
    expect(createdPlan.targetPage).toEqual({
      kind: 'created',
      tempId: 'ref-page:readwise-reader:doc:doc-new-target',
      title: 'Fresh Article',
    });

    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-existing-target');
    const existingPage: SnapshotAnchoredPage = {
      entityId: 777,
      uuid: 'existing-ref-uuid-777',
      title: 'User Renamed Local Title',
      sourceAnchors: [docAnchor],
      tagIdents: [TAG_SPECS.reference.defaultIdent],
      syncFingerprint: formatPageFingerprints(
        new Map([
          [
            'readwise-reader',
            computeDocFingerprint(
              makeDocMeta({ remoteDocId: 'doc-existing-target', title: 'Remote Title' }),
              enabledProps,
            ),
          ],
        ]),
      ),
      publicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), 'Remote Title'],
      ]),
    };

    const existingPlan = await reconcileDocument(
      {
        doc: makeDocMeta({ remoteDocId: 'doc-existing-target', title: 'Remote Title' }),
        documentNotes: [],
        highlights: [],
        isCompleteChildrenSnapshot: true,
      },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map<AnchorKey, SnapshotAnchoredPage>([[docAnchor, existingPage]]),
        }),
        bindings,
      },
    );
    expect(existingPlan.targetPage).toEqual({
      kind: 'existing',
      entityId: 777,
      uuid: 'existing-ref-uuid-777',
      title: 'User Renamed Local Title',
    });
  });
});

describe('reconcileDocument — independent Tag and Property enablement', () => {
  it('omits tags (tagIdents: []) when tags are disabled while still writing enabled properties onto reference page and highlight blocks', async () => {
    const bindings = makeDefaultBindings({
      enabledTags: { reference: false, documentNote: false, highlight: false },
    });
    const doc = makeDocMeta({ tags: ['systems'] });
    const hl = makeHighlight({ tags: ['quote-tag'], note: 'Note' });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Doc note',
            updatedAt: '2026-12-05T10:05:00Z',
          },
        ],
        highlights: [hl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings },
    );

    const createRefOp = plan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRefOp?.kind).toBe('create-reference-page');
    if (createRefOp?.kind === 'create-reference-page') {
      expect(createRefOp.tagIdents).toEqual([]);
      expect(createRefOp.propertyWrites.length).toBeGreaterThan(0);
      expect(createRefOp.propertyWrites.some((w) => w.propIdent === defaultIdentOf('title'))).toBe(true);
    }

    const insertOps = plan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps).toHaveLength(2);
    const docNoteNode = insertOps[0]!.nodes[0]!.children[0]!;
    expect(docNoteNode.tagIdents).toEqual([]);

    const hlNode = insertOps[1]!.nodes[0]!.children[0]!;
    expect(hlNode.tagIdents).toEqual([]);
    expect(hlNode.propertyWrites.some((w) => w.propIdent === defaultIdentOf('readerUrl'))).toBe(true);
    expect(hlNode.propertyWrites.some((w) => w.propIdent === defaultIdentOf('readwiseTags'))).toBe(true);
  });

  it('skips disabled properties (never writes or removes historical values) and keeps remote-only edits to disabled props as No-op', async () => {
    const disabledSummaryProps: Partial<Record<PublicPropSlot, boolean>> = {
      summary: false,
      readerUrl: false,
    };
    const bindings = makeDefaultBindings({ enabledProps: disabledSummaryProps });
    const enabledProps = propEnablementFromBindings(bindings);
    const doc = makeDocMeta({ summary: 'Initial remote summary' });
    const hl = makeHighlight({ sourceItemUrl: 'https://read.readwise.io/read/hl-initial' });

    const page = makeSyncedPage(doc, bindings, {
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), doc.title],
        [defaultIdentOf('author'), [501]],
        [defaultIdentOf('sourceUrl'), doc.sourceUrl],
        [defaultIdentOf('publication'), doc.publication],
        [defaultIdentOf('summary'), 'Historical local summary'],
        [defaultIdentOf('publishedDate'), doc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(doc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), doc.sourceItemUrl],
      ]),
    });

    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const authorPage: SnapshotPageCandidate = {
      entityId: 501,
      uuid: 'author-501',
      title: 'Martin Kleppmann',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      allPages: [authorPage],
      pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
      managedBlocksBySourceAnchor: new Map([
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [TAG_SPECS.highlight.defaultIdent],
            syncFingerprint: computeHighlightFingerprint(hl, enabledProps),
            publicProps: new Map([
              [defaultIdentOf('readerUrl'), 'https://read.readwise.io/read/historical-url'],
            ]),
          },
        ],
      ]),
    });

    const remoteModifiedOnlyDisabled = makeDocMeta({ summary: 'Changed remote summary' });
    const hlModifiedOnlyDisabled = makeHighlight({
      sourceItemUrl: 'https://read.readwise.io/read/hl-changed',
    });

    const noopPlan = await reconcileDocument(
      { doc: remoteModifiedOnlyDisabled, documentNotes: [], highlights: [hlModifiedOnlyDisabled], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );
    expect(noopPlan.isNoOp).toBe(true);
    expect(noopPlan.ops).toEqual([]);

    const remoteClearedDisabled = makeDocMeta({ summary: null, publication: 'Updated Pub' });
    const updatePlan = await reconcileDocument(
      { doc: remoteClearedDisabled, documentNotes: [], highlights: [hlModifiedOnlyDisabled], isCompleteChildrenSnapshot: true },
      { snapshot, bindings },
    );
    expect(updatePlan.ops.some((op) => op.kind === 'remove-properties')).toBe(false);
    const upsertOp = updatePlan.ops.find((op) => op.kind === 'upsert-properties');
    expect(upsertOp?.kind === 'upsert-properties' && upsertOp.writes).toEqual([
      {
        propIdent: defaultIdentOf('publication'),
        value: 'Updated Pub',
        mode: 'scalar',
      },
    ]);
  });

  it('lazily backfills re-enabled tags and properties on next document hit', async () => {
    const disabledBindings = makeDefaultBindings({
      enabledTags: { reference: false, documentNote: false, highlight: false },
      enabledProps: { summary: false, readerUrl: false },
    });
    const reenabledBindings = makeDefaultBindings();
    const disabledPropMap = propEnablementFromBindings(disabledBindings);

    const doc = makeDocMeta({ summary: 'Now wanted summary' });
    const hl = makeHighlight({ sourceItemUrl: 'https://read.readwise.io/read/hl-wanted' });
    const page = makeSyncedPage(doc, disabledBindings, {
      overrideTagIdents: [],
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), doc.title],
        [defaultIdentOf('author'), [501]],
        [defaultIdentOf('sourceUrl'), doc.sourceUrl],
        [defaultIdentOf('publication'), doc.publication],
        [defaultIdentOf('publishedDate'), doc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(doc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), doc.sourceItemUrl],
      ]),
    });

    const docNoteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', hl.remoteHighlightId);
    const authorPage: SnapshotPageCandidate = {
      entityId: 501,
      uuid: 'author-501',
      title: 'Martin Kleppmann',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
      allPages: [authorPage],
      pagesByLowerTitle: new Map([['martin kleppmann', [authorPage]]]),
      managedBlocksBySourceAnchor: new Map([
        [
          docNoteAnchor,
          {
            entityId: 201,
            uuid: 'dn-201',
            pageEntityId: 100,
            parentEntityId: 150,
            title: 'Note body',
            sourceAnchors: [docNoteAnchor],
            tagIdents: [],
            syncFingerprint: docNoteFp('Note body', disabledPropMap),
            publicProps: new Map(),
          },
        ],
        [
          hlAnchor,
          {
            entityId: 202,
            uuid: 'hl-202',
            pageEntityId: 100,
            parentEntityId: 151,
            title: hl.text,
            sourceAnchors: [hlAnchor],
            tagIdents: [],
            syncFingerprint: computeHighlightFingerprint(hl, disabledPropMap),
            publicProps: new Map(),
          },
        ],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Note body',
            updatedAt: '2026-12-05T10:05:00Z',
          },
        ],
        highlights: [hl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings: reenabledBindings },
    );

    expect(plan.ops).toContainEqual({
      kind: 'add-tags',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      tagIdents: [TAG_SPECS.reference.defaultIdent],
    });
    expect(plan.ops).toContainEqual({
      kind: 'add-tags',
      target: { kind: 'existing', entityId: 201, uuid: 'dn-201' },
      tagIdents: [TAG_SPECS.documentNote.defaultIdent],
    });
    expect(plan.ops).toContainEqual({
      kind: 'add-tags',
      target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
      tagIdents: [TAG_SPECS.highlight.defaultIdent],
    });
    expect(plan.ops).toContainEqual({
      kind: 'upsert-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      writes: [
        {
          propIdent: defaultIdentOf('summary'),
          value: 'Now wanted summary',
          mode: 'scalar',
        },
      ],
    });
    expect(plan.ops).toContainEqual({
      kind: 'upsert-properties',
      target: { kind: 'existing', entityId: 202, uuid: 'hl-202' },
      writes: [
        {
          propIdent: defaultIdentOf('readerUrl'),
          value: 'https://read.readwise.io/read/hl-wanted',
          mode: 'scalar',
        },
      ],
    });
  });

  it('supports zero-enabled config (all 3 tags + all 11 props disabled) while maintaining page title, containers, and text blocks', async () => {
    const allPropsDisabled: Record<PublicPropSlot, boolean> = {
      title: false,
      author: false,
      sourceUrl: false,
      publication: false,
      summary: false,
      publishedDate: false,
      savedAt: false,
      doi: false,
      isbn: false,
      citationKey: false,
      folioSources: false,
      readwiseTags: false,
      readerUrl: false,
      zoteroTags: false,
      zoteroCollections: false,
      zoteroUrl: false,
    };
    const bindings = makeDefaultBindings({
      enabledTags: { reference: false, documentNote: false, highlight: false },
      enabledProps: allPropsDisabled,
    });

    const doc = makeDocMeta({ tags: ['ignored-tag'] });
    const hl = makeHighlight({ tags: ['ignored-hl-tag'], note: 'Annotation' });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Doc note body',
            updatedAt: '2026-12-05T10:05:00Z',
          },
        ],
        highlights: [hl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings },
    );

    expect(plan.ops.some((op) => op.kind === 'create-node-page')).toBe(false);
    const createRefOp = plan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRefOp?.kind).toBe('create-reference-page');
    if (createRefOp?.kind === 'create-reference-page') {
      expect(createRefOp.title).toBe(doc.title);
      expect(createRefOp.tagIdents).toEqual([]);
      expect(createRefOp.propertyWrites).toEqual([]);
    }

    const insertOps = plan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps).toHaveLength(2);
    expect(insertOps[0]!.nodes[0]!.children[0]!.title).toBe('Doc note body');
    expect(insertOps[0]!.nodes[0]!.children[0]!.tagIdents).toEqual([]);
    expect(insertOps[1]!.nodes[0]!.children[0]!.title).toBe(hl.text);
    expect(insertOps[1]!.nodes[0]!.children[0]!.tagIdents).toEqual([]);
    expect(insertOps[1]!.nodes[0]!.children[0]!.propertyWrites).toEqual([]);
  });
});

describe('reconcileDocument — U3 multi-slot union, default tag merge, and #DocumentNote props', () => {
  it('deduplicates multi-slot node·many union, merges default Tags on same-title new page, handles partial and full-empty removal', async () => {
    const sharedTagsIdent = defaultIdentOf('zoteroTags');
    const bindings = makeDefaultBindings({
      props: {
        zoteroCollections: sharedTagsIdent,
      },
      nodeDefaultTags: {
        zoteroTags: { classes: [':user.class/Topic', ':user.class/Folder'], defaultTag: ':user.class/Topic' },
        zoteroCollections: { classes: [':user.class/Topic', ':user.class/Folder'], defaultTag: ':user.class/Folder' },
      },
    });
    const enabledProps = propEnablementFromBindings(bindings);
    const existingShared: SnapshotPageCandidate = {
      entityId: 801,
      uuid: 'page-a',
      title: 'Shared',
      aliases: [],
      tagIdents: [':user.class/Topic'],
      effectiveTagIdents: new Set([':user.class/Topic']),
    };

    const docInitial = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'Z1',
      authors: [],
      tags: ['Shared', 'AI'],
      collections: [{ segments: ['Shared'] }, { segments: ['AI'] }],
      sourceItemUrl: 'zotero://select/library/items/Z1',
    });

    const createPlan = await reconcileDocument(
      { doc: docInitial, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          allPages: [existingShared],
          pagesByLowerTitle: new Map([['shared', [existingShared]]]),
        }),
        bindings,
      },
    );

    const createNodeOps = createPlan.ops.filter((op) => op.kind === 'create-node-page');
    expect(createNodeOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'AI',
        tagIdents: [':user.class/Topic', ':user.class/Folder'],
      },
    ]);
    expect(createPlan.ops.some((op) => op.kind === 'add-tags')).toBe(false);

    const createRefOp = createPlan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRefOp?.kind).toBe('create-reference-page');
    if (createRefOp?.kind === 'create-reference-page') {
      const tagWrites = createRefOp.propertyWrites.filter((w) => w.propIdent === sharedTagsIdent);
      expect(tagWrites).toHaveLength(1);
      expect(tagWrites[0]?.nodeRefs).toEqual([
        { kind: 'existing', entityId: 801, uuid: 'page-a' },
        { kind: 'temp', tempId: 'node-page:1' },
      ]);
      expect(tagWrites[0]?.reset).toBe(true);
    }

    const existingAi: SnapshotPageCandidate = {
      entityId: 802,
      uuid: 'page-ai',
      title: 'AI',
      aliases: [],
      tagIdents: [':user.class/Topic', ':user.class/Folder'],
      effectiveTagIdents: new Set([':user.class/Topic', ':user.class/Folder']),
    };
    const docAnchor = makeAnchorKey('zotero', 'doc', 'Z1');
    const syncedPage: SnapshotAnchoredPage = {
      entityId: 100,
      uuid: 'page-z1',
      title: docInitial.title,
      sourceAnchors: [docAnchor],
      tagIdents: [TAG_SPECS.reference.defaultIdent],
      syncFingerprint: formatPageFingerprints(
        new Map([['zotero', computeDocFingerprint(docInitial, enabledProps)]]),
      ),
      syncBaseline: {
        v: 1,
        sources: {
          zotero: {
            [sharedTagsIdent]: ['page-a', 'page-ai'],
            [defaultIdentOf('folioSources')]: ['Zotero'],
          },
        },
      },
      publicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), docInitial.title],
        [defaultIdentOf('sourceUrl'), docInitial.sourceUrl],
        [defaultIdentOf('publication'), docInitial.publication],
        [defaultIdentOf('summary'), docInitial.summary],
        [defaultIdentOf('publishedDate'), docInitial.publishedDate],
        [defaultIdentOf('folioSources'), ['Zotero']],
        [defaultIdentOf('savedAt'), Date.parse(docInitial.savedAt!)],
        [defaultIdentOf('zoteroUrl'), docInitial.sourceItemUrl],
        [sharedTagsIdent, [801, 802]],
      ]),
    };

    const docPartialRemoved = makeDocMeta({
      ...docInitial,
      tags: [],
      collections: [{ segments: ['Shared'] }, { segments: ['AI'] }],
    });
    const partialPlan = await reconcileDocument(
      { doc: docPartialRemoved, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[docAnchor, syncedPage]]),
          allPages: [existingShared, existingAi],
          pagesByLowerTitle: new Map([
            ['shared', [existingShared]],
            ['ai', [existingAi]],
          ]),
        }),
        bindings,
      },
    );
    expect(partialPlan.ops.some((op) => op.kind === 'upsert-properties')).toBe(false);
    expect(partialPlan.ops.some((op) => op.kind === 'remove-properties')).toBe(false);

    const docAllRemoved = makeDocMeta({
      ...docInitial,
      tags: [],
      collections: [],
    });
    const fullRemovePlan = await reconcileDocument(
      { doc: docAllRemoved, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[docAnchor, syncedPage]]),
          allPages: [existingShared, existingAi],
          pagesByLowerTitle: new Map([
            ['shared', [existingShared]],
            ['ai', [existingAi]],
          ]),
        }),
        bindings,
      },
    );
    expect(fullRemovePlan.ops.find((op) => op.kind === 'remove-properties')).toEqual({
      kind: 'remove-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-z1' },
      propIdents: [sharedTagsIdent],
    });
  });

  it('emits add-tags in a later batch document when another slot adds a second default Tag to an already-planned node page', async () => {
    const sharedTagsIdent = defaultIdentOf('zoteroTags');
    const bindings = makeDefaultBindings({
      props: { zoteroCollections: sharedTagsIdent },
      nodeDefaultTags: {
        zoteroTags: { classes: [':user.class/Topic', ':user.class/Folder'], defaultTag: ':user.class/Topic' },
        zoteroCollections: { classes: [':user.class/Topic', ':user.class/Folder'], defaultTag: ':user.class/Folder' },
      },
    });
    const doc1 = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'Z1',
      authors: [],
      tags: ['AI'],
      collections: [],
    });
    const doc2 = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'Z2',
      authors: [],
      tags: [],
      collections: [{ segments: ['AI'] }],
    });

    const batch = await reconcileBatch(
      [
        { doc: doc1, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
        { doc: doc2, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      ],
      { snapshot: makeEmptySnapshot(), bindings },
    );

    expect(batch.nodePageOps).toEqual([
      {
        kind: 'create-node-page',
        tempId: 'node-page:1',
        title: 'AI',
        tagIdents: [':user.class/Topic', ':user.class/Folder'],
      },
    ]);
    expect(batch.plans[0]!.ops[0]).toEqual({
      kind: 'create-node-page',
      tempId: 'node-page:1',
      title: 'AI',
      tagIdents: [':user.class/Topic'],
    });
    expect(batch.plans[1]!.ops).toContainEqual({
      kind: 'add-tags',
      target: { kind: 'temp', tempId: 'node-page:1' },
      tagIdents: [':user.class/Folder'],
    });
  });

  it('writes and updates Zotero URL on #DocumentNote and does not run Readwise fallback doc-note clear for Zotero', async () => {
    const bindings = makeDefaultBindings();
    const enabledProps = propEnablementFromBindings(bindings);
    const zoteroUrlIdent = defaultIdentOf('zoteroUrl');
    const doc = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'Z10',
      authors: [],
      sourceItemUrl: 'zotero://select/library/items/Z10',
    });

    const noteAnchor = makeAnchorKey('zotero', 'doc-note', 'NOTE1');
    const createPlan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'zotero',
            remoteNoteId: 'NOTE1',
            text: 'Zotero note body',
            sourceItemUrl: 'zotero://select/library/items/NOTE1',
            updatedAt: '2026-12-18T00:00:00Z',
          },
        ],
        highlights: [],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings },
    );
    const insertOp = createPlan.ops.find((op) => op.kind === 'insert-block-tree');
    expect(insertOp?.kind).toBe('insert-block-tree');
    if (insertOp?.kind === 'insert-block-tree') {
      const noteNode = insertOp.nodes[0]!.children[0]!;
      expect(noteNode.propertyWrites).toEqual([
        {
          propIdent: zoteroUrlIdent,
          value: 'zotero://select/library/items/NOTE1',
          mode: 'scalar',
        },
      ]);
      expect(noteNode.syncFingerprint).toBe(
        docNoteFp('Zotero note body', enabledProps, 'zotero', 'zotero://select/library/items/NOTE1'),
      );
    }

    const docAnchor = makeAnchorKey('zotero', 'doc', 'Z10');
    const fallbackAnchor = makeAnchorKey('zotero', 'doc-note', 'Z10');
    const page: SnapshotAnchoredPage = {
      entityId: 100,
      uuid: 'page-z10',
      title: doc.title,
      sourceAnchors: [docAnchor],
      tagIdents: [TAG_SPECS.reference.defaultIdent],
      syncFingerprint: formatPageFingerprints(
        new Map([['zotero', computeDocFingerprint(doc, enabledProps)]]),
      ),
      publicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), doc.title],
        [defaultIdentOf('sourceUrl'), doc.sourceUrl],
        [defaultIdentOf('publication'), doc.publication],
        [defaultIdentOf('summary'), doc.summary],
        [defaultIdentOf('publishedDate'), doc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(doc.savedAt!)],
        [zoteroUrlIdent, doc.sourceItemUrl],
      ]),
    };

    const updatePlan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'zotero',
            remoteNoteId: 'NOTE1',
            text: 'Zotero note body',
            sourceItemUrl: 'zotero://select/library/items/NOTE1-UPDATED',
            updatedAt: '2026-12-18T01:00:00Z',
          },
        ],
        highlights: [],
        isCompleteChildrenSnapshot: true,
      },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[docAnchor, page]]),
          managedBlocksBySourceAnchor: new Map<AnchorKey, SnapshotManagedBlock>([
            [
              noteAnchor,
              {
                entityId: 201,
                uuid: 'note-z1',
                pageEntityId: 100,
                parentEntityId: 150,
                title: 'Zotero note body',
                sourceAnchors: [noteAnchor],
                tagIdents: [TAG_SPECS.documentNote.defaultIdent],
                syncFingerprint: docNoteFp(
                  'Zotero note body',
                  enabledProps,
                  'zotero',
                  'zotero://select/library/items/NOTE1',
                ),
                publicProps: new Map([[zoteroUrlIdent, 'zotero://select/library/items/NOTE1']]),
              },
            ],
            [
              fallbackAnchor,
              {
                entityId: 202,
                uuid: 'note-fallback',
                pageEntityId: 100,
                parentEntityId: 150,
                title: 'Unrelated Zotero note',
                sourceAnchors: [fallbackAnchor],
                tagIdents: [TAG_SPECS.documentNote.defaultIdent],
                syncFingerprint: docNoteFp('Unrelated Zotero note', enabledProps, 'zotero', null),
                publicProps: new Map(),
              },
            ],
          ]),
        }),
        bindings,
      },
    );

    expect(updatePlan.ops).toContainEqual({
      kind: 'upsert-properties',
      target: { kind: 'existing', entityId: 201, uuid: 'note-z1' },
      writes: [
        {
          propIdent: zoteroUrlIdent,
          value: 'zotero://select/library/items/NOTE1-UPDATED',
          mode: 'scalar',
        },
      ],
    });
    expect(updatePlan.ops.some((op) => op.kind === 'update-block-title')).toBe(false);
  });

  it('reserves auto-created ancestor namespace page titles before resolving new Reference page title', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: true },
    });
    const doc = makeDocMeta({
      remoteDocId: 'doc-anc-1',
      title: 'Research',
      tags: ['Research/AI'],
    });
    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      { snapshot: makeEmptySnapshot(), bindings },
    );
    const refCreate = plan.ops.find((op) => op.kind === 'create-reference-page');
    expect(refCreate).toBeDefined();
    expect(refCreate?.kind === 'create-reference-page' && refCreate.title).not.toBe('Research');
  });
});

describe('reconcileDocument — duplicate anchor rejection', () => {
  it('rejects entire page with 0 ops and leaves sharedState untouched when Reference page anchor is duplicated', async () => {
    const bindings = makeDefaultBindings({
      enabledProps: { readwiseTags: true },
    });
    const doc = makeDocMeta({
      remoteDocId: 'doc-dup-1',
      title: 'Duplicated Paper',
      authors: ['New Unseen Author'],
      tags: ['BrandNewTag'],
    });
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', doc.remoteDocId);
    const page1 = makeSyncedPage(doc, bindings, {
      entityId: 401,
      pageTitle: 'Duplicated Paper',
    });
    const page2 = makeSyncedPage(doc, bindings, {
      entityId: 402,
      pageTitle: 'Duplicated Paper (Copy)',
    });
    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[docAnchor, page1]]),
      duplicatePagesByAnchor: new Map([[docAnchor, [page1, page2]]]),
    });
    const sharedState = createReconcileSharedState();

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Doc note should not be written',
            updatedAt: '2026-12-06T00:00:00Z',
          },
        ],
        highlights: [makeHighlight({ remoteHighlightId: 'hl-new', text: 'Should not write' })],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
      sharedState,
    );

    expect(plan.isNoOp).toBe(true);
    expect(plan.ops).toEqual([]);
    expect(plan.warnings).toEqual([]);
    expect(plan.targetPage).toEqual({
      kind: 'existing',
      entityId: 401,
      uuid: 'page-uuid-401',
      title: 'Duplicated Paper',
    });
    expect(plan.rejectedByDuplicatePage).toMatchObject({
      kind: 'page',
      sourceId: 'readwise-reader',
      key: docAnchor,
      remoteDocId: 'doc-dup-1',
      docTitle: 'Duplicated Paper',
      touchedInRun: true,
    });
    expect(plan.rejectedByDuplicatePage?.copies.map((c) => c.entityId)).toEqual([401, 402]);
    expect(plan.duplicateConflicts).toEqual([plan.rejectedByDuplicatePage]);
    expect(sharedState.batchReservedLowerTitles.size).toBe(0);
    expect(sharedState.nodePageState.plannedByKey.size).toBe(0);
  });

  it('skips new inserts and node-page ops for duplicated container role while still updating existing blocks and inserting into healthy container role', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: true };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta({ remoteDocId: 'doc-cdup', tags: [] });
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', doc.remoteDocId);
    const page = makeSyncedPage(doc, bindings, { entityId: 100 });

    const existingHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-existing');
    const existingHl: SnapshotManagedBlock = {
      entityId: 301,
      uuid: 'hl-301',
      pageEntityId: 100,
      parentEntityId: 701,
      title: 'Old highlight text',
      sourceAnchors: [existingHlAnchor],
      tagIdents: [identOfTag(bindings.tags.highlight)],
      syncFingerprint: computeHighlightFingerprint(
        makeHighlight({ remoteHighlightId: 'hl-existing', text: 'Old highlight text' }),
        enabledProps,
      ),
      publicProps: new Map([[identOfProp(bindings.props.readerUrl), 'https://read.readwise.io/read/hl-1']]),
    };

    const dupHlContainers: readonly SnapshotContainerBlock[] = [
      {
        entityId: 701,
        uuid: 'c-hl-701',
        pageEntityId: 100,
        parentEntityId: 100,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights',
      },
      {
        entityId: 702,
        uuid: 'c-hl-702',
        pageEntityId: 100,
        parentEntityId: 100,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights Copy',
      },
    ];
    const healthyDocNotesContainer: SnapshotContainerBlock = {
      entityId: 710,
      uuid: 'c-dn-710',
      pageEntityId: 100,
      parentEntityId: 100,
      role: CONTAINER_ROLES.documentNotes,
      title: 'Document Notes',
    };

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[docAnchor, page]]),
      managedBlocksBySourceAnchor: new Map([[existingHlAnchor, existingHl]]),
      containersByPageAndRole: new Map([
        [makeContainerMapKey(100, CONTAINER_ROLES.highlights), dupHlContainers[0]!],
        [makeContainerMapKey(100, CONTAINER_ROLES.documentNotes), healthyDocNotesContainer],
      ]),
      duplicateContainersByPageAndRole: new Map([
        [makeContainerMapKey(100, CONTAINER_ROLES.highlights), dupHlContainers],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: doc.remoteDocId,
            text: 'Fresh doc note goes into healthy container',
            updatedAt: '2026-12-06T00:00:00Z',
          },
        ],
        highlights: [
          makeHighlight({ remoteHighlightId: 'hl-existing', text: 'Updated existing highlight' }),
          makeHighlight({
            remoteHighlightId: 'hl-new',
            text: 'Skipped new highlight',
            tags: ['ShouldNotCreateNodePage'],
          }),
        ],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    expect(plan.rejectedByDuplicatePage).toBeUndefined();
    expect(plan.ops.some((op) => op.kind === 'create-node-page')).toBe(false);
    expect(plan.ops).toContainEqual({
      kind: 'update-block-title',
      target: { kind: 'existing', entityId: 301, uuid: 'hl-301' },
      title: 'Updated existing highlight',
    });
    const insertOps = plan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps).toHaveLength(1);
    expect(insertOps[0]?.kind === 'insert-block-tree' && insertOps[0].parent).toEqual({
      kind: 'existing',
      entityId: 710,
      uuid: 'c-dn-710',
    });
    expect(plan.duplicateConflicts).toHaveLength(1);
    expect(plan.duplicateConflicts?.[0]).toMatchObject({
      kind: 'container',
      sourceId: 'readwise-reader',
      containerRole: CONTAINER_ROLES.highlights,
      docTitle: doc.title,
      touchedInRun: true,
    });
    expect(plan.duplicateConflicts?.[0]?.copies.map((c) => c.entityId)).toEqual([701, 702]);
  });

  it('skips duplicated document_note (including Readwise fallback) and duplicated highlight/highlight_note granularly', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta({ remoteDocId: 'doc-bdup' });
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', doc.remoteDocId);
    const page = makeSyncedPage(doc, bindings, { entityId: 100 });

    const noteAnchor = makeAnchorKey('readwise-reader', 'doc-note', doc.remoteDocId);
    const hlDupAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-dup');
    const hlDupNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', 'hl-dup');
    const hlOkAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-ok');
    const hlOkNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', 'hl-ok');

    const dupNote1: SnapshotManagedBlock = {
      entityId: 201,
      uuid: 'dn-201',
      pageEntityId: 100,
      parentEntityId: 150,
      title: 'Old note 1',
      sourceAnchors: [noteAnchor],
      tagIdents: [identOfTag(bindings.tags.documentNote)],
      syncFingerprint: docNoteFp('Old note 1', enabledProps),
      publicProps: new Map(),
    };
    const dupNote2: SnapshotManagedBlock = { ...dupNote1, entityId: 202, uuid: 'dn-202' };

    const dupHl1: SnapshotManagedBlock = {
      entityId: 301,
      uuid: 'hl-301',
      pageEntityId: 100,
      parentEntityId: 151,
      title: 'Old dup hl',
      sourceAnchors: [hlDupAnchor],
      tagIdents: [identOfTag(bindings.tags.highlight)],
      syncFingerprint: computeHighlightFingerprint(
        makeHighlight({ remoteHighlightId: 'hl-dup', text: 'Old dup hl' }),
        enabledProps,
      ),
      publicProps: new Map([[identOfProp(bindings.props.readerUrl), 'https://read.readwise.io/read/hl-1']]),
    };
    const dupHl2: SnapshotManagedBlock = { ...dupHl1, entityId: 302, uuid: 'hl-302' };

    const uniqueNoteOfDupHl: SnapshotManagedBlock = {
      entityId: 305,
      uuid: 'hln-305',
      pageEntityId: 100,
      parentEntityId: 301,
      title: 'Old unique note under dup hl',
      sourceAnchors: [hlDupNoteAnchor],
      tagIdents: [],
      syncFingerprint: computeTextBlockFingerprint('Old unique note under dup hl'),
      publicProps: new Map(),
    };

    const okHl: SnapshotManagedBlock = {
      entityId: 401,
      uuid: 'hl-401',
      pageEntityId: 100,
      parentEntityId: 151,
      title: 'Old ok hl',
      sourceAnchors: [hlOkAnchor],
      tagIdents: [identOfTag(bindings.tags.highlight)],
      syncFingerprint: computeHighlightFingerprint(
        makeHighlight({ remoteHighlightId: 'hl-ok', text: 'Old ok hl' }),
        enabledProps,
      ),
      publicProps: new Map([[identOfProp(bindings.props.readerUrl), 'https://read.readwise.io/read/hl-1']]),
    };
    const dupHlOkNote1: SnapshotManagedBlock = {
      entityId: 402,
      uuid: 'hln-402',
      pageEntityId: 100,
      parentEntityId: 401,
      title: 'Old dup note',
      sourceAnchors: [hlOkNoteAnchor],
      tagIdents: [],
      syncFingerprint: computeTextBlockFingerprint('Old dup note'),
      publicProps: new Map(),
    };
    const dupHlOkNote2: SnapshotManagedBlock = { ...dupHlOkNote1, entityId: 403, uuid: 'hln-403' };

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[docAnchor, page]]),
      managedBlocksBySourceAnchor: new Map([
        [noteAnchor, dupNote1],
        [hlDupAnchor, dupHl1],
        [hlDupNoteAnchor, uniqueNoteOfDupHl],
        [hlOkAnchor, okHl],
        [hlOkNoteAnchor, dupHlOkNote1],
      ]),
      duplicateBlocksByAnchor: new Map([
        [noteAnchor, [dupNote1, dupNote2]],
        [hlDupAnchor, [dupHl1, dupHl2]],
        [hlOkNoteAnchor, [dupHlOkNote1, dupHlOkNote2]],
      ]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [],
        highlights: [
          makeHighlight({
            remoteHighlightId: 'hl-dup',
            text: 'Updated dup hl should skip',
            note: 'Updated unique note under dup hl',
          }),
          makeHighlight({
            remoteHighlightId: 'hl-ok',
            text: 'Updated ok hl should apply',
            note: 'Updated dup hlNote should skip',
          }),
        ],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    const updatedIds = plan.ops
      .filter((op) => op.kind === 'update-block-title')
      .map((op) => (op.target.kind === 'existing' ? op.target.entityId : -1));
    expect(updatedIds).toEqual([305, 401]);
    expect(plan.ops.some((op) => op.kind === 'insert-block-tree')).toBe(false);

    expect(plan.duplicateConflicts?.map((c) => [c.key, c.blockRole])).toEqual([
      [noteAnchor, 'document_note'],
      [hlDupAnchor, 'highlight'],
      [hlOkNoteAnchor, 'highlight_note'],
    ]);
  });

  it('does not insert a new highlight_note under a duplicated highlight copy', async () => {
    const enabledProps = { ...createAllEnabledPropsMap(), readwiseTags: false };
    const bindings = makeDefaultBindings({ enabledProps });
    const doc = makeDocMeta({ remoteDocId: 'doc-hl-no-child' });
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', doc.remoteDocId);
    const page = makeSyncedPage(doc, bindings, { entityId: 100 });
    const hlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-ambig');

    const dupHl1: SnapshotManagedBlock = {
      entityId: 301,
      uuid: 'hl-301',
      pageEntityId: 100,
      parentEntityId: 151,
      title: 'Copy 1',
      sourceAnchors: [hlAnchor],
      tagIdents: [identOfTag(bindings.tags.highlight)],
      syncFingerprint: null,
      publicProps: new Map(),
    };
    const dupHl2: SnapshotManagedBlock = { ...dupHl1, entityId: 302, uuid: 'hl-302', title: 'Copy 2' };

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([[docAnchor, page]]),
      managedBlocksBySourceAnchor: new Map([[hlAnchor, dupHl1]]),
      duplicateBlocksByAnchor: new Map([[hlAnchor, [dupHl1, dupHl2]]]),
    });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [],
        highlights: [
          makeHighlight({
            remoteHighlightId: 'hl-ambig',
            text: 'Updated text',
            note: 'Brand new note must not attach to ambiguous highlight',
          }),
        ],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot, bindings },
    );

    expect(plan.isNoOp).toBe(true);
    expect(plan.ops).toEqual([]);
    expect(plan.duplicateConflicts).toHaveLength(1);
    expect(plan.duplicateConflicts?.[0]?.blockRole).toBe('highlight');
  });
});

describe('duplicate-conflicts helpers', () => {
  it('collects, filters by sourceId, merges touched entries, sorts deterministically, and redacts secrets', () => {
    const rwDocAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc-rw');
    const zDocAnchor = makeAnchorKey('zotero', 'doc', 'doc-z');
    const rwHlAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl-rw');
    const zHlAnchor = makeAnchorKey('zotero', 'highlight', 'hl-z');

    const rwPage1: SnapshotAnchoredPage = {
      entityId: 10,
      uuid: 'u-10',
      title: 'RW Page 1',
      sourceAnchors: [rwDocAnchor],
      tagIdents: [],
      syncFingerprint: null,
      publicProps: new Map(),
    };
    const rwPage2: SnapshotAnchoredPage = { ...rwPage1, entityId: 11, uuid: 'u-11', title: 'RW Page 2' };
    const zPage1: SnapshotAnchoredPage = {
      entityId: 20,
      uuid: 'u-20',
      title: 'Z Page 1',
      sourceAnchors: [zDocAnchor],
      tagIdents: [],
      syncFingerprint: null,
      publicProps: new Map(),
    };
    const zPage2: SnapshotAnchoredPage = { ...zPage1, entityId: 21, uuid: 'u-21', title: 'Z Page 2' };

    const rwHl1: SnapshotManagedBlock = {
      entityId: 30,
      uuid: 'u-30',
      pageEntityId: 10,
      parentEntityId: 10,
      title: 'Block snippet',
      sourceAnchors: [rwHlAnchor],
      tagIdents: [],
      syncFingerprint: null,
      publicProps: new Map(),
    };
    const rwHl2: SnapshotManagedBlock = { ...rwHl1, entityId: 31, uuid: 'u-31' };
    const zHl1: SnapshotManagedBlock = {
      ...rwHl1,
      entityId: 40,
      uuid: 'u-40',
      pageEntityId: 20,
      sourceAnchors: [zHlAnchor],
    };
    const zHl2: SnapshotManagedBlock = { ...zHl1, entityId: 41, uuid: 'u-41' };

    const rwContainers: readonly SnapshotContainerBlock[] = [
      {
        entityId: 50,
        uuid: 'u-50',
        pageEntityId: 10,
        parentEntityId: 10,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights',
      },
      {
        entityId: 51,
        uuid: 'u-51',
        pageEntityId: 10,
        parentEntityId: 10,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights 2',
      },
    ];
    const zContainers: readonly SnapshotContainerBlock[] = [
      {
        entityId: 60,
        uuid: 'u-60',
        pageEntityId: 20,
        parentEntityId: 20,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights',
      },
      {
        entityId: 61,
        uuid: 'u-61',
        pageEntityId: 20,
        parentEntityId: 20,
        role: CONTAINER_ROLES.highlights,
        title: 'Highlights 2',
      },
    ];

    const snapshot = makeEmptySnapshot({
      pagesBySourceAnchor: new Map([
        [rwDocAnchor, rwPage1],
        [zDocAnchor, zPage1],
      ]),
      duplicatePagesByAnchor: new Map([
        [rwDocAnchor, [rwPage1, rwPage2]],
        [zDocAnchor, [zPage1, zPage2]],
      ]),
      duplicateBlocksByAnchor: new Map([
        [rwHlAnchor, [rwHl1, rwHl2]],
        [zHlAnchor, [zHl1, zHl2]],
      ]),
      duplicateContainersByPageAndRole: new Map([
        [makeContainerMapKey(10, CONTAINER_ROLES.highlights), rwContainers],
        [makeContainerMapKey(20, CONTAINER_ROLES.highlights), zContainers],
      ]),
    });

    const touchedHl = buildBlockDuplicateConflict(
      rwHlAnchor,
      [rwHl1, rwHl2],
      new Map([[10, 'RW Page 1']]),
      { docTitle: 'Remote RW Title', snippet: 'Remote fresh snippet', touchedInRun: true },
    )!;
    const touchedByKey = new Map([[touchedHl.key, touchedHl]]);

    const collected = collectSnapshotDuplicateConflicts(snapshot, 'readwise-reader', touchedByKey);
    expect(collected.map((c) => c.kind)).toEqual(['page', 'container', 'block']);
    expect(collected.every((c) => c.sourceId === 'readwise-reader')).toBe(true);
    expect(collected[2]?.touchedInRun).toBe(true);
    expect(collected[2]?.docTitle).toBe('Remote RW Title');
    expect(collected[2]?.snippet).toBe('Remote fresh snippet');

    const secret = 'my-secret-token-999';
    const rawConflict = buildContainerDuplicateConflict(
      'readwise-reader',
      CONTAINER_ROLES.documentNotes,
      { ...rwPage1, title: `Page ${secret}` },
      [
        {
          entityId: 70,
          uuid: 'u-70',
          pageEntityId: 10,
          parentEntityId: 10,
          role: CONTAINER_ROLES.documentNotes,
          title: `Container ${secret}`,
        },
      ],
      { docTitle: `Doc ${secret}` },
    );
    const pageConflict = buildPageDuplicateConflict(rwDocAnchor, [
      { ...rwPage1, title: `Title ${secret}` },
      { ...rwPage2, title: `Copy ${secret}` },
    ])!;
    const redactedContainer = redactDuplicateConflict(
      { ...rawConflict, snippet: `Snippet ${secret}` },
      [secret],
    );
    expect(redactedContainer.docTitle).not.toContain(secret);
    expect(redactedContainer.snippet).not.toContain(secret);
    expect(redactedContainer.copies[0]?.title).not.toContain(secret);
    expect(redactedContainer.copies[0]?.pageTitle).not.toContain(secret);
    const redactedPage = redactDuplicateConflict(pageConflict, [secret]);
    expect(redactedPage.copies.every((c) => !c.title.includes(secret))).toBe(true);
  });
});

describe('reconcileDocument — multi-value three-way merged incremental sync & sync-baseline', () => {
  it('attaches syncBaseline on new page and tagged highlight create, and skips it when all multi-value remote lists are empty', async () => {
    const bindings = makeDefaultBindings();
    const doc = makeDocMeta({ authors: ['Alice'], tags: ['Systems'] });
    const taggedHl = makeHighlight({ remoteHighlightId: 'hl-t', tags: ['QuoteTag'] });
    const untaggedHl = makeHighlight({ remoteHighlightId: 'hl-u', tags: [] });

    const plan = await reconcileDocument(
      {
        doc,
        documentNotes: [],
        highlights: [taggedHl, untaggedHl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings },
    );

    const createRef = plan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRef?.kind).toBe('create-reference-page');
    if (createRef?.kind === 'create-reference-page') {
      expect(createRef.syncBaseline).toBeDefined();
      expect(createRef.syncBaseline?.sourceId).toBe('readwise-reader');
      expect(createRef.syncBaseline?.entriesByPropIdent.has(defaultIdentOf('author'))).toBe(true);
      expect(createRef.syncBaseline?.entriesByPropIdent.has(defaultIdentOf('readwiseTags'))).toBe(
        true,
      );
    }

    const insertOp = plan.ops.find((op) => op.kind === 'insert-block-tree');
    expect(insertOp?.kind).toBe('insert-block-tree');
    if (insertOp?.kind === 'insert-block-tree') {
      const hlNodes = insertOp.nodes[0]!.children;
      expect(hlNodes[0]?.syncBaseline).toBeDefined();
      expect(hlNodes[1]?.syncBaseline).toBeUndefined();
    }
  });

  it('performs cold-start merge preserving local manual additions and writing sync-baseline before commit-fingerprint', async () => {
    const bindings = makeDefaultBindings({
      props: { readwiseTags: ':user.property/topic' },
    });
    const manualPage: SnapshotPageCandidate = {
      entityId: 901,
      uuid: 'topic-manual',
      title: 'ManualTopic',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const tagAPage: SnapshotPageCandidate = {
      entityId: 902,
      uuid: 'topic-a',
      title: 'TagA',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };

    const prevDoc = makeDocMeta({ authors: [], tags: [] });
    const nextDoc = makeDocMeta({ authors: [], tags: ['TagA'] });
    const page = makeSyncedPage(prevDoc, bindings, {
      syncBaseline: null,
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), prevDoc.title],
        [defaultIdentOf('sourceUrl'), prevDoc.sourceUrl],
        [defaultIdentOf('publication'), prevDoc.publication],
        [defaultIdentOf('summary'), prevDoc.summary],
        [defaultIdentOf('publishedDate'), prevDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(prevDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), prevDoc.sourceItemUrl],
        [':user.property/topic', [{ entityId: 901, uuid: 'topic-manual' }]],
      ]),
    });

    const plan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
          allPages: [manualPage, tagAPage],
          pagesByLowerTitle: new Map([
            ['manualtopic', [manualPage]],
            ['taga', [tagAPage]],
          ]),
        }),
        bindings,
      },
    );

    const upsertIdx = plan.ops.findIndex((op) => op.kind === 'upsert-properties');
    const baselineIdx = plan.ops.findIndex((op) => op.kind === 'commit-sync-baseline');
    const fpIdx = plan.ops.findIndex((op) => op.kind === 'commit-fingerprint');
    expect(upsertIdx).toBeGreaterThanOrEqual(0);
    expect(baselineIdx).toBeGreaterThan(upsertIdx);
    expect(fpIdx).toBeGreaterThan(baselineIdx);

    const upsertOp = plan.ops[upsertIdx];
    expect(upsertOp?.kind).toBe('upsert-properties');
    if (upsertOp?.kind === 'upsert-properties') {
      expect(upsertOp.writes).toEqual([
        {
          propIdent: ':user.property/topic',
          value: [
            { kind: 'existing', entityId: 901, uuid: 'topic-manual' },
            { kind: 'existing', entityId: 902, uuid: 'topic-a' },
          ],
          mode: 'node-entity-ids',
          nodeRefs: [
            { kind: 'existing', entityId: 901, uuid: 'topic-manual' },
            { kind: 'existing', entityId: 902, uuid: 'topic-a' },
          ],
          reset: true,
        },
      ]);
    }
  });

  it('merges on isRebindOnly when rebinding a multi-value slot to a shared property with existing manual values, pruning old baseline key', async () => {
    const oldBindings = makeDefaultBindings();
    const reboundBindings = makeDefaultBindings({
      props: { readwiseTags: ':user.property/topic' },
    });
    const manualPage: SnapshotPageCandidate = {
      entityId: 901,
      uuid: 'topic-manual',
      title: 'ManualTopic',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const tagAPage: SnapshotPageCandidate = {
      entityId: 902,
      uuid: 'topic-a',
      title: 'TagA',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const doc = makeDocMeta({ authors: [], tags: ['TagA'] });
    const page = makeSyncedPage(doc, oldBindings, {
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            [defaultIdentOf('readwiseTags')]: ['topic-a'],
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
        },
      },
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), doc.title],
        [defaultIdentOf('sourceUrl'), doc.sourceUrl],
        [defaultIdentOf('publication'), doc.publication],
        [defaultIdentOf('summary'), doc.summary],
        [defaultIdentOf('publishedDate'), doc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(doc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), doc.sourceItemUrl],
        [defaultIdentOf('readwiseTags'), [{ entityId: 902, uuid: 'topic-a' }]],
        [':user.property/topic', [{ entityId: 901, uuid: 'topic-manual' }]],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
          allPages: [manualPage, tagAPage],
          pagesByLowerTitle: new Map([
            ['manualtopic', [manualPage]],
            ['taga', [tagAPage]],
          ]),
        }),
        bindings: reboundBindings,
      },
    );

    expect(plan.ops.some((op) => op.kind === 'commit-fingerprint')).toBe(false);
    expect(plan.ops.some((op) => op.kind === 'remove-properties')).toBe(false);
    const upsertOp = plan.ops.find((op) => op.kind === 'upsert-properties');
    expect(upsertOp?.kind === 'upsert-properties' && upsertOp.writes[0]?.propIdent).toBe(
      ':user.property/topic',
    );
    expect(upsertOp?.kind === 'upsert-properties' && upsertOp.writes[0]?.nodeRefs).toEqual([
      { kind: 'existing', entityId: 901, uuid: 'topic-manual' },
      { kind: 'existing', entityId: 902, uuid: 'topic-a' },
    ]);
    const baselineOp = plan.ops.find((op) => op.kind === 'commit-sync-baseline');
    expect(baselineOp?.kind).toBe('commit-sync-baseline');
    if (baselineOp?.kind === 'commit-sync-baseline') {
      expect(baselineOp.update.activeMultiValuePropIdents.has(':user.property/topic')).toBe(true);
      expect(
        baselineOp.update.activeMultiValuePropIdents.has(defaultIdentOf('readwiseTags')),
      ).toBe(false);
    }
  });

  it('isolates removals across two sources sharing a multi-value property and preserves manual values when remote clears', async () => {
    const bindings = makeDefaultBindings({
      props: { readwiseTags: ':user.property/topic' },
    });
    const sharedPage: SnapshotPageCandidate = {
      entityId: 910,
      uuid: 'topic-shared',
      title: 'Shared',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const rwOnlyPage: SnapshotPageCandidate = {
      entityId: 911,
      uuid: 'topic-rw',
      title: 'RwOnly',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const manualPage: SnapshotPageCandidate = {
      entityId: 912,
      uuid: 'topic-manual',
      title: 'Manual',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };

    const prevDoc = makeDocMeta({ authors: [], tags: ['Shared', 'RwOnly'] });
    const nextDoc = makeDocMeta({ authors: [], tags: [] });
    const page = makeSyncedPage(prevDoc, bindings, {
      extraSourceAnchors: ['zotero:doc:Z1' as AnchorKey],
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/topic': ['topic-rw', 'topic-shared'],
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
          zotero: {
            ':user.property/topic': ['topic-shared'],
            [defaultIdentOf('folioSources')]: ['Zotero'],
          },
        },
      },
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), prevDoc.title],
        [defaultIdentOf('sourceUrl'), prevDoc.sourceUrl],
        [defaultIdentOf('publication'), prevDoc.publication],
        [defaultIdentOf('summary'), prevDoc.summary],
        [defaultIdentOf('publishedDate'), prevDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(prevDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), prevDoc.sourceItemUrl],
        [
          ':user.property/topic',
          [
            { entityId: 910, uuid: 'topic-shared' },
            { entityId: 911, uuid: 'topic-rw' },
            { entityId: 912, uuid: 'topic-manual' },
          ],
        ],
      ]),
    });

    const plan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
          allPages: [sharedPage, rwOnlyPage, manualPage],
          pagesByLowerTitle: new Map([
            ['shared', [sharedPage]],
            ['rwonly', [rwOnlyPage]],
            ['manual', [manualPage]],
          ]),
        }),
        bindings,
      },
    );

    expect(plan.ops.some((op) => op.kind === 'remove-properties')).toBe(false);
    const upsertOp = plan.ops.find((op) => op.kind === 'upsert-properties');
    expect(upsertOp?.kind).toBe('upsert-properties');
    if (upsertOp?.kind === 'upsert-properties') {
      expect(upsertOp.writes[0]?.nodeRefs).toEqual([
        { kind: 'existing', entityId: 910, uuid: 'topic-shared' },
        { kind: 'existing', entityId: 912, uuid: 'topic-manual' },
      ]);
    }
    expect(plan.ops.some((op) => op.kind === 'commit-sync-baseline')).toBe(true);
  });

  it('recovers locally deleted remote multi-value item on fpMatches=true without rewriting fingerprint', async () => {
    const bindings = makeDefaultBindings({
      props: { readwiseTags: ':user.property/topic' },
    });
    const tagAPage: SnapshotPageCandidate = {
      entityId: 902,
      uuid: 'topic-a',
      title: 'TagA',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const manualPage: SnapshotPageCandidate = {
      entityId: 901,
      uuid: 'topic-manual',
      title: 'ManualTopic',
      aliases: [],
      tagIdents: [],
      effectiveTagIdents: new Set(),
    };
    const doc = makeDocMeta({ authors: [], tags: ['TagA'] });
    const page = makeSyncedPage(doc, bindings, {
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/topic': ['topic-a'],
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
        },
      },
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), doc.title],
        [defaultIdentOf('sourceUrl'), doc.sourceUrl],
        [defaultIdentOf('publication'), doc.publication],
        [defaultIdentOf('summary'), doc.summary],
        [defaultIdentOf('publishedDate'), doc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(doc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), doc.sourceItemUrl],
        [':user.property/topic', [{ entityId: 901, uuid: 'topic-manual' }]],
      ]),
    });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
          allPages: [manualPage, tagAPage],
          pagesByLowerTitle: new Map([
            ['manualtopic', [manualPage]],
            ['taga', [tagAPage]],
          ]),
        }),
        bindings,
      },
    );

    expect(plan.ops).toEqual([
      {
        kind: 'upsert-properties',
        target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
        writes: [
          {
            propIdent: ':user.property/topic',
            value: [
              { kind: 'existing', entityId: 901, uuid: 'topic-manual' },
              { kind: 'existing', entityId: 902, uuid: 'topic-a' },
            ],
            mode: 'node-entity-ids',
            nodeRefs: [
              { kind: 'existing', entityId: 901, uuid: 'topic-manual' },
              { kind: 'existing', entityId: 902, uuid: 'topic-a' },
            ],
            reset: true,
          },
        ],
      },
    ]);
  });

  it('applies three-way merge with reset=true to non-node scalar cardinality:many properties', async () => {
    const baseBindings = makeDefaultBindings({ enabledProps: { readwiseTags: false } });
    const scalarManyBindings: ResolvedBindings = {
      ...baseBindings,
      props: {
        ...baseBindings.props,
        publication: {
          slot: 'publication',
          enabled: true,
          ident: ':user.property/scalar-pubs',
          mode: 'existing',
          existsInGraph: true,
          entityId: 2500,
          uuid: 'prop-scalar-pubs',
          displayName: 'Scalar Pubs',
          type: 'default',
          cardinality: 'many',
        },
      },
    };

    const prevDoc = makeDocMeta({ authors: [], publication: 'OldPub' });
    const nextDoc = makeDocMeta({ authors: [], publication: 'NewPub' });
    const page = makeSyncedPage(prevDoc, scalarManyBindings, {
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/scalar-pubs': ['OldPub'],
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
        },
      },
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), prevDoc.title],
        [defaultIdentOf('sourceUrl'), prevDoc.sourceUrl],
        [':user.property/scalar-pubs', ['OldPub', 'ManualPub']],
        [defaultIdentOf('summary'), prevDoc.summary],
        [defaultIdentOf('publishedDate'), prevDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(prevDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), prevDoc.sourceItemUrl],
      ]),
    });

    const updatePlan = await reconcileDocument(
      { doc: nextDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
        }),
        bindings: scalarManyBindings,
      },
    );

    expect(updatePlan.ops.find((op) => op.kind === 'upsert-properties')).toEqual({
      kind: 'upsert-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      writes: [
        {
          propIdent: ':user.property/scalar-pubs',
          value: ['ManualPub', 'NewPub'],
          mode: 'scalar',
          reset: true,
        },
      ],
    });
    expect(updatePlan.ops.some((op) => op.kind === 'commit-sync-baseline')).toBe(true);

    const clearedDoc = makeDocMeta({ authors: [], publication: null });
    const noManualPage = makeSyncedPage(prevDoc, scalarManyBindings, {
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/scalar-pubs': ['OldPub'],
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
        },
      },
      overridePublicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), prevDoc.title],
        [defaultIdentOf('sourceUrl'), prevDoc.sourceUrl],
        [':user.property/scalar-pubs', ['OldPub']],
        [defaultIdentOf('summary'), prevDoc.summary],
        [defaultIdentOf('publishedDate'), prevDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(prevDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('readerUrl'), prevDoc.sourceItemUrl],
      ]),
    });

    const clearPlan = await reconcileDocument(
      { doc: clearedDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[noManualPage.sourceAnchors[0]!, noManualPage]]),
        }),
        bindings: scalarManyBindings,
      },
    );
    expect(clearPlan.ops.find((op) => op.kind === 'remove-properties')).toEqual({
      kind: 'remove-properties',
      target: { kind: 'existing', entityId: 100, uuid: 'page-uuid-100' },
      propIdents: [':user.property/scalar-pubs'],
    });
  });

  it('backfills missing sync-baseline on upgraded page with fpMatches=true in a single commit-sync-baseline op', async () => {
    const bindings = makeDefaultBindings({ enabledProps: { readwiseTags: false } });
    const doc = makeDocMeta();
    const page = makeSyncedPage(doc, bindings, { syncBaseline: null });

    const plan = await reconcileDocument(
      { doc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([[page.sourceAnchors[0]!, page]]),
        }),
        bindings,
      },
    );

    expect(plan.ops).toHaveLength(1);
    expect(plan.ops[0]?.kind).toBe('commit-sync-baseline');
  });

  it('writes folioSources on new Reference pages, never writes it to Document Note or Highlight blocks, and merges multi-source values via syncBaseline', async () => {
    const bindings = makeDefaultBindings({ enabledProps: { readwiseTags: false } });
    const rwDoc = makeDocMeta({ sourceId: 'readwise-reader', authors: [] });
    const rwHl = makeHighlight({ sourceId: 'readwise-reader' });

    const rwCreatePlan = await reconcileDocument(
      {
        doc: rwDoc,
        documentNotes: [
          {
            sourceId: 'readwise-reader',
            remoteNoteId: rwDoc.remoteDocId,
            text: 'RW doc note',
            updatedAt: '2027-01-02T00:00:00Z',
          },
        ],
        highlights: [rwHl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings },
    );

    const createRefOp = rwCreatePlan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRefOp?.kind).toBe('create-reference-page');
    if (createRefOp?.kind === 'create-reference-page') {
      expect(createRefOp.propertyWrites).toContainEqual({
        propIdent: defaultIdentOf('folioSources'),
        value: ['Readwise'],
        mode: 'scalar',
        reset: true,
      });
      expect(createRefOp.syncBaseline?.entriesByPropIdent.get(defaultIdentOf('folioSources'))).toEqual([
        { kind: 'literal', value: 'Readwise' },
      ]);
    }

    const insertOps = rwCreatePlan.ops.filter((op) => op.kind === 'insert-block-tree');
    for (const op of insertOps) {
      for (const container of op.nodes) {
        for (const child of container.children) {
          expect(
            child.propertyWrites.some((w) => w.propIdent === defaultIdentOf('folioSources')),
          ).toBe(false);
        }
      }
    }

    const zoteroDoc = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'ZOT-MULTI',
      authors: [],
      sourceItemUrl: 'zotero://select/library/items/ZOT-MULTI',
    });
    const zoteroCreatePlan = await reconcileDocument(
      { doc: zoteroDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      { snapshot: makeEmptySnapshot(), bindings },
    );
    const zCreateRefOp = zoteroCreatePlan.ops.find((op) => op.kind === 'create-reference-page');
    expect(zCreateRefOp?.kind).toBe('create-reference-page');
    if (zCreateRefOp?.kind === 'create-reference-page') {
      expect(zCreateRefOp.propertyWrites).toContainEqual({
        propIdent: defaultIdentOf('folioSources'),
        value: ['Zotero'],
        mode: 'scalar',
        reset: true,
      });
    }

    const zoteroAnchor = makeAnchorKey('zotero', 'doc', 'ZOT-MULTI');
    const rwAnchor = makeAnchorKey('readwise-reader', 'doc', rwDoc.remoteDocId);
    const sharedMultiSourcePage: SnapshotAnchoredPage = {
      entityId: 100,
      uuid: 'page-multi-100',
      title: zoteroDoc.title,
      sourceAnchors: [rwAnchor, zoteroAnchor],
      tagIdents: [TAG_SPECS.reference.defaultIdent],
      syncFingerprint: formatPageFingerprints(
        new Map([['readwise-reader', computeDocFingerprint(rwDoc, propEnablementFromBindings(bindings))]]),
      ),
      syncBaseline: {
        v: 1,
        sources: {
          'readwise-reader': {
            [defaultIdentOf('folioSources')]: ['Readwise'],
          },
        },
      },
      publicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), zoteroDoc.title],
        [defaultIdentOf('sourceUrl'), zoteroDoc.sourceUrl],
        [defaultIdentOf('publication'), zoteroDoc.publication],
        [defaultIdentOf('summary'), zoteroDoc.summary],
        [defaultIdentOf('publishedDate'), zoteroDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(zoteroDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise']],
        [defaultIdentOf('zoteroUrl'), zoteroDoc.sourceItemUrl],
      ]),
    };

    const mergePlan = await reconcileDocument(
      { doc: zoteroDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([
            [rwAnchor, sharedMultiSourcePage],
            [zoteroAnchor, sharedMultiSourcePage],
          ]),
        }),
        bindings,
      },
    );

    const mergeUpsert = mergePlan.ops.find((op) => op.kind === 'upsert-properties');
    expect(mergeUpsert?.kind).toBe('upsert-properties');
    if (mergeUpsert?.kind === 'upsert-properties') {
      expect(mergeUpsert.writes).toContainEqual({
        propIdent: defaultIdentOf('folioSources'),
        value: ['Readwise', 'Zotero'],
        mode: 'scalar',
        reset: true,
      });
    }
    const mergeBaseline = mergePlan.ops.find((op) => op.kind === 'commit-sync-baseline');
    expect(mergeBaseline?.kind).toBe('commit-sync-baseline');
    if (mergeBaseline?.kind === 'commit-sync-baseline') {
      expect(mergeBaseline.update.sourceId).toBe('zotero');
      expect(
        mergeBaseline.update.entriesByPropIdent.get(defaultIdentOf('folioSources')),
      ).toEqual([{ kind: 'literal', value: 'Zotero' }]);
    }
  });

  it('applies per-source overridden and disabled Tags on create/update and preserves other source tags on multi-source pages', async () => {
    const customZoteroBindings = makeDefaultBindings({
      tags: {
        reference: ':user.class/Paper',
        documentNote: SOURCE_TAG_SPECS.zotero.documentNote.defaultIdent,
      },
      enabledTags: {
        highlight: false,
      },
    });
    const zDoc = makeDocMeta({
      sourceId: 'zotero',
      remoteDocId: 'Z-TAG-1',
      authors: [],
      sourceItemUrl: 'zotero://select/library/items/Z-TAG-1',
    });
    const zHl = makeHighlight({
      sourceId: 'zotero',
      remoteHighlightId: 'Z-HL-1',
      sourceItemUrl: 'zotero://select/library/items/Z-HL-1',
    });

    const createPlan = await reconcileDocument(
      {
        doc: zDoc,
        documentNotes: [
          {
            sourceId: 'zotero',
            remoteNoteId: 'Z-NOTE-1',
            text: 'Zotero note',
            sourceItemUrl: 'zotero://select/library/items/Z-NOTE-1',
            updatedAt: '2027-01-02T00:00:00Z',
          },
        ],
        highlights: [zHl],
        isCompleteChildrenSnapshot: true,
      },
      { snapshot: makeEmptySnapshot(), bindings: customZoteroBindings },
    );

    const createRefOp = createPlan.ops.find((op) => op.kind === 'create-reference-page');
    expect(createRefOp?.kind === 'create-reference-page' && createRefOp.tagIdents).toEqual([
      ':user.class/Paper',
    ]);
    const insertOps = createPlan.ops.filter((op) => op.kind === 'insert-block-tree');
    expect(insertOps[0]?.nodes[0]?.children[0]?.tagIdents).toEqual([
      SOURCE_TAG_SPECS.zotero.documentNote.defaultIdent,
    ]);
    expect(insertOps[1]?.nodes[0]?.children[0]?.tagIdents).toEqual([]);

    const rwAnchor = makeAnchorKey('readwise-reader', 'doc', 'RW-SHARED-1');
    const zAnchor = makeAnchorKey('zotero', 'doc', zDoc.remoteDocId);
    const existingMultiSourcePage: SnapshotAnchoredPage = {
      entityId: 200,
      uuid: 'page-shared-200',
      title: zDoc.title,
      sourceAnchors: [rwAnchor, zAnchor],
      tagIdents: [
        SOURCE_TAG_SPECS['readwise-reader'].reference.defaultIdent,
        ':user.class/UserManualTag',
      ],
      syncFingerprint: formatPageFingerprints(
        new Map([['zotero', computeDocFingerprint(zDoc, propEnablementFromBindings(customZoteroBindings))]]),
      ),
      syncBaseline: {
        v: 1,
        sources: {
          zotero: {
            [defaultIdentOf('folioSources')]: ['Zotero'],
          },
        },
      },
      publicProps: new Map<string, unknown>([
        [defaultIdentOf('title'), zDoc.title],
        [defaultIdentOf('sourceUrl'), zDoc.sourceUrl],
        [defaultIdentOf('publication'), zDoc.publication],
        [defaultIdentOf('summary'), zDoc.summary],
        [defaultIdentOf('publishedDate'), zDoc.publishedDate],
        [defaultIdentOf('savedAt'), Date.parse(zDoc.savedAt!)],
        [defaultIdentOf('folioSources'), ['Readwise', 'Zotero']],
        [defaultIdentOf('zoteroUrl'), zDoc.sourceItemUrl],
      ]),
    };

    const updatePlan = await reconcileDocument(
      { doc: zDoc, documentNotes: [], highlights: [], isCompleteChildrenSnapshot: true },
      {
        snapshot: makeEmptySnapshot({
          pagesBySourceAnchor: new Map([
            [rwAnchor, existingMultiSourcePage],
            [zAnchor, existingMultiSourcePage],
          ]),
        }),
        bindings: customZoteroBindings,
      },
    );

    expect(updatePlan.ops).toEqual([
      {
        kind: 'add-tags',
        target: { kind: 'existing', entityId: 200, uuid: 'page-shared-200' },
        tagIdents: [':user.class/Paper'],
      },
    ]);
  });
});
