import type {
  Cardinality,
  DefaultPropKey,
  NodePropSlot,
  PropEnablementMap,
  PropSlotOptions,
  PropValueType,
  PublicPropSlot,
  PublicTagSlot,
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
  SourceId,
  TagEnablementMap,
  TaxonomyPropSlot,
  TaxonomyTerm,
} from './types';

export const PLUGIN_ID = 'logseq-folio' as const;

export const BUILTIN_CLASS_IDENTS = {
  page: ':logseq.class/Page',
  tag: ':logseq.class/Tag',
  property: ':logseq.class/Property',
} as const;

export interface InternalPropSpec {
  readonly key: string;
  readonly ident: string;
  readonly type: PropValueType;
  readonly cardinality: Cardinality;
  readonly hide: true;
  readonly public: false;
}

export const INTERNAL_PROPS = {
  config: {
    key: 'config',
    ident: `:plugin.property.${PLUGIN_ID}/config`,
    type: 'json',
    cardinality: 'one',
    hide: true,
    public: false,
  },
  sourceAnchors: {
    key: 'source-anchors',
    ident: `:plugin.property.${PLUGIN_ID}/source-anchors`,
    type: 'default',
    cardinality: 'many',
    hide: true,
    public: false,
  },
  containerRole: {
    key: 'container-role',
    ident: `:plugin.property.${PLUGIN_ID}/container-role`,
    type: 'default',
    cardinality: 'one',
    hide: true,
    public: false,
  },
  syncFingerprint: {
    key: 'sync-fingerprint',
    ident: `:plugin.property.${PLUGIN_ID}/sync-fingerprint`,
    type: 'default',
    cardinality: 'one',
    hide: true,
    public: false,
  },
  syncBaseline: {
    key: 'sync-baseline',
    ident: `:plugin.property.${PLUGIN_ID}/sync-baseline`,
    type: 'json',
    cardinality: 'one',
    hide: true,
    public: false,
  },
} as const satisfies Record<string, InternalPropSpec>;

export interface TagSpec {
  readonly slot: PublicTagSlot;
  readonly defaultName: string;
  readonly defaultIdent: string;
}

export const TAG_SPECS: Readonly<Record<PublicTagSlot, TagSpec>> = {
  reference: {
    slot: 'reference',
    defaultName: 'Reference',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/Reference`,
  },
  documentNote: {
    slot: 'documentNote',
    defaultName: 'DocumentNote',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/DocumentNote`,
  },
  highlight: {
    slot: 'highlight',
    defaultName: 'Highlight',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/Highlight`,
  },
};

export const SOURCE_DISPLAY_NAMES: Readonly<Record<SourceId, string>> = {
  'readwise-reader': 'Readwise',
  zotero: 'Zotero',
};

export const SOURCE_TAG_SPECS: Readonly<
  Record<SourceId, Readonly<Record<PublicTagSlot, TagSpec>>>
> = {
  'readwise-reader': {
    reference: {
      slot: 'reference',
      defaultName: 'ReadwiseReference',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseReference`,
    },
    documentNote: {
      slot: 'documentNote',
      defaultName: 'ReadwiseDocumentNote',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseDocumentNote`,
    },
    highlight: {
      slot: 'highlight',
      defaultName: 'ReadwiseHighlight',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseHighlight`,
    },
  },
  zotero: {
    reference: {
      slot: 'reference',
      defaultName: 'ZoteroReference',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroReference`,
    },
    documentNote: {
      slot: 'documentNote',
      defaultName: 'ZoteroDocumentNote',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroDocumentNote`,
    },
    highlight: {
      slot: 'highlight',
      defaultName: 'ZoteroHighlight',
      defaultIdent: `:plugin.class.${PLUGIN_ID}/ZoteroHighlight`,
    },
  },
};

export const PUBLIC_TAG_SLOTS: readonly PublicTagSlot[] = [
  'reference',
  'documentNote',
  'highlight',
];

