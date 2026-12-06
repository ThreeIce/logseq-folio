interface FenceState {
  readonly char: '`' | '~';
  readonly length: number;
}

const LINE_SPLIT_RE = /(\r?\n)/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_TRAIL_RE = /^[ \t]*$/;
const ATX_HEADING_RE = /^([ \t]*#{1,6}[ \t]+)(.*)$/;
const PROPERTY_LINE_RE = /^([ \t]*[^\s:[\]]+)::(?=[ \t]|$)/;
const BARE_URL_RE = /(?:https?:\/\/|mailto:)[^\s<>)\]]+/iy;
const NON_WHITESPACE_RE = /\S/;

function matchFenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) {
    return null;
  }
  const marker = match[1]!;
  const rest = match[2]!;
  const char = marker[0] as '`' | '~';
  if (char === '`' && rest.includes('`')) {
    return null;
  }
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) {
    return false;
  }
  const marker = match[1]!;
  const rest = match[2]!;
  return (
    marker[0] === fence.char &&
    marker.length >= fence.length &&
    FENCE_CLOSE_TRAIL_RE.test(rest)
  );
}

function findClosingBacktickRun(line: string, startAfterOpen: number, tickLen: number): number {
  let j = startAfterOpen;
  while (j < line.length) {
    if (line[j] !== '`') {
      j += 1;
      continue;
    }
    let end = j + 1;
    while (end < line.length && line[end] === '`') {
      end += 1;
    }
    if (end - j === tickLen) {
      return end;
    }
    j = end;
  }
  return -1;
}

function findLinkDestinationEnd(line: string, openParenIndex: number): number {
  let depth = 1;
  let j = openParenIndex + 1;
  while (j < line.length && depth > 0) {
    const ch = line[j];
    if (ch === '\\' && j + 1 < line.length) {
      j += 2;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
    }
    j += 1;
  }
  return depth === 0 ? j : -1;
}

function hasLeadingInlineCodeCovering(line: string, targetEnd: number): boolean {
  let start = 0;
  while (start < line.length && (line[start] === ' ' || line[start] === '\t')) {
    start += 1;
  }
  if (line[start] !== '`') {
    return false;
  }
  let tickEnd = start + 1;
  while (tickEnd < line.length && line[tickEnd] === '`') {
    tickEnd += 1;
  }
  const closeEnd = findClosingBacktickRun(line, tickEnd, tickEnd - start);
  return closeEnd !== -1 && closeEnd >= targetEnd;
}

function escapeInline(text: string): string {
  let out = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '`') {
      let tickEnd = i + 1;
      while (tickEnd < text.length && text[tickEnd] === '`') {
        tickEnd += 1;
      }
      const tickLen = tickEnd - i;
      const closeEnd = findClosingBacktickRun(text, tickEnd, tickLen);
      if (closeEnd !== -1) {
        out += text.slice(i, closeEnd);
        i = closeEnd;
        continue;
      }
      out += text.slice(i, tickEnd);
      i = tickEnd;
      continue;
    }

    if (ch === ']' && text[i + 1] === '(') {
      const destEnd = findLinkDestinationEnd(text, i + 1);
      if (destEnd !== -1) {
        out += text.slice(i, destEnd);
        i = destEnd;
        continue;
      }
    }

    if (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M') {
      BARE_URL_RE.lastIndex = i;
      const urlMatch = BARE_URL_RE.exec(text);
      if (urlMatch) {
        out += urlMatch[0];
        i += urlMatch[0].length;
        continue;
      }
    }

    if (ch === '\\') {
      if (
        text.startsWith('\\[[', i) ||
        text.startsWith('\\((', i) ||
        text.startsWith('\\{{', i)
      ) {
        out += text.slice(i, i + 3);
        i += 3;
        continue;
      }
      if (text.startsWith('\\#', i)) {
        out += '\\#';
        i += 2;
        continue;
      }
    }

    if (ch === ':' && text.startsWith(':\\:', i)) {
      out += ':\\:';
      i += 3;
      continue;
    }

    if (ch === '[' && text[i + 1] === '[') {
      out += '\\[[';
      i += 2;
      continue;
    }

    if (ch === '(' && text[i + 1] === '(') {
      out += '\\((';
      i += 2;
      continue;
    }

    if (ch === '{' && text[i + 1] === '{') {
      out += '\\{{';
      i += 2;
      continue;
    }

    if (ch === '#' && i + 1 < text.length && NON_WHITESPACE_RE.test(text[i + 1]!)) {
      out += '\\#';
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function escapeNonFencedLine(line: string): string {
  const headingMatch = ATX_HEADING_RE.exec(line);
  if (headingMatch) {
    return headingMatch[1]! + escapeInline(headingMatch[2]!);
  }

  const propMatch = PROPERTY_LINE_RE.exec(line);
  if (propMatch && !hasLeadingInlineCodeCovering(line, propMatch[0].length)) {
    const rewritten = `${propMatch[1]!}:\\:${line.slice(propMatch[0].length)}`;
    return escapeInline(rewritten);
  }

  return escapeInline(line);
}

export function escapeBlockContent(raw: string): string {
  if (raw.length === 0) {
    return raw;
  }

  const parts = raw.split(LINE_SPLIT_RE);
  let activeFence: FenceState | null = null;

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    if (activeFence !== null) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    const opened = matchFenceOpen(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }

    parts[i] = escapeNonFencedLine(line);
  }

  return parts.join('');
}
