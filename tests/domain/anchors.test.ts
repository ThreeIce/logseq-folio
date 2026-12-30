import { describe, expect, it } from 'vitest';
import {
  CONTAINER_ROLES,
  FOLIO_UUID_NAMESPACE,
  generateDeterministicUuidV5,
  isAnchorKeyForSource,
  makeAnchorKey,
  makeContainerMapKey,
  makeContainerUuidSeed,
  parseAnchorKey,
} from '../../src/domain/anchors';

const DNS_NAMESPACE_UUID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

describe('anchors', () => {
  it('encodes and decodes anchor keys across all entity kinds', () => {
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc_123');
    expect(docAnchor).toBe('readwise-reader:doc:doc_123');
    expect(parseAnchorKey(docAnchor)).toEqual({
      source: 'readwise-reader',
      kind: 'doc',
      remoteId: 'doc_123',
    });
    expect(isAnchorKeyForSource(docAnchor, 'readwise-reader')).toBe(true);

    const colonIdAnchor = makeAnchorKey('readwise-reader', 'highlight', 'hl:sub:456');
    expect(parseAnchorKey(colonIdAnchor)).toEqual({
      source: 'readwise-reader',
      kind: 'highlight',
      remoteId: 'hl:sub:456',
    });

    const noteAnchor = makeAnchorKey('readwise-reader', 'doc-note', 'doc_123');
    expect(parseAnchorKey(noteAnchor)?.kind).toBe('doc-note');

    const hlNoteAnchor = makeAnchorKey('readwise-reader', 'highlight-note', 'hl_99');
    expect(parseAnchorKey(hlNoteAnchor)?.kind).toBe('highlight-note');

    const zoteroAnchor = makeAnchorKey('zotero', 'doc', 'ABCD1234');
    expect(zoteroAnchor).toBe('zotero:doc:ABCD1234');
    expect(parseAnchorKey(zoteroAnchor)).toEqual({
      source: 'zotero',
      kind: 'doc',
      remoteId: 'ABCD1234',
    });
    expect(isAnchorKeyForSource(zoteroAnchor, 'zotero')).toBe(true);
    expect(isAnchorKeyForSource(zoteroAnchor, 'readwise-reader')).toBe(false);
    expect(isAnchorKeyForSource(docAnchor, 'zotero')).toBe(false);
  });

  it('rejects empty remoteId and malformed anchor strings', () => {
    expect(() => makeAnchorKey('readwise-reader', 'doc', '')).toThrow();
    expect(parseAnchorKey('')).toBeNull();
    expect(parseAnchorKey('readwise-reader:doc')).toBeNull();
    expect(parseAnchorKey('readwise-reader:doc:')).toBeNull();
    expect(parseAnchorKey('unknown-source:doc:123')).toBeNull();
    expect(parseAnchorKey('readwise-reader:unknown-kind:123')).toBeNull();
    expect(isAnchorKeyForSource('invalid', 'readwise-reader')).toBe(false);
  });

  it('builds deterministic container seeds and map keys', () => {
    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'abc123');
    expect(CONTAINER_ROLES).toEqual({
      documentNotes: 'document-notes',
      highlights: 'highlights',
    });
    expect(makeContainerUuidSeed(docAnchor, CONTAINER_ROLES.documentNotes)).toBe(
      'container:readwise-reader:doc:abc123:document-notes',
    );
    expect(makeContainerUuidSeed(docAnchor, CONTAINER_ROLES.highlights)).toBe(
      'container:readwise-reader:doc:abc123:highlights',
    );
    expect(makeContainerMapKey(42, CONTAINER_ROLES.highlights)).toBe('42:highlights');
  });

  it('generates deterministic RFC 4122 UUIDv5 values matching standard test vectors', async () => {
    const rfcVector = await generateDeterministicUuidV5('python.org', DNS_NAMESPACE_UUID);
    expect(rfcVector).toBe('886313e1-3b8a-5372-9b90-0c9aee199e5d');

    const docAnchor = makeAnchorKey('readwise-reader', 'doc', 'doc_xyz');
    const uuid1 = await generateDeterministicUuidV5(docAnchor);
    const uuid2 = await generateDeterministicUuidV5(docAnchor, FOLIO_UUID_NAMESPACE);
    const uuidOther = await generateDeterministicUuidV5(
      makeContainerUuidSeed(docAnchor, CONTAINER_ROLES.highlights),
    );

    expect(uuid1).toBe(uuid2);
    expect(uuid1).not.toBe(uuidOther);
    expect(uuid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('throws on invalid namespace UUID', async () => {
    await expect(generateDeterministicUuidV5('seed', 'not-a-uuid')).rejects.toThrow();
  });
});
