import type { BlockEntity, ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import type { ReferencePageIdentity } from '../../src/domain/types';
import { LogseqSdk } from '../../src/logseq/logseq-sdk';
import {
  captureEditorContext,
  formatPageReference,
  insertReferenceAtCapturedEditor,
} from '../../src/logseq/reference-inserter';
import { runEffect, runWithTestClock } from '../helpers/effect-test';

function createMockBlock(overrides: Partial<BlockEntity> = {}): BlockEntity {
  return {
    id: 101,
    uuid: 'block-uuid-1',
    order: 'a0',
    format: 'markdown',
    parent: { id: 1 },
    title: 'Default title',
    fullTitle: 'Default title',
    content: 'Default content',
    page: { id: 1 },
    createdAt: 1,
    updatedAt: 1,
    'collapsed?': false,
    ...overrides,
  };
}

function createMockSdk(overrides: {
  hideMainUI?: ReturnType<typeof vi.fn>;
  Editor?: Partial<Record<keyof ILSPluginUser['Editor'], unknown>>;
} = {}): ILSPluginUser {
  return {
    hideMainUI: overrides.hideMainUI ?? vi.fn(),
    Editor: {
      ...(overrides.Editor ?? {}),
    },
  } as unknown as ILSPluginUser;
}

const runInsertWithTestClock = (
  sdk: ILSPluginUser,
  target: ReferencePageIdentity,
  context: Parameters<typeof insertReferenceAtCapturedEditor>[1],
  options?: Parameters<typeof insertReferenceAtCapturedEditor>[2],
) =>
  runWithTestClock(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        insertReferenceAtCapturedEditor(target, context, options),
      );
      yield* TestClock.adjust(0);
      return yield* Fiber.join(fiber);
    }),
    LogseqSdk.layer(sdk),
  );

