import { describe, expect, it } from 'vitest';
import type { EntityRef, PlannedSourceBaselineUpdate, SyncBaselineV1 } from '../../src/domain/types';
import {
  collectOtherSourcesHeldKeys,
  computeMultiValueMerge,
  getSourceBaselineKeys,
  needsSyncBaselineCommit,
  normalizeNodeBaselineKey,
  parseSyncBaseline,
  resolveAndSerializeSyncBaseline,
} from '../../src/reconcile/multi-value-merge';

describe('multi-value-merge', () => {
  describe('normalizeNodeBaselineKey', () => {
    it('normalizes UUID to lowercase and falls back to eid:<entityId>', () => {
      expect(normalizeNodeBaselineKey('  ABC-DEF-123  ', 42)).toBe('abc-def-123');
      expect(normalizeNodeBaselineKey('', 42)).toBe('eid:42');
      expect(normalizeNodeBaselineKey(null, 42)).toBe('eid:42');
      expect(normalizeNodeBaselineKey(undefined, undefined)).toBeNull();
    });
  });

  describe('parseSyncBaseline', () => {
    it('parses valid v1 JSON strings and objects, sorting and deduplicating keys', () => {
      const rawJson = JSON.stringify({
        v: 1,
        sources: {
          zotero: {
            ':user.property/topic': ['uuid-b', 'uuid-a', 'uuid-a', ''],
            ':user.property/empty': [],
          },
          'readwise-reader': {
            ':plugin.property.logseq-folio/author': ['uuid-c'],
          },
          'unknown-source': {
            ':user.property/topic': ['ignored'],
          },
        },
      });

      const parsed = parseSyncBaseline(rawJson);
      expect(parsed).toEqual({
        v: 1,
        sources: {
          'readwise-reader': {
            ':plugin.property.logseq-folio/author': ['uuid-c'],
          },
          zotero: {
            ':user.property/topic': ['uuid-a', 'uuid-b'],
          },
        },
      });

      expect(parseSyncBaseline(parsed)).toEqual(parsed);
    });

    it('returns null on invalid, malformed, or unsupported versions', () => {
      expect(parseSyncBaseline(null)).toBeNull();
      expect(parseSyncBaseline(undefined)).toBeNull();
      expect(parseSyncBaseline('')).toBeNull();
      expect(parseSyncBaseline('{not-json')).toBeNull();
      expect(parseSyncBaseline(JSON.stringify({ v: 2, sources: {} }))).toBeNull();
      expect(parseSyncBaseline(JSON.stringify({ v: 1, sources: [] }))).toBeNull();
    });
  });

  describe('computeMultiValueMerge', () => {
    it('preserves local manual additions on cold start and unions remoteNow', () => {
      const result = computeMultiValueMerge({
        current: ['manual-1', 'shared'],
        remoteNow: ['shared', 'remote-2'],
        prevBaselineForSource: new Set(),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });

      expect(result.merged).toEqual(['manual-1', 'shared', 'remote-2']);
      expect(result.nextBaselineItems).toEqual(['shared', 'remote-2']);
      expect(result.nextBaselineKeys).toEqual(['remote-2', 'shared']);
      expect(result.changed).toBe(true);
    });

    it('removes items dropped by remote since baseline while preserving manual additions', () => {
      const result = computeMultiValueMerge({
        current: ['a', 'b', 'manual'],
        remoteNow: ['b', 'c'],
        prevBaselineForSource: new Set(['a', 'b']),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });

      expect(result.merged).toEqual(['b', 'manual', 'c']);
      expect(result.nextBaselineItems).toEqual(['b', 'c']);
      expect(result.nextBaselineKeys).toEqual(['b', 'c']);
      expect(result.changed).toBe(true);
    });

    it('retains manual values when remote becomes empty and empties merged when no manual values exist', () => {
      const withManual = computeMultiValueMerge({
        current: ['a', 'manual'],
        remoteNow: [],
        prevBaselineForSource: new Set(['a']),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });
      expect(withManual.merged).toEqual(['manual']);
      expect(withManual.nextBaselineItems).toEqual([]);
      expect(withManual.changed).toBe(true);

      const withoutManual = computeMultiValueMerge({
        current: ['a'],
        remoteNow: [],
        prevBaselineForSource: new Set(['a']),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });
      expect(withoutManual.merged).toEqual([]);
      expect(withoutManual.nextBaselineItems).toEqual([]);
      expect(withoutManual.changed).toBe(true);
    });

    it('restores remotely held items deleted locally while keeping manual additions', () => {
      const result = computeMultiValueMerge({
        current: ['manual'],
        remoteNow: ['a', 'b'],
        prevBaselineForSource: new Set(['a', 'b']),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });

      expect(result.merged).toEqual(['manual', 'a', 'b']);
      expect(result.changed).toBe(true);
    });

    it('does not remove an item dropped by this source when another source holds it', () => {
      const existing: SyncBaselineV1 = {
        v: 1,
        sources: {
          'readwise-reader': { ':user.property/topic': ['shared', 'rw-only'] },
          zotero: { ':user.property/topic': ['shared', 'z-only'] },
        },
      };

      const result = computeMultiValueMerge({
        current: ['shared', 'rw-only', 'z-only', 'manual'],
        remoteNow: [],
        prevBaselineForSource: getSourceBaselineKeys(
          existing,
          'readwise-reader',
          ':user.property/topic',
        ),
        otherSourcesHeldKeys: collectOtherSourcesHeldKeys(
          existing,
          'readwise-reader',
          ':user.property/topic',
        ),
        getKey: (x) => x,
      });

      expect(result.merged).toEqual(['shared', 'z-only', 'manual']);
      expect(result.changed).toBe(true);
    });

    it('reports changed=false when deduplicated current already matches merged', () => {
      const result = computeMultiValueMerge({
        current: ['b', 'a', 'manual'],
        remoteNow: ['a', 'b'],
        prevBaselineForSource: new Set(['a', 'b']),
        otherSourcesHeldKeys: new Set(),
        getKey: (x) => x,
      });

      expect(result.merged).toEqual(['b', 'a', 'manual']);
      expect(result.changed).toBe(false);
    });
  });

  describe('resolveAndSerializeSyncBaseline & needsSyncBaselineCommit', () => {
    it('resolves temp/existing node refs, prunes inactive props for active source, and keeps other sources untouched', () => {
      const existingRaw: SyncBaselineV1 = {
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/old-topic': ['old-uuid'],
            ':user.property/topic': ['uuid-a'],
          },
          zotero: {
            ':user.property/old-topic': ['zotero-kept'],
          },
        },
      };

      const update: PlannedSourceBaselineUpdate = {
        sourceId: 'readwise-reader',
        existingRaw,
        activeMultiValuePropIdents: new Set([':user.property/topic', ':user.property/scalar-many']),
        entriesByPropIdent: new Map([
          [
            ':user.property/topic',
            [
              { kind: 'node-ref', ref: { kind: 'existing', entityId: 1, uuid: 'UUID-A' } },
              { kind: 'node-ref', ref: { kind: 'temp', tempId: 'node-page:1' } },
            ],
          ],
          [
            ':user.property/scalar-many',
            [
              { kind: 'literal', value: 'beta' },
              { kind: 'literal', value: 'alpha' },
            ],
          ],
        ]),
      };

      expect(needsSyncBaselineCommit(update)).toBe(true);

      const resolved = resolveAndSerializeSyncBaseline(update, (ref: EntityRef) =>
        ref.kind === 'temp' && ref.tempId === 'node-page:1'
          ? 'UUID-NEW'
          : ref.kind === 'existing'
            ? ref.uuid
            : null,
      );

      expect(resolved.changed).toBe(true);
      expect(resolved.nextBaseline).toEqual({
        v: 1,
        sources: {
          'readwise-reader': {
            ':user.property/scalar-many': ['alpha', 'beta'],
            ':user.property/topic': ['uuid-a', 'uuid-new'],
          },
          zotero: {
            ':user.property/old-topic': ['zotero-kept'],
          },
        },
      });
      expect(resolved.serialized).toBe(JSON.stringify(resolved.nextBaseline));
    });

    it('returns serialized=null when all sources become empty and changed=false when already null', () => {
      const clearUpdate: PlannedSourceBaselineUpdate = {
        sourceId: 'readwise-reader',
        existingRaw: {
          v: 1,
          sources: {
            'readwise-reader': { ':user.property/topic': ['uuid-a'] },
          },
        },
        activeMultiValuePropIdents: new Set([':user.property/topic']),
        entriesByPropIdent: new Map(),
      };
      const cleared = resolveAndSerializeSyncBaseline(clearUpdate, () => null);
      expect(cleared.serialized).toBeNull();
      expect(cleared.nextBaseline).toBeNull();
      expect(cleared.changed).toBe(true);
      expect(needsSyncBaselineCommit(clearUpdate)).toBe(true);

      const noopUpdate: PlannedSourceBaselineUpdate = {
        sourceId: 'readwise-reader',
        existingRaw: null,
        activeMultiValuePropIdents: new Set([':user.property/topic']),
        entriesByPropIdent: new Map(),
      };
      const noop = resolveAndSerializeSyncBaseline(noopUpdate, () => null);
      expect(noop.serialized).toBeNull();
      expect(noop.changed).toBe(false);
      expect(needsSyncBaselineCommit(noopUpdate)).toBe(false);
    });
  });
});
