import { redactText } from '../dev/redact';
import { makeContainerMapKey, parseAnchorKey } from '../domain/anchors';
import type {
  AnchorEntityKind,
  AnchorKey,
  ContainerRole,
  DuplicateAnchorConflict,
  DuplicateAnchorKind,
  DuplicateBlockRole,
  DuplicateCopyRef,
  GraphSnapshot,
  SnapshotAnchoredPage,
  SnapshotContainerBlock,
  SnapshotManagedBlock,
  SourceId,
} from '../domain/types';

const KIND_SORT_RANK: Readonly<Record<DuplicateAnchorKind, number>> = {
  page: 0,
  container: 1,
  block: 2,
};

function dedupeByEntityId<T extends { readonly entityId: number }>(items: readonly T[]): T[] {
  const seen = new Set<number>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.entityId)) {
      continue;
    }
    seen.add(item.entityId);
    result.push(item);
  }
  return result;
}

function toOptionalNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toOptionalSnippet(value: string | undefined): string | undefined {
  const nonEmpty = toOptionalNonEmpty(value);
  return nonEmpty !== undefined ? nonEmpty.slice(0, 80) : undefined;
}

function mapAnchorKindToBlockRole(kind: AnchorEntityKind): DuplicateBlockRole | null {
  switch (kind) {
    case 'doc-note':
      return 'document_note';
    case 'highlight':
      return 'highlight';
    case 'highlight-note':
      return 'highlight_note';
    case 'doc':
      return null;
  }
}

export function buildPageDuplicateConflict(
  anchor: AnchorKey,
  pages: readonly SnapshotAnchoredPage[],
  options?: { readonly docTitle?: string; readonly touchedInRun?: boolean },
): DuplicateAnchorConflict | null {
  const parsed = parseAnchorKey(anchor);
  if (parsed === null || parsed.kind !== 'doc') {
    return null;
  }
  const uniquePages = dedupeByEntityId(pages);
  if (uniquePages.length < 2) {
    return null;
  }

  const copies: DuplicateCopyRef[] = uniquePages.map((page) => ({
    entityId: page.entityId,
    uuid: page.uuid,
    title: page.title,
    isPage: true,
    ...(page.createdAt !== undefined ? { createdAt: page.createdAt } : {}),
  }));

  const docTitle =
    toOptionalNonEmpty(options?.docTitle) ??
    toOptionalNonEmpty(uniquePages.find((page) => page.title.trim().length > 0)?.title);

  return {
    kind: 'page',
    sourceId: parsed.source,
    key: anchor,
    remoteDocId: parsed.remoteId,
    ...(docTitle !== undefined ? { docTitle } : {}),
    copies,
    ...(options?.touchedInRun !== undefined ? { touchedInRun: options.touchedInRun } : {}),
  };
}

export function buildBlockDuplicateConflict(
  anchor: AnchorKey,
  blocks: readonly SnapshotManagedBlock[],
  pageTitleByEntityId: ReadonlyMap<number, string>,
  options?: {
    readonly remoteDocId?: string;
    readonly docTitle?: string;
    readonly snippet?: string;
    readonly touchedInRun?: boolean;
  },
): DuplicateAnchorConflict | null {
  const parsed = parseAnchorKey(anchor);
  if (parsed === null) {
    return null;
  }
  const blockRole = mapAnchorKindToBlockRole(parsed.kind);
  if (blockRole === null) {
    return null;
  }
  const uniqueBlocks = dedupeByEntityId(blocks);
  if (uniqueBlocks.length < 2) {
    return null;
  }

  const copies: DuplicateCopyRef[] = uniqueBlocks.map((block) => {
    const pageTitle = toOptionalNonEmpty(pageTitleByEntityId.get(block.pageEntityId));
    return {
      entityId: block.entityId,
      uuid: block.uuid,
      title: block.title,
      isPage: false,
      ...(pageTitle !== undefined ? { pageTitle } : {}),
      ...(block.createdAt !== undefined ? { createdAt: block.createdAt } : {}),
    };
  });

  const remoteDocId = toOptionalNonEmpty(options?.remoteDocId);
  const docTitle =
    toOptionalNonEmpty(options?.docTitle) ??
    toOptionalNonEmpty(copies.find((copy) => copy.pageTitle !== undefined)?.pageTitle);
  const snippet =
    toOptionalSnippet(options?.snippet) ??
    toOptionalSnippet(uniqueBlocks.find((block) => block.title.trim().length > 0)?.title);

  return {
    kind: 'block',
    sourceId: parsed.source,
    key: anchor,
    blockRole,
    ...(remoteDocId !== undefined ? { remoteDocId } : {}),
    ...(docTitle !== undefined ? { docTitle } : {}),
    ...(snippet !== undefined ? { snippet } : {}),
    copies,
    ...(options?.touchedInRun !== undefined ? { touchedInRun: options.touchedInRun } : {}),
  };
}

