import { SOURCE_IDS, type AnchorEntityKind, type AnchorKey, type ContainerRole, type SourceId } from './types';

export const CONTAINER_ROLES = {
  documentNotes: 'document-notes',
  highlights: 'highlights',
} as const satisfies Record<string, ContainerRole>;

export const FOLIO_UUID_NAMESPACE = '9e4c7f2a-6d18-4b5e-a3c1-7f20e8b4d5a9';

const VALID_SOURCES: ReadonlySet<string> = new Set<SourceId>(SOURCE_IDS);

const VALID_ANCHOR_KINDS: ReadonlySet<string> = new Set<AnchorEntityKind>([
  'doc',
  'doc-note',
  'highlight',
  'highlight-note',
]);

export interface ParsedAnchorKey {
  readonly source: SourceId;
  readonly kind: AnchorEntityKind;
  readonly remoteId: string;
}

export function makeAnchorKey(
  source: SourceId,
  kind: AnchorEntityKind,
  remoteId: string,
): AnchorKey {
  if (remoteId.length === 0) {
    throw new Error(`Anchor remoteId must be non-empty for ${source}:${kind}`);
  }
  return `${source}:${kind}:${remoteId}`;
}

export function parseAnchorKey(raw: string): ParsedAnchorKey | null {
  const firstColon = raw.indexOf(':');
  if (firstColon <= 0) {
    return null;
  }
  const secondColon = raw.indexOf(':', firstColon + 1);
  if (secondColon <= firstColon + 1) {
    return null;
  }
  const source = raw.slice(0, firstColon);
  const kind = raw.slice(firstColon + 1, secondColon);
  const remoteId = raw.slice(secondColon + 1);
  if (!VALID_SOURCES.has(source) || !VALID_ANCHOR_KINDS.has(kind) || remoteId.length === 0) {
    return null;
  }
  return {
    source: source as SourceId,
    kind: kind as AnchorEntityKind,
    remoteId,
  };
}

export function isAnchorKeyForSource(anchor: string, source: SourceId): anchor is AnchorKey {
  const parsed = parseAnchorKey(anchor);
  return parsed !== null && parsed.source === source;
}

export function makeContainerUuidSeed(docAnchor: AnchorKey, role: ContainerRole): string {
  return `container:${docAnchor}:${role}`;
}

export function makeContainerMapKey(pageEntityId: number, role: ContainerRole): string {
  return `${pageEntityId}:${role}`;
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID namespace: ${uuid}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function generateDeterministicUuidV5(
  seed: string,
  namespaceUuid: string = FOLIO_UUID_NAMESPACE,
): Promise<string> {
  const nsBytes = uuidToBytes(namespaceUuid);
  const seedBytes = new TextEncoder().encode(seed);
  const payload = new Uint8Array(nsBytes.length + seedBytes.length);
  payload.set(nsBytes, 0);
  payload.set(seedBytes, nsBytes.length);
  const digest = await globalThis.crypto.subtle.digest('SHA-1', payload);
  const hashBytes = new Uint8Array(digest).slice(0, 16);
  hashBytes[6] = ((hashBytes[6] ?? 0) & 0x0f) | 0x50;
  hashBytes[8] = ((hashBytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(hashBytes);
}
