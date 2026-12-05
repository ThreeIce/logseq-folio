import type {
  Cardinality,
  FeatureFlags,
  FeatureGate,
  NodePropSlot,
  PropValueType,
  PublicPropSlot,
  PublicTagSlot,
  RemoteDocumentMeta,
  RemoteHighlight,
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
} as const satisfies Record<string, InternalPropSpec>;

export interface TagSpec {
  readonly slot: PublicTagSlot;
  readonly defaultName: string;
  readonly defaultIdent: string;
  readonly extendsSlot: PublicTagSlot | null;
}

export const TAG_SPECS: Readonly<Record<PublicTagSlot, TagSpec>> = {
  reference: {
    slot: 'reference',
    defaultName: 'Reference',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/Reference`,
    extendsSlot: null,
  },
  documentNote: {
    slot: 'documentNote',
    defaultName: 'DocumentNote',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/DocumentNote`,
    extendsSlot: null,
  },
  readwiseNote: {
    slot: 'readwiseNote',
    defaultName: 'ReadwiseNote',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseNote`,
    extendsSlot: 'documentNote',
  },
  highlight: {
    slot: 'highlight',
    defaultName: 'Highlight',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/Highlight`,
    extendsSlot: null,
  },
  readwiseHighlight: {
    slot: 'readwiseHighlight',
    defaultName: 'ReadwiseHighlight',
    defaultIdent: `:plugin.class.${PLUGIN_ID}/ReadwiseHighlight`,
    extendsSlot: 'highlight',
  },
};

export const PUBLIC_TAG_SLOTS: readonly PublicTagSlot[] = [
  'reference',
  'documentNote',
  'readwiseNote',
  'highlight',
  'readwiseHighlight',
];

export type PropLevel = 'common' | 'source-specific';
export type PropEntityKind = 'doc' | 'highlight';
export type ExtractedPropValue = string | readonly string[] | null;

export interface BasePropSpec {
  readonly slot: PublicPropSlot;
  readonly defaultKey: string;
  readonly defaultIdent: string;
  readonly defaultDisplayName: string;
  readonly type: PropValueType;
  readonly cardinality: Cardinality;
  readonly level: PropLevel;
  readonly mountOn: PublicTagSlot;
  readonly featureGate?: FeatureGate;
  readonly bitIndex: number;
}

export interface DocPropSpec extends BasePropSpec {
  readonly entityKind: 'doc';
  readonly extract: (doc: RemoteDocumentMeta) => ExtractedPropValue;
}

export interface HighlightPropSpec extends BasePropSpec {
  readonly entityKind: 'highlight';
  readonly extract: (highlight: RemoteHighlight) => ExtractedPropValue;
}

export type PropSpec = DocPropSpec | HighlightPropSpec;

