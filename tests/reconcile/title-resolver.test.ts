import { describe, expect, it } from 'vitest';
import type { SnapshotPageCandidate } from '../../src/domain/types';
import {
  UNTITLED_REFERENCE_FALLBACK,
  escapeNodePageTitle,
  escapePageTitle,
  formatTaxonomyPageTitle,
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

  it('supports custom replacements, empty string stripping, and literal $ safety', () => {
    const custom = { slashReplacement: '-', hashReplacement: '_', preserveTaxonomyHierarchy: true };
    expect(escapePageTitle('API/Guide #42 [Draft]', custom)).toBe('API-Guide _42 ［Draft］');
    expect(escapeNodePageTitle('AC/DC #1', custom)).toBe('AC-DC _1');

    const stripped = { slashReplacement: '', hashReplacement: '', preserveTaxonomyHierarchy: true };
    expect(escapePageTitle('A/B #99 [Note]', stripped)).toBe('AB 99 ［Note］');
    expect(escapeNodePageTitle('Author/#1', stripped)).toBe('Author1');
    expect(escapePageTitle('/// ###', stripped)).toBe('');

    const dollarSafe = { slashReplacement: '$&', hashReplacement: '$1$$', preserveTaxonomyHierarchy: true };
    expect(escapePageTitle('A/B #C', dollarSafe)).toBe('A$&B $1$$C');
    expect(escapeNodePageTitle('X/Y #Z', dollarSafe)).toBe('X$&Y $1$$Z');
  });
});

describe('formatTaxonomyPageTitle', () => {
  it('preserves hierarchy separators when enabled and escapes literal slashes, hashes, and brackets per segment', () => {
    const enabled = { slashReplacement: '／', hashReplacement: '＃', preserveTaxonomyHierarchy: true };
    expect(formatTaxonomyPageTitle({ segments: ['Design', 'UI/UX'] }, enabled)).toBe('Design/UI／UX');
    expect(formatTaxonomyPageTitle({ segments: ['Research', 'AI', 'Agents'] }, enabled)).toBe(
      'Research/AI/Agents',
    );
    expect(formatTaxonomyPageTitle({ segments: ['Topic #1', '[Draft]/v2'] }, enabled)).toBe(
      'Topic ＃1/［Draft］／v2',
    );
  });

  it('joins segments with slashReplacement when preserveTaxonomyHierarchy is false', () => {
    const disabled = {
      slashReplacement: '／',
      hashReplacement: '＃',
      preserveTaxonomyHierarchy: false,
    };
    expect(formatTaxonomyPageTitle({ segments: ['Design', 'UI/UX'] }, disabled)).toBe('Design／UI／UX');
    expect(formatTaxonomyPageTitle({ segments: ['Research', 'AI', 'Agents'] }, disabled)).toBe(
      'Research／AI／Agents',
    );
  });

  it('filters blank segments and returns empty string when nothing remains', () => {
    expect(formatTaxonomyPageTitle({ segments: ['  ', 'AI', ''] })).toBe('AI');
    expect(formatTaxonomyPageTitle({ segments: ['  ', ''] })).toBe('');
    expect(formatTaxonomyPageTitle({ segments: [] })).toBe('');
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

  it('applies custom titleSanitization and falls back to Untitled Reference when stripping leaves blank', () => {
    const existing = new Map<string, readonly SnapshotPageCandidate[]>();
    const reserved = new Set<string>();

    const customTitle = resolveNewReferencePageTitle(
      'AI/ML #12',
      'doc-111111',
      existing,
      reserved,
      { slashReplacement: '-', hashReplacement: '_', preserveTaxonomyHierarchy: true },
    );
    expect(customTitle).toBe('AI-ML _12');

    const strippedTitle = resolveNewReferencePageTitle(
      'AI/ML #12',
      'doc-222222',
      existing,
      reserved,
      { slashReplacement: '', hashReplacement: '', preserveTaxonomyHierarchy: true },
    );
    expect(strippedTitle).toBe('AIML 12');

    const blankAfterStrip = resolveNewReferencePageTitle(
      '/// ###',
      'doc-333333',
      existing,
      reserved,
      { slashReplacement: '', hashReplacement: '', preserveTaxonomyHierarchy: true },
    );
    expect(blankAfterStrip).toBe(UNTITLED_REFERENCE_FALLBACK);
  });
});