export function buildContainerDuplicateConflict(
  sourceId: SourceId,
  role: ContainerRole,
  page: SnapshotAnchoredPage,
  containers: readonly SnapshotContainerBlock[],
  options?: { readonly docTitle?: string; readonly touchedInRun?: boolean },
): DuplicateAnchorConflict {
  const uniqueContainers = dedupeByEntityId(containers);
  const pageTitle = toOptionalNonEmpty(page.title);

  let remoteDocId: string | undefined;
  for (const anchor of page.sourceAnchors) {
    const parsed = parseAnchorKey(anchor);
    if (parsed !== null && parsed.source === sourceId && parsed.kind === 'doc') {
      remoteDocId = parsed.remoteId;
      break;
    }
  }

  const copies: DuplicateCopyRef[] = uniqueContainers.map((container) => ({
    entityId: container.entityId,
    uuid: container.uuid,
    title: container.title,
    isPage: false,
    ...(pageTitle !== undefined ? { pageTitle } : {}),
    ...(container.createdAt !== undefined ? { createdAt: container.createdAt } : {}),
  }));

  const docTitle = toOptionalNonEmpty(options?.docTitle) ?? pageTitle;

  return {
    kind: 'container',
    sourceId,
    key: `${sourceId}:container:${makeContainerMapKey(page.entityId, role)}`,
    ...(remoteDocId !== undefined ? { remoteDocId } : {}),
    ...(docTitle !== undefined ? { docTitle } : {}),
    containerRole: role,
    copies,
    ...(options?.touchedInRun !== undefined ? { touchedInRun: options.touchedInRun } : {}),
  };
}

function compareConflicts(a: DuplicateAnchorConflict, b: DuplicateAnchorConflict): number {
  const rankDiff = KIND_SORT_RANK[a.kind] - KIND_SORT_RANK[b.kind];
  if (rankDiff !== 0) {
    return rankDiff;
  }
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}

