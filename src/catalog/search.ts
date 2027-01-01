import type { ReferencePageIdentity } from '../domain/types';
import { formatRelativeTimeText } from '../i18n/dictionary';
import type { SupportedLocale } from '../i18n/locale';
import type { CatalogEntry } from './types';

export interface CatalogSearchResultItem {
  readonly entry: CatalogEntry;
  readonly localPage: ReferencePageIdentity | null;
}

export interface HighlightSpan {
  readonly text: string;
  readonly matched: boolean;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function extractSourceDomain(url: string | null): string | null {
  if (url === null) {
    return null;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

export function formatRelativeTime(
  isoOrMs: string | number,
  nowMs: number,
  locale: SupportedLocale,
): string {
  return formatRelativeTimeText(locale, isoOrMs, nowMs);
}

function tokenizeQuery(rawQuery: string): readonly string[] {
  const trimmed = rawQuery.trim().toLowerCase();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split(/\s+/).filter((token) => token.length > 0);
}

function mayTransformHostname(urlLower: string): boolean {
  for (let i = 0; i < urlLower.length; i += 1) {
    const code = urlLower.charCodeAt(i);
    if (code > 127 || code === 37) {
      return true;
    }
  }
  return false;
}

function matchesIdentifierExact(
  entry: CatalogEntry,
  token: string,
  strippedToken: string,
): boolean {
  if (entry.doi && entry.doi.length > 0 && entry.doi.toLowerCase() === token) {
    return true;
  }
  if (entry.isbn && entry.isbn.length > 0) {
    const isbnLower = entry.isbn.toLowerCase();
    if (isbnLower === token) {
      return true;
    }
    const isbnStripped = isbnLower.includes('-') ? isbnLower.replace(/-/g, '') : isbnLower;
    if (
      isbnStripped.length > 0 &&
      (isbnStripped === token || (strippedToken.length > 0 && isbnStripped === strippedToken))
    ) {
      return true;
    }
  }
  if (
    entry.citationKey &&
    entry.citationKey.length > 0 &&
    entry.citationKey.toLowerCase() === token
  ) {
    return true;
  }
  return false;
}

function scoreEntryToken(
  entry: CatalogEntry,
  titleLower: string,
  localTitleLower: string | null,
  token: string,
  strippedToken: string,
): number | null {
  if (titleLower === token || localTitleLower === token) {
    return 0;
  }
  if (
    titleLower.startsWith(token) ||
    (localTitleLower !== null && localTitleLower.startsWith(token))
  ) {
    return 1;
  }
  if (
    titleLower.includes(token) ||
    (localTitleLower !== null && localTitleLower.includes(token)) ||
    matchesIdentifierExact(entry, token, strippedToken)
  ) {
    return 2;
  }

  for (const author of entry.authors) {
    if (author.length > 0 && author.toLowerCase().includes(token)) {
      return 3;
    }
  }
  if (
    entry.publication !== null &&
    entry.publication.length > 0 &&
    entry.publication.toLowerCase().includes(token)
  ) {
    return 3;
  }
  for (const tag of entry.tags) {
    if (tag.length > 0 && tag.toLowerCase().includes(token)) {
      return 3;
    }
  }
  if (entry.collections) {
    for (const collection of entry.collections) {
      if (collection.length > 0 && collection.toLowerCase().includes(token)) {
        return 3;
      }
    }
  }
  if (entry.doi && entry.doi.length > 0 && entry.doi.toLowerCase().includes(token)) {
    return 3;
  }
  if (entry.isbn && entry.isbn.length > 0) {
    const isbnLower = entry.isbn.toLowerCase();
    if (isbnLower.includes(token)) {
      return 3;
    }
    const isbnStripped = isbnLower.includes('-') ? isbnLower.replace(/-/g, '') : isbnLower;
    if (
      isbnStripped.length > 0 &&
      (isbnStripped.includes(token) ||
        (strippedToken.length > 0 && isbnStripped.includes(strippedToken)))
    ) {
      return 3;
    }
  }
  if (
    entry.citationKey &&
    entry.citationKey.length > 0 &&
    entry.citationKey.toLowerCase().includes(token)
  ) {
    return 3;
  }

  let sourceUrlMatches = false;
  if (entry.sourceUrl !== null && entry.sourceUrl.length > 0) {
    const sourceUrlLower = entry.sourceUrl.toLowerCase();
    sourceUrlMatches = sourceUrlLower.includes(token);
    if (sourceUrlMatches || mayTransformHostname(sourceUrlLower)) {
      const domain = extractSourceDomain(entry.sourceUrl);
      if (domain !== null && domain.includes(token)) {
        return 3;
      }
    }
  }

  if (sourceUrlMatches) {
    return 4;
  }
  if (
    entry.readerUrl !== null &&
    entry.readerUrl.length > 0 &&
    entry.readerUrl.toLowerCase().includes(token)
  ) {
    return 4;
  }
  if (
    entry.sourceItemUrl &&
    entry.sourceItemUrl.length > 0 &&
    entry.sourceItemUrl.toLowerCase().includes(token)
  ) {
    return 4;
  }
  return null;
}

interface ScoredResult {
  readonly item: CatalogSearchResultItem;
  readonly primaryTier: number;
  readonly tokenTierSum: number;
}

export function filterAndRankCatalog(
  entries: readonly CatalogEntry[],
  localPagesByDocId: ReadonlyMap<string, ReferencePageIdentity>,
  rawQuery: string,
  limit?: number,
): readonly CatalogSearchResultItem[] {
  const tokens = tokenizeQuery(rawQuery);
  const maxItems = limit !== undefined && limit >= 0 ? limit : undefined;

  if (tokens.length === 0) {
    const items: CatalogSearchResultItem[] = entries.map((entry) => ({
      entry,
      localPage: localPagesByDocId.get(entry.remoteDocId) ?? null,
    }));
    items.sort((a, b) => {
      const timeDiff = b.entry.sortTimestampMs - a.entry.sortTimestampMs;
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return compareLex(a.entry.remoteDocId, b.entry.remoteDocId);
    });
    return maxItems !== undefined ? items.slice(0, maxItems) : items;
  }

  const normalizedQuery = tokens.join(' ');
  const strippedTokens = tokens.map((token) =>
    token.includes('-') ? token.replace(/-/g, '') : '',
  );
  const hasLocalPages = localPagesByDocId.size > 0;
  const scored: ScoredResult[] = [];

  for (const entry of entries) {
    const localPage = hasLocalPages ? (localPagesByDocId.get(entry.remoteDocId) ?? null) : null;
    const titleLower = entry.title.toLowerCase();
    const localTitleLower = localPage !== null ? localPage.title.toLowerCase() : null;

    let maxTokenTier = 0;
    let tokenTierSum = 0;
    let matchedAll = true;

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === undefined) {
        continue;
      }
      const strippedToken = strippedTokens[i] ?? '';
      const tier = scoreEntryToken(entry, titleLower, localTitleLower, token, strippedToken);
      if (tier === null) {
        matchedAll = false;
        break;
      }
      if (tier > maxTokenTier) {
        maxTokenTier = tier;
      }
      tokenTierSum += tier;
    }

    if (!matchedAll) {
      continue;
    }

    let primaryTier = maxTokenTier;
    if (titleLower === normalizedQuery || localTitleLower === normalizedQuery) {
      primaryTier = 0;
    } else if (
      titleLower.startsWith(normalizedQuery) ||
      (localTitleLower !== null && localTitleLower.startsWith(normalizedQuery))
    ) {
      primaryTier = 1;
    }

    scored.push({
      item: { entry, localPage },
      primaryTier,
      tokenTierSum,
    });
  }

  scored.sort((a, b) => {
    if (a.primaryTier !== b.primaryTier) {
      return a.primaryTier - b.primaryTier;
    }
    if (a.tokenTierSum !== b.tokenTierSum) {
      return a.tokenTierSum - b.tokenTierSum;
    }
    const timeDiff = b.item.entry.sortTimestampMs - a.item.entry.sortTimestampMs;
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return compareLex(a.item.entry.remoteDocId, b.item.entry.remoteDocId);
  });

  const ranked = scored.map((entry) => entry.item);
  return maxItems !== undefined ? ranked.slice(0, maxItems) : ranked;
}

export function computeHighlightSpans(text: string, rawQuery: string): readonly HighlightSpan[] {
  if (text.length === 0) {
    return [];
  }
  const tokens = Array.from(new Set(tokenizeQuery(rawQuery)));
  if (tokens.length === 0) {
    return [{ text, matched: false }];
  }

  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];

  for (const token of tokens) {
    let searchFrom = 0;
    while (searchFrom < lower.length) {
      const idx = lower.indexOf(token, searchFrom);
      if (idx === -1) {
        break;
      }
      const end = Math.min(text.length, idx + token.length);
      if (end > idx) {
        ranges.push([idx, end]);
      }
      searchFrom = idx + 1;
    }
  }

  if (ranges.length === 0) {
    return [{ text, matched: false }];
  }

  ranges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : b[1] - a[1]));

  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1]) {
      merged.push([range[0], range[1]]);
    } else if (range[1] > last[1]) {
      last[1] = range[1];
    }
  }

  const spans: HighlightSpan[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      spans.push({ text: text.slice(cursor, start), matched: false });
    }
    spans.push({ text: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length) {
    spans.push({ text: text.slice(cursor), matched: false });
  }
  return spans;
}