export const DEFAULT_PROP_KEYS = [
  'title',
  'author',
  'source-url',
  'publication',
  'summary',
  'published-date',
  'saved-at',
  'doi',
  'isbn',
  'citation-key',
  'folio-sources',
  'tags',
  'reader-url',
  'collections',
  'zotero-url',
] as const satisfies readonly DefaultPropKey[];

export interface DefaultPropTargetSpec {
  readonly key: DefaultPropKey;
  readonly ident: string;
  readonly displayName: string;
  readonly type: PropValueType;
  readonly cardinality: Cardinality;
  readonly shareableInTaxonomyPicker?: boolean;
}

export const DEFAULT_PROP_TARGETS: Readonly<Record<DefaultPropKey, DefaultPropTargetSpec>> = {
  title: {
    key: 'title',
    ident: `:plugin.property.${PLUGIN_ID}/title`,
    displayName: 'Title',
    type: 'default',
    cardinality: 'one',
  },
  author: {
    key: 'author',
    ident: `:plugin.property.${PLUGIN_ID}/author`,
    displayName: 'Author',
    type: 'node',
    cardinality: 'many',
  },
  'source-url': {
    key: 'source-url',
    ident: `:plugin.property.${PLUGIN_ID}/source-url`,
    displayName: 'Source URL',
    type: 'url',
    cardinality: 'one',
  },
  publication: {
    key: 'publication',
    ident: `:plugin.property.${PLUGIN_ID}/publication`,
    displayName: 'Publication',
    type: 'default',
    cardinality: 'one',
  },
  summary: {
    key: 'summary',
    ident: `:plugin.property.${PLUGIN_ID}/summary`,
    displayName: 'Summary',
    type: 'default',
    cardinality: 'one',
  },
  'published-date': {
    key: 'published-date',
    ident: `:plugin.property.${PLUGIN_ID}/published-date`,
    displayName: 'Published Date',
    type: 'date',
    cardinality: 'one',
  },
  'saved-at': {
    key: 'saved-at',
    ident: `:plugin.property.${PLUGIN_ID}/saved-at`,
    displayName: 'Saved At',
    type: 'datetime',
    cardinality: 'one',
  },
  doi: {
    key: 'doi',
    ident: `:plugin.property.${PLUGIN_ID}/doi`,
    displayName: 'DOI',
    type: 'default',
    cardinality: 'one',
  },
  isbn: {
    key: 'isbn',
    ident: `:plugin.property.${PLUGIN_ID}/isbn`,
    displayName: 'ISBN',
    type: 'default',
    cardinality: 'one',
  },
  'citation-key': {
    key: 'citation-key',
    ident: `:plugin.property.${PLUGIN_ID}/citation-key`,
    displayName: 'Citation Key',
    type: 'default',
    cardinality: 'one',
  },
  'folio-sources': {
    key: 'folio-sources',
    ident: `:plugin.property.${PLUGIN_ID}/folio-sources`,
    displayName: 'Folio Sources',
    type: 'default',
    cardinality: 'many',
  },
  tags: {
    key: 'tags',
    ident: `:plugin.property.${PLUGIN_ID}/tags`,
    displayName: 'Tags',
    type: 'node',
    cardinality: 'many',
    shareableInTaxonomyPicker: true,
  },
  'reader-url': {
    key: 'reader-url',
    ident: `:plugin.property.${PLUGIN_ID}/reader-url`,
    displayName: 'Reader URL',
    type: 'url',
    cardinality: 'one',
  },
  collections: {
    key: 'collections',
    ident: `:plugin.property.${PLUGIN_ID}/collections`,
    displayName: 'Collections',
    type: 'node',
    cardinality: 'many',
    shareableInTaxonomyPicker: true,
  },
  'zotero-url': {
    key: 'zotero-url',
    ident: `:plugin.property.${PLUGIN_ID}/zotero-url`,
    displayName: 'Zotero URL',
    type: 'url',
    cardinality: 'one',
  },
};

export type PropSection = 'common' | SourceId;

export type ExtractedPropValue =
  | string
  | readonly string[]
  | readonly TaxonomyTerm[]
  | null;

