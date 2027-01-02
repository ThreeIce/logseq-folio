import {
  DEFAULT_TITLE_SANITIZATION,
  type TitleSanitizationConfig,
} from '../config/graph-config';
import {
  DEFAULT_PROP_SLOT_OPTIONS,
  createAllEnabledPropsMap,
  getApplicablePropSpecs,
} from '../domain/schema-specs';
import type { ExtractedPropValue, PropSpec } from '../domain/schema-specs';
import type {
  PropEnablementMap,
  PropSlotOptions,
  PublicTagSlot,
  RemoteDocumentMeta,
  RemoteDocumentNote,
  RemoteHighlight,
  SourceId,
  TaxonomyTerm,
} from '../domain/types';

export const FINGERPRINT_VERSION = 'v2';

const ALL_ENABLED_PROPS = createAllEnabledPropsMap();

export interface ParsedFingerprint {
  readonly version: string;
  readonly hash16: string;
  readonly nonEmptyMask: number;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_W = new Uint32Array(64);
const TEXT_ENCODER = new TextEncoder();

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Words(input: string): [number, number, number, number, number, number, number, number] {
  const bytes = TEXT_ENCODER.encode(input);
  const len = bytes.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes, 0);
  buf[len] = 0x80;

  const view = new DataView(buf.buffer);
  const bitLen = len * 8;
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      SHA256_W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = SHA256_W[i - 15]!;
      const w2 = SHA256_W[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      SHA256_W[i] = (SHA256_W[i - 16]! + s0 + SHA256_W[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + SHA256_W[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7];
}

export function sha256Hex(input: string): string {
  const words = sha256Words(input);
  let hex = '';
  for (let i = 0; i < words.length; i += 1) {
    hex += words[i]!.toString(16).padStart(8, '0');
  }
  return hex;
}

function sha256Hex16(input: string): string {
  const [h0, h1] = sha256Words(input);
  return h0.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0');
}

function normalizeOptionalString(value: string | null): string | null {
  return value !== null && value.length > 0 ? value : null;
}

function normalizeDateTimeForHash(value: string | null): number | string | null {
  const normalized = normalizeOptionalString(value);
  if (normalized === null) {
    return null;
  }
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : normalized;
}

function normalizeSortedUniqueTags(tags: readonly string[]): readonly string[] {
  if (tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    if (tag.length === 0 || seen.has(tag)) {
      continue;
    }
    seen.add(tag);
    result.push(tag);
  }
  result.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return result;
}

export function isExtractedValueNonEmpty(value: ExtractedPropValue): boolean {
  if (value === null) {
    return false;
  }
  if (typeof value === 'string') {
    return value.length > 0;
  }
  if (value.length === 0) {
    return false;
  }
  if (typeof value[0] === 'string') {
    return (value as readonly string[]).some((item) => item.length > 0);
  }
  return (value as readonly TaxonomyTerm[]).some((term) => term.segments.length > 0);
}

function formatSingleFingerprint(hash16: string, nonEmptyMask: number): string {
  return `${FINGERPRINT_VERSION}:${hash16}:${nonEmptyMask.toString(16)}`;
}

const HASH16_PATTERN = /^[0-9a-f]{16}$/;
const MASK_HEX_PATTERN = /^[0-9a-f]+$/;

export function parseSingleFingerprint(raw: string | null | undefined): ParsedFingerprint | null {
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }
  const parts = raw.split(':');
  if (parts.length !== 3) {
    return null;
  }
  const version = parts[0]!;
  const hash16 = parts[1]!;
  const maskHex = parts[2]!;
  if (
    version !== FINGERPRINT_VERSION ||
    !HASH16_PATTERN.test(hash16) ||
    !MASK_HEX_PATTERN.test(maskHex)
  ) {
    return null;
  }
  const nonEmptyMask = Number.parseInt(maskHex, 16);
  if (!Number.isSafeInteger(nonEmptyMask) || nonEmptyMask < 0) {
    return null;
  }
  return { version, hash16, nonEmptyMask };
}

export function parsePageFingerprints(raw: string | null | undefined): Map<string, string> {
  const result = new Map<string, string>();
  if (typeof raw !== 'string' || raw.length === 0) {
    return result;
  }
  for (const segment of raw.split(';')) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0 || eqIndex === trimmed.length - 1) {
      continue;
    }
    const sourceId = trimmed.slice(0, eqIndex).trim();
    const fp = trimmed.slice(eqIndex + 1).trim();
    if (sourceId.length > 0 && fp.length > 0) {
      result.set(sourceId, fp);
    }
  }
  return result;
}

export function formatPageFingerprints(map: ReadonlyMap<string, string>): string {
  const entries = Array.from(map.entries()).filter(
    ([sourceId, fp]) => sourceId.length > 0 && fp.length > 0,
  );
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([sourceId, fp]) => `${sourceId}=${fp}`).join(';');
}

