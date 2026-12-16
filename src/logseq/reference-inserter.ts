import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { ReferencePageIdentity } from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';
import { LogseqSdk } from './logseq-sdk';

export interface CapturedEditorContext {
  readonly blockUuid: string;
  readonly cursorPos: number | null;
  readonly blockContentBefore: string | null;
}

export type ReferenceInsertOutcome =
  | {
      readonly ok: true;
      readonly insertedText: string;
      readonly method: 'cursor' | 'edit_block' | 'block_splice';
    }
  | {
      readonly ok: false;
      readonly reason: 'block_missing' | 'insert_failed';
      readonly descriptor: ErrorDescriptor;
      readonly rawDetail?: string;
    };

export interface InsertReferenceOptions {
  readonly settle?: () => Promise<void>;
}

class InsertTierFallback extends Schema.TaggedError<InsertTierFallback>()('InsertTierFallback', {
  tier: Schema.Literals(['cursor', 'edit_block']),
}) {}

export function formatPageReference(target: ReferencePageIdentity): string {
  const uuid = target.uuid.trim();
  if (uuid.length > 0) {
    return `[[${uuid}]]`;
  }
  return `[[${target.title.trim()}]]`;
}

function readBlockText(block: {
  readonly content?: unknown;
  readonly title?: unknown;
}): string | null {
  if (typeof block.content === 'string') {
    return block.content;
  }
  if (typeof block.title === 'string') {
    return block.title;
  }
  return null;
}

function spliceReferenceIntoContent(
  content: string,
  refText: string,
  cursorPos: number | null,
): string {
  if (cursorPos !== null && Number.isFinite(cursorPos)) {
    const offset = Math.max(0, Math.min(content.length, Math.floor(cursorPos)));
    return `${content.slice(0, offset)}${refText}${content.slice(offset)}`;
  }
  if (content.length === 0) {
    return refText;
  }
  if (/\s$/.test(content)) {
    return `${content}${refText}`;
  }
  return `${content} ${refText}`;
}

export function captureEditorContext(
  slashEventUuid?: string,
): Effect.Effect<CapturedEditorContext | null, never, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const editor = sdk.Editor;
    let blockUuid = typeof slashEventUuid === 'string' ? slashEventUuid.trim() : '';

    if (blockUuid.length === 0 && typeof editor?.getCurrentBlock === 'function') {
      const currentBlock = yield* Effect.tryPromise(() => editor.getCurrentBlock()).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (typeof currentBlock?.uuid === 'string') {
        blockUuid = currentBlock.uuid.trim();
      }
    }

    if (blockUuid.length === 0) {
      return null;
    }

    let cursorPos: number | null = null;
    if (typeof editor?.getEditingCursorPosition === 'function') {
      const posInfo = yield* Effect.tryPromise(() => editor.getEditingCursorPosition()).pipe(
        Effect.orElseSucceed(() => null),
      );
      const pos = posInfo?.pos;
      if (typeof pos === 'number' && Number.isFinite(pos) && pos >= 0) {
        cursorPos = pos;
      }
    }

    let blockContentBefore: string | null = null;
    if (typeof editor?.getEditingBlockContent === 'function') {
      const editingContent = yield* Effect.tryPromise(() => editor.getEditingBlockContent()).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (typeof editingContent === 'string') {
        blockContentBefore = editingContent;
      }
    }

    if (blockContentBefore === null && typeof editor?.getBlock === 'function') {
      const block = yield* Effect.tryPromise(() => editor.getBlock(blockUuid)).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (block) {
        blockContentBefore = readBlockText(block);
      }
    }

    return {
      blockUuid,
      cursorPos,
      blockContentBefore,
    };
  });
}