export const DEFAULT_PROP_SLOT_OPTIONS: PropSlotOptions = {
  author: { includeAllCreatorRoles: false },
  zoteroTags: { excludeAutoTags: true },
};

export function splitTagIntoTaxonomyTerm(name: string): TaxonomyTerm | null {
  const segments = name
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  return segments.length > 0 ? { segments } : null;
}

function splitTagsIntoTaxonomyTerms(tags: readonly string[]): readonly TaxonomyTerm[] {
  const result: TaxonomyTerm[] = [];
  for (const tag of tags) {
    const term = splitTagIntoTaxonomyTerm(tag);
    if (term !== null) {
      result.push(term);
    }
  }
  return result;
}

export interface PropSpec {
  readonly slot: PublicPropSlot;
  readonly label: string;
  readonly section: PropSection;
  readonly ownerSource: SourceId | null;
  readonly defaultKey: DefaultPropKey;
  readonly type: PropValueType;
  readonly cardinality: Cardinality;
  readonly isTaxonomy: boolean;
  readonly mountOn: readonly PublicTagSlot[];
  readonly bitIndex: number;
  readonly extractFromDoc?: (
    doc: RemoteDocumentMeta,
    options: PropSlotOptions,
  ) => ExtractedPropValue;
  readonly extractFromDocNote?: (
    note: RemoteDocumentNote,
    options: PropSlotOptions,
  ) => ExtractedPropValue;
  readonly extractFromHighlight?: (
    highlight: RemoteHighlight,
    options: PropSlotOptions,
  ) => ExtractedPropValue;
}