export const PROP_SPECS: Readonly<Record<PublicPropSlot, PropSpec>> = {
  title: {
    slot: 'title',
    defaultKey: 'title',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/title`,
    defaultDisplayName: 'Title',
    type: 'default',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 0,
    extract: (doc) => (doc.title.length > 0 ? doc.title : null),
  },
  author: {
    slot: 'author',
    defaultKey: 'author',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/author`,
    defaultDisplayName: 'Author',
    type: 'node',
    cardinality: 'many',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 1,
    extract: (doc) => doc.authors,
  },
  sourceUrl: {
    slot: 'sourceUrl',
    defaultKey: 'source-url',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/source-url`,
    defaultDisplayName: 'Source URL',
    type: 'url',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 2,
    extract: (doc) => doc.sourceUrl,
  },
  publication: {
    slot: 'publication',
    defaultKey: 'publication',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/publication`,
    defaultDisplayName: 'Publication',
    type: 'default',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 3,
    extract: (doc) => doc.publication,
  },
  summary: {
    slot: 'summary',
    defaultKey: 'summary',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/summary`,
    defaultDisplayName: 'Summary',
    type: 'default',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 4,
    extract: (doc) => doc.summary,
  },
  publishedDate: {
    slot: 'publishedDate',
    defaultKey: 'published-date',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/published-date`,
    defaultDisplayName: 'Published Date',
    type: 'date',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 5,
    extract: (doc) => doc.publishedDate,
  },
  savedAt: {
    slot: 'savedAt',
    defaultKey: 'saved-at',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/saved-at`,
    defaultDisplayName: 'Saved At',
    type: 'datetime',
    cardinality: 'one',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 6,
    extract: (doc) => doc.savedAt,
  },
  docTags: {
    slot: 'docTags',
    defaultKey: 'tags',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/tags`,
    defaultDisplayName: 'Tags',
    type: 'node',
    cardinality: 'many',
    level: 'common',
    entityKind: 'doc',
    mountOn: 'reference',
    featureGate: 'importReaderTags',
    bitIndex: 7,
    extract: (doc) => doc.tags,
  },
  docReaderUrl: {
    slot: 'docReaderUrl',
    defaultKey: 'reader-url',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/reader-url`,
    defaultDisplayName: 'Reader URL',
    type: 'url',
    cardinality: 'one',
    level: 'source-specific',
    entityKind: 'doc',
    mountOn: 'reference',
    bitIndex: 8,
    extract: (doc) => doc.sourceItemUrl,
  },
  highlightTags: {
    slot: 'highlightTags',
    defaultKey: 'tags',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/tags`,
    defaultDisplayName: 'Tags',
    type: 'node',
    cardinality: 'many',
    level: 'common',
    entityKind: 'highlight',
    mountOn: 'highlight',
    featureGate: 'importReaderTags',
    bitIndex: 0,
    extract: (highlight) => highlight.tags,
  },
  highlightReaderUrl: {
    slot: 'highlightReaderUrl',
    defaultKey: 'reader-url',
    defaultIdent: `:plugin.property.${PLUGIN_ID}/reader-url`,
    defaultDisplayName: 'Reader URL',
    type: 'url',
    cardinality: 'one',
    level: 'source-specific',
    entityKind: 'highlight',
    mountOn: 'readwiseHighlight',
    bitIndex: 1,
    extract: (highlight) => highlight.sourceItemUrl,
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
  'docTags',
  'docReaderUrl',
  'highlightTags',
  'highlightReaderUrl',
];

export const NODE_PROP_SLOTS: readonly NodePropSlot[] = [
  'author',
  'docTags',
  'highlightTags',
];

export const SCHEMA_SPECS = {
  pluginId: PLUGIN_ID,
  builtinClassIdents: BUILTIN_CLASS_IDENTS,
  internalProps: INTERNAL_PROPS,
  tags: TAG_SPECS,
  props: PROP_SPECS,
} as const;

export function isPropSpecActive(spec: PropSpec, features: FeatureFlags): boolean {
  if (!spec.featureGate) {
    return true;
  }
  return features[spec.featureGate];
}

export function getActivePropSpecs(
  features: FeatureFlags,
  entityKind: 'doc',
): readonly DocPropSpec[];
export function getActivePropSpecs(
  features: FeatureFlags,
  entityKind: 'highlight',
): readonly HighlightPropSpec[];
export function getActivePropSpecs(
  features: FeatureFlags,
  entityKind?: PropEntityKind,
): readonly PropSpec[];
export function getActivePropSpecs(
  features: FeatureFlags,
  entityKind?: PropEntityKind,
): readonly PropSpec[] {
  const result: PropSpec[] = [];
  for (const slot of PUBLIC_PROP_SLOTS) {
    const spec = PROP_SPECS[slot];
    if (!isPropSpecActive(spec, features)) {
      continue;
    }
    if (entityKind !== undefined && spec.entityKind !== entityKind) {
      continue;
    }
    result.push(spec);
  }
  return result;
}

export function getUniqueDefaultPropSpecs(specs: readonly PropSpec[]): readonly PropSpec[] {
  const seenKeys = new Set<string>();
  const unique: PropSpec[] = [];
  for (const spec of specs) {
    if (seenKeys.has(spec.defaultKey)) {
      continue;
    }
    seenKeys.add(spec.defaultKey);
    unique.push(spec);
  }
  return unique;
}

export function getMountedPropSlotsForTag(
  tagSlot: PublicTagSlot,
  features: FeatureFlags,
): readonly PublicPropSlot[] {
  const mounted: PublicPropSlot[] = [];
  for (const slot of PUBLIC_PROP_SLOTS) {
    const spec = PROP_SPECS[slot];
    if (spec.mountOn === tagSlot && isPropSpecActive(spec, features)) {
      mounted.push(slot);
    }
  }
  return mounted;
}