describe('logseq/reference-inserter', () => {
  describe('formatPageReference', () => {
    it('formats canonical [[uuid]] syntax regardless of duplicate, renamed, or special-char titles', () => {
      const target: ReferencePageIdentity = {
        entityId: 42,
        uuid: '67a1b2c3-d4e5-4f6a-8b9c-0d1e2f3a4b5c',
        title: 'AI / Systems #Tag [Renamed] (2)',
      };

      expect(formatPageReference(target)).toBe('[[67a1b2c3-d4e5-4f6a-8b9c-0d1e2f3a4b5c]]');
    });

    it('trims uuid and falls back to trimmed title only when uuid is blank', () => {
      expect(
        formatPageReference({
          entityId: 1,
          uuid: '  uuid-trimmed  ',
          title: 'Ignored',
        }),
      ).toBe('[[uuid-trimmed]]');

      expect(
        formatPageReference({
          entityId: 2,
          uuid: '   ',
          title: '  Fallback Title  ',
        }),
      ).toBe('[[Fallback Title]]');
    });
  });

  describe('captureEditorContext', () => {
    it('prefers slashEventUuid and captures cursor position and editing block content', async () => {
      const getCurrentBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'other-block' }));
      const getEditingCursorPosition = vi.fn().mockResolvedValue({ pos: 12 });
      const getEditingBlockContent = vi.fn().mockResolvedValue('Reading notes here');
      const sdk = createMockSdk({
        Editor: {
          getCurrentBlock,
          getEditingCursorPosition,
          getEditingBlockContent,
        },
      });

      const ctx = await runEffect(
        captureEditorContext('  slash-block-uuid  '),
        LogseqSdk.layer(sdk),
      );

      expect(ctx).toEqual({
        blockUuid: 'slash-block-uuid',
        cursorPos: 12,
        blockContentBefore: 'Reading notes here',
      });
      expect(getCurrentBlock).not.toHaveBeenCalled();
    });

    it('falls back to getCurrentBlock and getBlock when slashEventUuid and editing content are absent', async () => {
      const getCurrentBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'current-uuid' }));
      const getEditingCursorPosition = vi.fn().mockResolvedValue(null);
      const getEditingBlockContent = vi.fn().mockRejectedValue(new Error('not editing'));
      const getBlock = vi
        .fn()
        .mockResolvedValue(createMockBlock({ uuid: 'current-uuid', content: 'Stored block text' }));
      const sdk = createMockSdk({
        Editor: {
          getCurrentBlock,
          getEditingCursorPosition,
          getEditingBlockContent,
          getBlock,
        },
      });

      const ctx = await runEffect(captureEditorContext(), LogseqSdk.layer(sdk));

      expect(ctx).toEqual({
        blockUuid: 'current-uuid',
        cursorPos: null,
        blockContentBefore: 'Stored block text',
      });
      expect(getBlock).toHaveBeenCalledWith('current-uuid');
    });

    it('returns null without throwing when no block uuid is available or host methods are missing', async () => {
      const sdk = createMockSdk({ Editor: {} });
      await expect(runEffect(captureEditorContext(), LogseqSdk.layer(sdk))).resolves.toBeNull();

      const failingSdk = createMockSdk({
        Editor: {
          getCurrentBlock: vi.fn().mockRejectedValue(new Error('host unavailable')),
        },
      });
      await expect(
        runEffect(captureEditorContext(), LogseqSdk.layer(failingSdk)),
      ).resolves.toBeNull();
    });
  });

  describe('insertReferenceAtCapturedEditor', () => {
    const target: ReferencePageIdentity = {
      entityId: 77,
      uuid: 'page-uuid-77',
      title: 'Deep Work / Notes #Reference',
    };

    it('uses Path 1 (cursor) when current block matches captured context', async () => {
      const callOrder: string[] = [];
      const hideMainUI = vi.fn(() => {
        callOrder.push('hideMainUI');
      });
      const getCurrentBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'blk-1' }));
      const insertAtEditingCursor = vi.fn(async () => {
        callOrder.push('insertAtEditingCursor');
      });
      const editBlock = vi.fn();
      const sdk = createMockSdk({
        hideMainUI,
        Editor: {
          getCurrentBlock,
          insertAtEditingCursor,
          editBlock,
        },
      });

      const outcome = await runEffect(
        insertReferenceAtCapturedEditor(
          target,
          { blockUuid: 'blk-1', cursorPos: 5, blockContentBefore: 'Note ' },
          {
            settle: async () => {
              callOrder.push('settle');
            },
          },
        ),
        LogseqSdk.layer(sdk),
      );

      expect(outcome).toEqual({
        ok: true,
        insertedText: '[[page-uuid-77]]',
        method: 'cursor',
      });
      expect(hideMainUI).toHaveBeenCalledWith({ restoreEditingCursor: true });
      expect(insertAtEditingCursor).toHaveBeenCalledWith('[[page-uuid-77]]');
      expect(editBlock).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['hideMainUI', 'settle', 'insertAtEditingCursor']);
    });

    it('skips Path 1 and jumps directly to Path 2 (edit_block) when current block mismatches context', async () => {
      const callOrder: string[] = [];
      const getCurrentBlock = vi
        .fn()
        .mockResolvedValue(createMockBlock({ uuid: 'wrong-other-block' }));
      const getBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'original-block' }));
      const editBlock = vi.fn(async () => {
        callOrder.push('editBlock');
      });
      const insertAtEditingCursor = vi.fn(async () => {
        callOrder.push('insertAtEditingCursor');
      });
      const sdk = createMockSdk({
        Editor: {
          getCurrentBlock,
          getBlock,
          editBlock,
          insertAtEditingCursor,
        },
      });

      const outcome = await runInsertWithTestClock(sdk, target, {
        blockUuid: 'original-block',
        cursorPos: 9,
        blockContentBefore: 'See note ',
      });

      expect(outcome).toEqual({
        ok: true,
        insertedText: '[[page-uuid-77]]',
        method: 'edit_block',
      });
      expect(editBlock).toHaveBeenCalledWith('original-block', { pos: 9 });
      expect(insertAtEditingCursor).toHaveBeenCalledTimes(1);
      expect(insertAtEditingCursor).toHaveBeenCalledWith('[[page-uuid-77]]');
      expect(callOrder).toEqual(['editBlock', 'insertAtEditingCursor']);
    });

    it('falls back to Path 3 (block_splice) at exact mid-block offset when Path 1 and Path 2 fail', async () => {
      const getCurrentBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'blk-mid' }));
      const insertAtEditingCursor = vi.fn().mockRejectedValue(new Error('cursor lost'));
      const editBlock = vi.fn().mockRejectedValue(new Error('editBlock failed'));
      const getBlock = vi
        .fn()
        .mockResolvedValue(createMockBlock({ uuid: 'blk-mid', content: 'Prefix  suffix' }));
      const updateBlock = vi.fn().mockResolvedValue(undefined);
      const sdk = createMockSdk({
        Editor: {
          getCurrentBlock,
          insertAtEditingCursor,
          editBlock,
          getBlock,
          updateBlock,
        },
      });

      const outcome = await runInsertWithTestClock(sdk, target, {
        blockUuid: 'blk-mid',
        cursorPos: 7,
        blockContentBefore: 'Prefix  suffix',
      });

      expect(outcome).toEqual({
        ok: true,
        insertedText: '[[page-uuid-77]]',
        method: 'block_splice',
      });
      expect(updateBlock).toHaveBeenCalledWith('blk-mid', 'Prefix [[page-uuid-77]] suffix');
    });

    it('handles null cursorPos in Path 3 (block_splice) with space separation rules', async () => {
      const updateBlock = vi.fn().mockResolvedValue(undefined);
      const sdkNoTrailingSpace = createMockSdk({
        Editor: {
          getBlock: vi
            .fn()
            .mockResolvedValue(createMockBlock({ uuid: 'blk-a', content: 'See paper' })),
          updateBlock,
        },
      });

      const firstOutcome = await runInsertWithTestClock(sdkNoTrailingSpace, target, {
        blockUuid: 'blk-a',
        cursorPos: null,
        blockContentBefore: 'See paper',
      });
      expect(firstOutcome).toEqual({
        ok: true,
        insertedText: '[[page-uuid-77]]',
        method: 'block_splice',
      });
      expect(updateBlock).toHaveBeenLastCalledWith('blk-a', 'See paper [[page-uuid-77]]');

      const sdkWithTrailingSpace = createMockSdk({
        Editor: {
          getBlock: vi
            .fn()
            .mockResolvedValue(createMockBlock({ uuid: 'blk-b', content: 'See paper ' })),
          updateBlock,
        },
      });

      const secondOutcome = await runInsertWithTestClock(sdkWithTrailingSpace, target, {
        blockUuid: 'blk-b',
        cursorPos: null,
        blockContentBefore: 'See paper ',
      });
      expect(secondOutcome).toEqual({
        ok: true,
        insertedText: '[[page-uuid-77]]',
        method: 'block_splice',
      });
      expect(updateBlock).toHaveBeenLastCalledWith('blk-b', 'See paper [[page-uuid-77]]');
    });

    it('returns block_missing when the captured block was deleted before fallback insertion', async () => {
      const getCurrentBlock = vi.fn().mockResolvedValue(createMockBlock({ uuid: 'other-blk' }));
      const getBlock = vi.fn().mockResolvedValue(null);
      const editBlock = vi.fn();
      const updateBlock = vi.fn();
      const sdk = createMockSdk({
        Editor: {
          getCurrentBlock,
          insertAtEditingCursor: vi.fn(),
          editBlock,
          getBlock,
          updateBlock,
        },
      });

      const outcome = await runInsertWithTestClock(sdk, target, {
        blockUuid: 'deleted-blk',
        cursorPos: 3,
        blockContentBefore: 'old',
      });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toBe('block_missing');
      }
      expect(editBlock).not.toHaveBeenCalled();
      expect(updateBlock).not.toHaveBeenCalled();
    });

    it('returns block_missing when context is null and cursor insertion is unavailable', async () => {
      const sdk = createMockSdk({ Editor: {} });

      const outcome = await runInsertWithTestClock(sdk, target, null);

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toBe('block_missing');
      }
    });

    it('returns insert_failed when Path 3 updateBlock rejects', async () => {
      const sdk = createMockSdk({
        Editor: {
          getBlock: vi.fn().mockResolvedValue(createMockBlock({ uuid: 'blk-err', content: 'abc' })),
          updateBlock: vi.fn().mockRejectedValue(new Error('DB write rejected')),
        },
      });

      const outcome = await runInsertWithTestClock(sdk, target, {
        blockUuid: 'blk-err',
        cursorPos: 1,
        blockContentBefore: 'abc',
      });

      expect(outcome).toEqual({
        ok: false,
        reason: 'insert_failed',
        descriptor: { kind: 'insert_failed' },
        rawDetail: 'DB write rejected',
      });
    });
  });
});