export const PROP_SPECS: Readonly<Record<PublicPropSlot, PropSpec>> = {
  title: {
    slot: 'title',
    label: 'Title',
    section: 'common',
    ownerSource: null,
    defaultKey: 'title',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 0,
    extractFromDoc: (doc) => (doc.title.length > 0 ? doc.title : null),
  },
  author: {
    slot: 'author',
    label: 'Author',
    section: 'common',
    ownerSource: null,
    defaultKey: 'author',
    type: 'node',
    cardinality: 'many',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 1,
    extractFromDoc: (doc, options) =>
      options.author.includeAllCreatorRoles && doc.allAuthors ? doc.allAuthors : doc.authors,
  },
  sourceUrl: {
    slot: 'sourceUrl',
    label: 'Source URL',
    section: 'common',
    ownerSource: null,
    defaultKey: 'source-url',
    type: 'url',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 2,
    extractFromDoc: (doc) => doc.sourceUrl,
  },
  publication: {
    slot: 'publication',
    label: 'Publication',
    section: 'common',
    ownerSource: null,
    defaultKey: 'publication',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 3,
    extractFromDoc: (doc) => doc.publication,
  },
  summary: {
    slot: 'summary',
    label: 'Summary',
    section: 'common',
    ownerSource: null,
    defaultKey: 'summary',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 4,
    extractFromDoc: (doc) => doc.summary,
  },
  publishedDate: {
    slot: 'publishedDate',
    label: 'Published Date',
    section: 'common',
    ownerSource: null,
    defaultKey: 'published-date',
    type: 'date',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 5,
    extractFromDoc: (doc) => doc.publishedDate,
  },
  savedAt: {
    slot: 'savedAt',
    label: 'Saved At',
    section: 'common',
    ownerSource: null,
    defaultKey: 'saved-at',
    type: 'datetime',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 6,
    extractFromDoc: (doc) => doc.savedAt,
  },
  doi: {
    slot: 'doi',
    label: 'DOI',
    section: 'common',
    ownerSource: null,
    defaultKey: 'doi',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 7,
    extractFromDoc: (doc) => doc.doi ?? null,
  },
  isbn: {
    slot: 'isbn',
    label: 'ISBN',
    section: 'common',
    ownerSource: null,
    defaultKey: 'isbn',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 8,
    extractFromDoc: (doc) => doc.isbn ?? null,
  },
  citationKey: {
    slot: 'citationKey',
    label: 'Citation Key',
    section: 'common',
    ownerSource: null,
    defaultKey: 'citation-key',
    type: 'default',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 9,
    extractFromDoc: (doc) => doc.citationKey ?? null,
  },
  folioSources: {
    slot: 'folioSources',
    label: 'Folio Sources',
    section: 'common',
    ownerSource: null,
    defaultKey: 'folio-sources',
    type: 'default',
    cardinality: 'many',
    isTaxonomy: false,
    mountOn: ['reference'],
    bitIndex: 15,
    extractFromDoc: (doc) => [SOURCE_DISPLAY_NAMES[doc.sourceId]],
  },
  readwiseTags: {
    slot: 'readwiseTags',
    label: 'Readwise Tags',
    section: 'readwise-reader',
    ownerSource: 'readwise-reader',
    defaultKey: 'tags',
    type: 'node',
    cardinality: 'many',
    isTaxonomy: true,
    mountOn: ['reference', 'highlight'],
    bitIndex: 10,
    extractFromDoc: (doc) => splitTagsIntoTaxonomyTerms(doc.tags),
    extractFromHighlight: (highlight) => splitTagsIntoTaxonomyTerms(highlight.tags),
  },
  readerUrl: {
    slot: 'readerUrl',
    label: 'Reader URL',
    section: 'readwise-reader',
    ownerSource: 'readwise-reader',
    defaultKey: 'reader-url',
    type: 'url',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference', 'highlight'],
    bitIndex: 11,
    extractFromDoc: (doc) => doc.sourceItemUrl,
    extractFromHighlight: (highlight) => highlight.sourceItemUrl,
  },
  zoteroTags: {
    slot: 'zoteroTags',
    label: 'Zotero Tags',
    section: 'zotero',
    ownerSource: 'zotero',
    defaultKey: 'tags',
    type: 'node',
    cardinality: 'many',
    isTaxonomy: true,
    mountOn: ['reference', 'highlight'],
    bitIndex: 12,
    extractFromDoc: (doc, options) =>
      splitTagsIntoTaxonomyTerms(
        options.zoteroTags.excludeAutoTags && doc.manualTags ? doc.manualTags : doc.tags,
      ),
    extractFromHighlight: (highlight) => splitTagsIntoTaxonomyTerms(highlight.tags),
  },
  zoteroCollections: {
    slot: 'zoteroCollections',
    label: 'Zotero Collections',
    section: 'zotero',
    ownerSource: 'zotero',
    defaultKey: 'collections',
    type: 'node',
    cardinality: 'many',
    isTaxonomy: true,
    mountOn: ['reference'],
    bitIndex: 13,
    extractFromDoc: (doc) => doc.collections ?? [],
  },
  zoteroUrl: {
    slot: 'zoteroUrl',
    label: 'Zotero URL',
    section: 'zotero',
    ownerSource: 'zotero',
    defaultKey: 'zotero-url',
    type: 'url',
    cardinality: 'one',
    isTaxonomy: false,
    mountOn: ['reference', 'documentNote', 'highlight'],
    bitIndex: 14,
    extractFromDoc: (doc) => doc.sourceItemUrl ?? null,
    extractFromDocNote: (note) => note.sourceItemUrl ?? null,
    extractFromHighlight: (highlight) => highlight.sourceItemUrl ?? null,
  },
};

export const PUBLIC_PROP_SLOTS: readonly PublicPropSlot[] = [
  'title',
  'author',
  'sourceUrl',
  'publication',
  'summary',
  'publishedDate',
  'savedAt',
  'doi',
  'isbn',
  'citationKey',
  'folioSources',
  'readwiseTags',
  'readerUrl',
  'zoteroTags',
  'zoteroCollections',
  'zoteroUrl',
];

export const TAXONOMY_PROP_SLOTS: readonly TaxonomyPropSlot[] = [
  'readwiseTags',
  'zoteroTags',
  'zoteroCollections',
];

export const NODE_PROP_SLOTS: readonly NodePropSlot[] = [
  'author',
  'readwiseTags',
  'zoteroTags',
  'zoteroCollections',
];

export const SHARED_PROP_SLOTS: readonly PublicPropSlot[] = PUBLIC_PROP_SLOTS.filter(
  (slot) => PROP_SPECS[slot].ownerSource === null,
);