export function collectSnapshotDuplicateConflicts(
  snapshot: GraphSnapshot,
  sourceId: SourceId,
  touchedByKey?: ReadonlyMap<string, DuplicateAnchorConflict>,
): readonly DuplicateAnchorConflict[] {
  const pageTitleByEntityId = new Map<number, string>();
  for (const page of snapshot.allPages) {
    pageTitleByEntityId.set(page.entityId, page.title);
  }

  const anchoredPageByEntityId = new Map<number, SnapshotAnchoredPage>();
  for (const page of snapshot.pagesBySourceAnchor.values()) {
    anchoredPageByEntityId.set(page.entityId, page);
    if (!pageTitleByEntityId.has(page.entityId)) {
      pageTitleByEntityId.set(page.entityId, page.title);
    }
  }
  if (snapshot.duplicatePagesByAnchor) {
    for (const pages of snapshot.duplicatePagesByAnchor.values()) {
      for (const page of pages) {
        if (!anchoredPageByEntityId.has(page.entityId)) {
          anchoredPageByEntityId.set(page.entityId, page);
        }
        if (!pageTitleByEntityId.has(page.entityId)) {
          pageTitleByEntityId.set(page.entityId, page.title);
        }
      }
    }
  }

  const byKey = new Map<string, DuplicateAnchorConflict>();

  if (snapshot.duplicatePagesByAnchor) {
    for (const [anchor, pages] of snapshot.duplicatePagesByAnchor.entries()) {
      const parsed = parseAnchorKey(anchor);
      if (parsed === null || parsed.source !== sourceId || parsed.kind !== 'doc') {
        continue;
      }
      const conflict = buildPageDuplicateConflict(anchor, pages);
      if (conflict !== null) {
        byKey.set(conflict.key, conflict);
      }
    }
  }

  if (snapshot.duplicateBlocksByAnchor) {
    for (const [anchor, blocks] of snapshot.duplicateBlocksByAnchor.entries()) {
      const parsed = parseAnchorKey(anchor);
      if (parsed === null || parsed.source !== sourceId) {
        continue;
      }
      const conflict = buildBlockDuplicateConflict(anchor, blocks, pageTitleByEntityId);
      if (conflict !== null) {
        byKey.set(conflict.key, conflict);
      }
    }
  }

  if (snapshot.duplicateContainersByPageAndRole) {
    for (const containers of snapshot.duplicateContainersByPageAndRole.values()) {
      if (containers.length < 2) {
        continue;
      }
      const first = containers[0];
      if (!first) {
        continue;
      }
      const owningPage = anchoredPageByEntityId.get(first.pageEntityId);
      if (!owningPage) {
        continue;
      }
      const belongsToSource = owningPage.sourceAnchors.some((anchor) => {
        const parsed = parseAnchorKey(anchor);
        return parsed !== null && parsed.source === sourceId;
      });
      if (!belongsToSource) {
        continue;
      }
      const conflict = buildContainerDuplicateConflict(sourceId, first.role, owningPage, containers);
      byKey.set(conflict.key, conflict);
    }
  }

  if (touchedByKey) {
    for (const [key, touched] of touchedByKey.entries()) {
      if (touched.sourceId !== sourceId) {
        continue;
      }
      const targetKey = touched.key.length > 0 ? touched.key : key;
      const existing = byKey.get(targetKey);
      if (!existing) {
        byKey.set(targetKey, touched);
      } else if (touched.touchedInRun || !existing.touchedInRun) {
        byKey.set(targetKey, {
          ...existing,
          ...touched,
          ...(touched.docTitle !== undefined
            ? { docTitle: touched.docTitle }
            : existing.docTitle !== undefined
              ? { docTitle: existing.docTitle }
              : {}),
          ...(touched.snippet !== undefined
            ? { snippet: touched.snippet }
            : existing.snippet !== undefined
              ? { snippet: existing.snippet }
              : {}),
          ...(touched.remoteDocId !== undefined
            ? { remoteDocId: touched.remoteDocId }
            : existing.remoteDocId !== undefined
              ? { remoteDocId: existing.remoteDocId }
              : {}),
        });
      }
    }
  }

  return Array.from(byKey.values()).sort(compareConflicts);
}

export function redactDuplicateConflict(
  conflict: DuplicateAnchorConflict,
  secrets: readonly string[] = [],
): DuplicateAnchorConflict {
  return {
    ...conflict,
    key: redactText(conflict.key, secrets),
    ...(conflict.remoteDocId !== undefined
      ? { remoteDocId: redactText(conflict.remoteDocId, secrets) }
      : {}),
    ...(conflict.docTitle !== undefined
      ? { docTitle: redactText(conflict.docTitle, secrets) }
      : {}),
    ...(conflict.snippet !== undefined
      ? { snippet: redactText(conflict.snippet, secrets) }
      : {}),
    copies: conflict.copies.map((copy) => ({
      ...copy,
      title: redactText(copy.title, secrets),
      ...(copy.pageTitle !== undefined
        ? { pageTitle: redactText(copy.pageTitle, secrets) }
        : {}),
    })),
  };
}