export function insertReferenceAtCapturedEditor(
  target: ReferencePageIdentity,
  context: CapturedEditorContext | null,
  options?: InsertReferenceOptions,
): Effect.Effect<ReferenceInsertOutcome, never, LogseqSdk> {
  return Effect.gen(function* () {
    const sdk = yield* LogseqSdk;
    const refText = formatPageReference(target);
    const editor = sdk.Editor;

    if (typeof sdk.hideMainUI === 'function') {
      yield* Effect.try(() => {
        sdk.hideMainUI({ restoreEditingCursor: true });
      }).pipe(Effect.ignore);
    }

    yield* options?.settle
      ? Effect.promise(options.settle)
      : Effect.sleep(0);

    const tryCursorInsert: Effect.Effect<ReferenceInsertOutcome, InsertTierFallback> = Effect.gen(
      function* () {
        if (typeof editor?.insertAtEditingCursor !== 'function') {
          return yield* Effect.fail(new InsertTierFallback({ tier: 'cursor' }));
        }

        if (context !== null && typeof editor.getCurrentBlock === 'function') {
          const currentBlock = yield* Effect.tryPromise(() => editor.getCurrentBlock()).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (
            currentBlock !== null &&
            currentBlock !== undefined &&
            typeof currentBlock.uuid === 'string' &&
            currentBlock.uuid !== context.blockUuid
          ) {
            return yield* Effect.fail(new InsertTierFallback({ tier: 'cursor' }));
          }
        }

        yield* Effect.tryPromise({
          try: () => editor.insertAtEditingCursor(refText),
          catch: () => new InsertTierFallback({ tier: 'cursor' }),
        });

        return {
          ok: true,
          insertedText: refText,
          method: 'cursor',
        };
      },
    );

    const tryEditBlockInsert: Effect.Effect<ReferenceInsertOutcome, InsertTierFallback> =
      Effect.gen(function* () {
        if (context === null) {
          return {
            ok: false,
            reason: 'block_missing',
            descriptor: { kind: 'insert_context_missing' },
          };
        }

        if (
          typeof editor?.editBlock !== 'function' ||
          typeof editor?.insertAtEditingCursor !== 'function'
        ) {
          return yield* Effect.fail(new InsertTierFallback({ tier: 'edit_block' }));
        }

        if (typeof editor.getBlock === 'function') {
          const existing = yield* Effect.tryPromise({
            try: () => editor.getBlock(context.blockUuid),
            catch: () => new InsertTierFallback({ tier: 'edit_block' }),
          });
          if (existing === null || existing === undefined) {
            return {
              ok: false,
              reason: 'block_missing',
              descriptor: { kind: 'insert_block_missing' },
            };
          }
        }

        yield* Effect.tryPromise({
          try: async () => {
            await editor.editBlock(
              context.blockUuid,
              context.cursorPos !== null ? { pos: context.cursorPos } : undefined,
            );
            await editor.insertAtEditingCursor(refText);
          },
          catch: () => new InsertTierFallback({ tier: 'edit_block' }),
        });

        return {
          ok: true,
          insertedText: refText,
          method: 'edit_block',
        };
      });

    const tryBlockSpliceInsert: Effect.Effect<ReferenceInsertOutcome> = Effect.gen(function* () {
      if (context === null) {
        return {
          ok: false,
          reason: 'block_missing',
          descriptor: { kind: 'insert_context_missing' },
        };
      }

      if (typeof editor?.getBlock !== 'function' || typeof editor?.updateBlock !== 'function') {
        return {
          ok: false,
          reason: 'insert_failed',
          descriptor: { kind: 'insert_unsupported_fallback' },
        };
      }

      return yield* Effect.tryPromise({
        try: async (): Promise<ReferenceInsertOutcome> => {
          const block = await editor.getBlock(context.blockUuid);
          if (block === null || block === undefined) {
            return {
              ok: false,
              reason: 'block_missing',
              descriptor: { kind: 'insert_block_missing' },
            };
          }

          const currentContent = readBlockText(block) ?? '';
          const nextContent = spliceReferenceIntoContent(currentContent, refText, context.cursorPos);
          await editor.updateBlock(context.blockUuid, nextContent);
          return {
            ok: true,
            insertedText: refText,
            method: 'block_splice',
          };
        },
        catch: (error): ReferenceInsertOutcome => {
          const rawDetail =
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : undefined;
          return {
            ok: false,
            reason: 'insert_failed',
            descriptor: { kind: 'insert_failed' },
            ...(rawDetail !== undefined ? { rawDetail } : {}),
          };
        },
      }).pipe(Effect.catch((outcome) => Effect.succeed(outcome)));
    });

    return yield* tryCursorInsert.pipe(
      Effect.catch(() => tryEditBlockInsert),
      Effect.catch(() => tryBlockSpliceInsert),
    );
  });
}