export function upsertPageFingerprintSegment(
  existingRaw: string | null | undefined,
  sourceId: string,
  singleFingerprint: string,
): string {
  const map = parsePageFingerprints(existingRaw);
  map.set(sourceId, singleFingerprint);
  return formatPageFingerprints(map);
}

function serializePropValue(spec: PropSpec, extracted: ExtractedPropValue): unknown {
  if (extracted === null) {
    return spec.type === 'node' || spec.cardinality === 'many' ? [] : null;
  }
  if (spec.isTaxonomy) {
    const terms = extracted as readonly TaxonomyTerm[];
    const serialized = terms
      .filter((term) => term.segments.length > 0)
      .map((term) => term.segments.join('\0'));
    return normalizeSortedUniqueTags(serialized);
  }
  if (spec.type === 'node') {
    return extracted as readonly string[];
  }
  if (spec.cardinality === 'many') {
    return (extracted as readonly string[]).filter((s) => s.length > 0);
  }
  const str = extracted as string;
  if (spec.type === 'datetime') {
    return normalizeDateTimeForHash(str);
  }
  return normalizeOptionalString(str);
}

function collectFingerprintProps(
  sourceId: SourceId,
  nodeKind: PublicTagSlot,
  enabledProps: PropEnablementMap,
  extract: (spec: PropSpec) => ExtractedPropValue,
): { readonly values: unknown[]; readonly mask: number } {
  const specs = getApplicablePropSpecs(sourceId, nodeKind, ALL_ENABLED_PROPS);
  const values: unknown[] = [];
  let mask = 0;
  for (const spec of specs) {
    if (!enabledProps[spec.slot]) {
      values.push(spec.type === 'node' || spec.cardinality === 'many' ? [] : null);
      continue;
    }
    const extracted = extract(spec);
    if (isExtractedValueNonEmpty(extracted)) {
      mask |= 1 << spec.bitIndex;
    }
    values.push(serializePropValue(spec, extracted));
  }
  return { values, mask };
}

export function computeDocFingerprint(
  doc: RemoteDocumentMeta,
  enabledProps: PropEnablementMap,
  propOptions: PropSlotOptions = DEFAULT_PROP_SLOT_OPTIONS,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  const { values, mask } = collectFingerprintProps(
    doc.sourceId,
    'reference',
    enabledProps,
    (spec) => spec.extractFromDoc?.(doc, propOptions) ?? null,
  );
  const payload = JSON.stringify([
    'doc',
    doc.sourceId,
    sanitization.preserveTaxonomyHierarchy,
    propOptions.author.includeAllCreatorRoles,
    propOptions.zoteroTags.excludeAutoTags,
    ...values,
  ]);
  return formatSingleFingerprint(sha256Hex16(payload), mask);
}

export function computeDocumentNoteFingerprint(
  note: RemoteDocumentNote,
  enabledProps: PropEnablementMap,
  propOptions: PropSlotOptions = DEFAULT_PROP_SLOT_OPTIONS,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  const { values, mask } = collectFingerprintProps(
    note.sourceId,
    'documentNote',
    enabledProps,
    (spec) => spec.extractFromDocNote?.(note, propOptions) ?? null,
  );
  const payload = JSON.stringify([
    'doc-note',
    note.sourceId,
    note.text,
    sanitization.preserveTaxonomyHierarchy,
    propOptions.author.includeAllCreatorRoles,
    propOptions.zoteroTags.excludeAutoTags,
    ...values,
  ]);
  return formatSingleFingerprint(sha256Hex16(payload), mask);
}

export function computeHighlightFingerprint(
  hl: RemoteHighlight,
  enabledProps: PropEnablementMap,
  propOptions: PropSlotOptions = DEFAULT_PROP_SLOT_OPTIONS,
  sanitization: TitleSanitizationConfig = DEFAULT_TITLE_SANITIZATION,
): string {
  const { values, mask } = collectFingerprintProps(
    hl.sourceId,
    'highlight',
    enabledProps,
    (spec) => spec.extractFromHighlight?.(hl, propOptions) ?? null,
  );
  const payload = JSON.stringify([
    'highlight',
    hl.sourceId,
    hl.text,
    sanitization.preserveTaxonomyHierarchy,
    propOptions.author.includeAllCreatorRoles,
    propOptions.zoteroTags.excludeAutoTags,
    ...values,
  ]);
  return formatSingleFingerprint(sha256Hex16(payload), mask);
}

export function computeTextBlockFingerprint(text: string): string {
  const payload = JSON.stringify(['text', text]);
  return formatSingleFingerprint(sha256Hex16(payload), 0);
}
