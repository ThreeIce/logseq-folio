import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import type { ReferencePageIdentity } from '../domain/types';
import type { ErrorDescriptor } from '../i18n/descriptors';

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

export function formatPageReference(target: ReferencePageIdentity): string {
  const uuid = target.uuid.trim();
  if (uuid.length > 0) {
    return `[[${uuid}]]`;
  }
  return `[[${target.title.trim()}]]`;
}

function readBlockText(block: { readonly content?: unknown; readonly title?: unknown }): string | null {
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

export async function captureEditorContext(
  sdk: ILSPluginUser,
  slashEventUuid?: string,
): Promise<CapturedEditorContext | null> {
  const editor = sdk.Editor;
  let blockUuid = typeof slashEventUuid === 'string' ? slashEventUuid.trim() : '';

  if (blockUuid.length === 0 && typeof editor?.getCurrentBlock === 'function') {
    try {
      const currentBlock = await editor.getCurrentBlock();
      if (typeof currentBlock?.uuid === 'string') {
        blockUuid = currentBlock.uuid.trim();
      }
    } catch {
      blockUuid = '';
    }
  }

  if (blockUuid.length === 0) {
    return null;
  }

  let cursorPos: number | null = null;
  if (typeof editor?.getEditingCursorPosition === 'function') {
    try {
      const posInfo = await editor.getEditingCursorPosition();
      const pos = posInfo?.pos;
      if (typeof pos === 'number' && Number.isFinite(pos) && pos >= 0) {
        cursorPos = pos;
      }
    } catch {
      cursorPos = null;
    }
  }

  let blockContentBefore: string | null = null;
  if (typeof editor?.getEditingBlockContent === 'function') {
    try {
      const editingContent = await editor.getEditingBlockContent();
      if (typeof editingContent === 'string') {
        blockContentBefore = editingContent;
      }
    } catch {
      blockContentBefore = null;
    }
  }

  if (blockContentBefore === null && typeof editor?.getBlock === 'function') {
    try {
      const block = await editor.getBlock(blockUuid);
      if (block) {
        blockContentBefore = readBlockText(block);
      }
    } catch {
      blockContentBefore = null;
    }
  }

  return {
    blockUuid,
    cursorPos,
    blockContentBefore,
  };
}

function tryHideMainUI(sdk: ILSPluginUser): boolean {
  if (typeof sdk.hideMainUI !== 'function') {
    return false;
  }
  try {
    sdk.hideMainUI({ restoreEditingCursor: true });
    return true;
  } catch {
    return false;
  }
}

export async function insertReferenceAtCapturedEditor(
  sdk: ILSPluginUser,
  target: ReferencePageIdentity,
  context: CapturedEditorContext | null,
  options?: InsertReferenceOptions,
): Promise<ReferenceInsertOutcome> {
  const refText = formatPageReference(target);
  const editor = sdk.Editor;

  tryHideMainUI(sdk);

  await (options?.settle
    ? options.settle()
    : new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      }));

  if (typeof editor?.insertAtEditingCursor === 'function') {
    let canInsertAtCursor = true;
    if (context !== null && typeof editor.getCurrentBlock === 'function') {
      try {
        const currentBlock = await editor.getCurrentBlock();
        if (
          currentBlock !== null &&
          currentBlock !== undefined &&
          typeof currentBlock.uuid === 'string' &&
          currentBlock.uuid !== context.blockUuid
        ) {
          canInsertAtCursor = false;
        }
      } catch {
        canInsertAtCursor = true;
      }
    }

    if (canInsertAtCursor) {
      let cursorInserted = false;
      try {
        await editor.insertAtEditingCursor(refText);
        cursorInserted = true;
      } catch {
        cursorInserted = false;
      }
      if (cursorInserted) {
        return {
          ok: true,
          insertedText: refText,
          method: 'cursor',
        };
      }
    }
  }

  if (context === null) {
    return {
      ok: false,
      reason: 'block_missing',
      descriptor: { kind: 'insert_context_missing' },
    };
  }

  if (
    typeof editor?.editBlock === 'function' &&
    typeof editor?.insertAtEditingCursor === 'function'
  ) {
    let blockExists = true;
    if (typeof editor.getBlock === 'function') {
      try {
        const existing = await editor.getBlock(context.blockUuid);
        if (existing === null || existing === undefined) {
          return {
            ok: false,
            reason: 'block_missing',
            descriptor: { kind: 'insert_block_missing' },
          };
        }
      } catch {
        blockExists = false;
      }
    }

    if (blockExists) {
      let editBlockInserted = false;
      try {
        await editor.editBlock(
          context.blockUuid,
          context.cursorPos !== null ? { pos: context.cursorPos } : undefined,
        );
        await editor.insertAtEditingCursor(refText);
        editBlockInserted = true;
      } catch {
        editBlockInserted = false;
      }
      if (editBlockInserted) {
        return {
          ok: true,
          insertedText: refText,
          method: 'edit_block',
        };
      }
    }
  }

  if (typeof editor?.getBlock !== 'function' || typeof editor?.updateBlock !== 'function') {
    return {
      ok: false,
      reason: 'insert_failed',
      descriptor: { kind: 'insert_unsupported_fallback' },
    };
  }

  try {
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
  } catch (error) {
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
  }
}
