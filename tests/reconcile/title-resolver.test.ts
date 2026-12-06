import { describe, expect, it } from 'vitest';
import type { SnapshotPageCandidate } from '../../src/domain/types';
import {
  UNTITLED_REFERENCE_FALLBACK,
  escapeNodePageTitle,
  escapePageTitle,
  resolveNewReferencePageTitle,
} from '../../src/reconcile/title-resolver';

function makeCandidate(entityId: number, title: string): SnapshotPageCandidate {
  return {
    entityId,
    uuid: `uuid-${entityId}`,
    title,
    aliases: [],
    tagIdents: [],
    effectiveTagIdents: new Set<string>(),
  };
}

describe('escapePageTitle and escapeNodePageTitle', () => {
  it('replaces slashes with fullwidth solidus and collapses whitespace and newlines', () => {
    expect(escapePageTitle('  A/B / C\n\tD   E  ')).toBe('A／B ／ C D E');
    expect(escapeNodePageTitle('AC/DC\r\nLive')).toBe('AC／DC Live');
  });

  it('escapes hash and bracket syntax characters so Logseq DB does not parse tags or refs', () => {
    expect(escapePageTitle('AIGC Weekly #88 [Notes]')).toBe('AIGC Weekly ＃88 ［Notes］');
    expect(escapeNodePageTitle('Author [#1]')).toBe('Author ［＃1］');
  });

  it('returns empty string for blank input', () => {
    expect(escapePageTitle('   \n\t  ')).toBe('');
  });
});

describe('resolveNewReferencePageTitle', () => {
  it('uses fallback title when raw title is blank', () => {
    const reserved = new Set<string>();
    const title = resolveNewReferencePageTitle('   ', 'doc-123456', new Map(), reserved);
    expect(title).toBe(UNTITLED_REFERENCE_FALLBACK);
    expect(reserved.has(UNTITLED_REFERENCE_FALLBACK.toLowerCase())).toBe(true);
  });

  it('appends short remoteDocId suffix on case-insensitive collision with existing graph page', () => {
    const existing = new Map<string, readonly SnapshotPageCandidate[]>([
      ['deep learning', [makeCandidate(10, 'Deep Learning')]],
    ]);
    const reserved = new Set<string>();

    const title = resolveNewReferencePageTitle(
      'deep learning',
      'rw-doc-987654',
      existing,
      reserved,
    );
    expect(title).toBe('deep learning (987654)');
  });

  it('increments numeric disambiguator when both base and primary suffix collide', () => {
    const existing = new Map<string, readonly SnapshotPageCandidate[]>([
      ['notes', [makeCandidate(1, 'Notes')]],
      ['notes (abcdef)', [makeCandidate(2, 'Notes (abcdef)')]],
      ['notes (abcdef-2)', [makeCandidate(3, 'Notes (abcdef-2)')]],
    ]);
    const reserved = new Set<string>();

    const title = resolveNewReferencePageTitle('Notes', 'id-abcdef', existing, reserved);
    expect(title).toBe('Notes (abcdef-3)');
  });

  it('deduplicates collisions across multiple new documents in the same batch', () => {
    const existing = new Map<string, readonly SnapshotPageCandidate[]>();
    const reserved = new Set<string>();

    const t1 = resolveNewReferencePageTitle('API / Guide', 'doc-111111', existing, reserved);
    const t2 = resolveNewReferencePageTitle('api / guide', 'doc-222222', existing, reserved);
    const t3 = resolveNewReferencePageTitle('API / Guide', 'doc-222222', existing, reserved);

    expect(t1).toBe('API ／ Guide');
    expect(t2).toBe('api ／ guide (222222)');
    expect(t3).toBe('API ／ Guide (222222-2)');
  });
});