export const SHARED_NODE_PROP_SLOTS: readonly NodePropSlot[] = NODE_PROP_SLOTS.filter(
  (slot) => PROP_SPECS[slot].ownerSource === null,
);

export const SOURCE_PROP_SLOTS: Readonly<Record<SourceId, readonly PublicPropSlot[]>> = {
  'readwise-reader': PUBLIC_PROP_SLOTS.filter(
    (slot) => PROP_SPECS[slot].ownerSource === 'readwise-reader',
  ),
  zotero: PUBLIC_PROP_SLOTS.filter((slot) => PROP_SPECS[slot].ownerSource === 'zotero'),
};

export const SOURCE_NODE_PROP_SLOTS: Readonly<Record<SourceId, readonly NodePropSlot[]>> = {
  'readwise-reader': NODE_PROP_SLOTS.filter(
    (slot) => PROP_SPECS[slot].ownerSource === 'readwise-reader',
  ),
  zotero: NODE_PROP_SLOTS.filter((slot) => PROP_SPECS[slot].ownerSource === 'zotero'),
};

export function getSourcePropSlots(sourceId: SourceId): readonly PublicPropSlot[] {
  return SOURCE_PROP_SLOTS[sourceId];
}

export function getSourceNodePropSlots(sourceId: SourceId): readonly NodePropSlot[] {
  return SOURCE_NODE_PROP_SLOTS[sourceId];
}

export const SCHEMA_SPECS = {
  pluginId: PLUGIN_ID,
  builtinClassIdents: BUILTIN_CLASS_IDENTS,
  internalProps: INTERNAL_PROPS,
  tags: TAG_SPECS,
  sourceTags: SOURCE_TAG_SPECS,
  defaultPropTargets: DEFAULT_PROP_TARGETS,
  props: PROP_SPECS,
} as const;

export function createAllEnabledTagsMap(): TagEnablementMap {
  return {
    reference: true,
    documentNote: true,
    highlight: true,
  };
}

export function createAllEnabledPropsMap(): PropEnablementMap {
  return {
    title: true,
    author: true,
    sourceUrl: true,
    publication: true,
    summary: true,
    publishedDate: true,
    savedAt: true,
    doi: true,
    isbn: true,
    citationKey: true,
    folioSources: true,
    readwiseTags: true,
    readerUrl: true,
    zoteroTags: true,
    zoteroCollections: true,
    zoteroUrl: true,
  };
}

export function getApplicablePropSpecs(
  sourceId: SourceId,
  nodeKind: PublicTagSlot,
  enabled: PropEnablementMap,
): readonly PropSpec[] {
  const result: PropSpec[] = [];
  for (const slot of PUBLIC_PROP_SLOTS) {
    if (!enabled[slot]) {
      continue;
    }
    const spec = PROP_SPECS[slot];
    if (
      (spec.ownerSource === null || spec.ownerSource === sourceId) &&
      spec.mountOn.includes(nodeKind)
    ) {
      result.push(spec);
    }
  }
  return result;
}

export function getMountedPropSlotsForTag(
  tagSlot: PublicTagSlot,
  enabled: PropEnablementMap,
): readonly PublicPropSlot[] {
  const mounted: PublicPropSlot[] = [];
  for (const slot of PUBLIC_PROP_SLOTS) {
    if (!enabled[slot]) {
      continue;
    }
    if (PROP_SPECS[slot].mountOn.includes(tagSlot)) {
      mounted.push(slot);
    }
  }
  return mounted;
}

export function getUniqueDefaultPropTargets(
  specs: readonly PropSpec[],
): readonly DefaultPropTargetSpec[] {
  const seenKeys = new Set<DefaultPropKey>();
  const unique: DefaultPropTargetSpec[] = [];
  for (const spec of specs) {
    if (seenKeys.has(spec.defaultKey)) {
      continue;
    }
    seenKeys.add(spec.defaultKey);
    unique.push(DEFAULT_PROP_TARGETS[spec.defaultKey]);
  }
  return unique;
}
