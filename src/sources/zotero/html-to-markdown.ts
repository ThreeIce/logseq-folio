interface HtmlTextNode {
  readonly kind: 'text';
  readonly value: string;
}

interface HtmlElementNode {
  readonly kind: 'element';
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: HtmlNode[];
}

type HtmlNode = HtmlTextNode | HtmlElementNode;

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const RAW_SKIP_TAGS = new Set(['script', 'style']);

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const STRUCTURAL_CONTAINER_TAGS = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'ul',
  'ol',
]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
    if (typeof hex === 'string') {
      const code = Number.parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (typeof dec === 'string') {
      const code = Number.parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (typeof named === 'string') {
      const decoded = NAMED_ENTITIES[named.toLowerCase()];
      if (decoded !== undefined) {
        return decoded;
      }
    }
    return match;
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(raw)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name || name === '/') {
      continue;
    }
    const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(rawValue);
  }
  return attrs;
}

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseHtml(html: string): HtmlNode[] {
  const root: HtmlElementNode = { kind: 'element', tag: 'root', attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];
  const pushText = (text: string) => {
    if (text.length === 0) {
      return;
    }
    const parent = stack[stack.length - 1]!;
    parent.children.push({ kind: 'text', value: decodeHtmlEntities(text) });
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) {
      pushText(html.slice(i, lt));
    }

    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }

    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const declEnd = html.indexOf('>', lt + 2);
      i = declEnd === -1 ? html.length : declEnd + 1;
      continue;
    }

    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) {
      pushText(html.slice(lt));
      break;
    }

    const inside = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (inside.length === 0) {
      continue;
    }

    if (inside.startsWith('/')) {
      const closeName = inside.slice(1).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      if (closeName.length === 0) {
        continue;
      }
      for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
        if (stack[idx]!.tag === closeName) {
          stack.length = idx;
          break;
        }
      }
      continue;
    }

    const selfClosing = hasTrailingSelfCloseSlash(inside);
    const body = selfClosing ? inside.slice(0, -1).trim() : inside;
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/.exec(body);
    if (!tagMatch) {
      pushText(html.slice(lt, gt + 1));
      continue;
    }

    const tag = tagMatch[1]!.toLowerCase();
    const attrsText = tagMatch[2] ?? '';

    if (RAW_SKIP_TAGS.has(tag)) {
      if (!selfClosing) {
        const closePattern = new RegExp(`<\\s*/\\s*${tag}\\s*>`, 'gi');
        closePattern.lastIndex = i;
        const closeMatch = closePattern.exec(html);
        i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      }
      continue;
    }

    const top = stack[stack.length - 1]!;
    if (tag === 'li' && top.tag === 'li') {
      stack.pop();
    } else if (BLOCK_TAGS.has(tag) && top.tag === 'p') {
      stack.pop();
    } else if ((tag === 'td' || tag === 'th') && (top.tag === 'td' || top.tag === 'th')) {
      stack.pop();
    } else if (tag === 'tr' && top.tag === 'tr') {
      stack.pop();
    }

    const element: HtmlElementNode = {
      kind: 'element',
      tag,
      attrs: attrsText.trim().length > 0 ? parseAttributes(attrsText) : {},
      children: [],
    };
    stack[stack.length - 1]!.children.push(element);

    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push(element);
    }
  }

  return root.children;
}

interface ListFrame {
  readonly type: 'ul' | 'ol';
  index: number;
}

interface RenderContext {
  readonly inPre: boolean;
  readonly listStack: ListFrame[];
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/[\t\r\n ]+/g, ' ');
}

function extractRawText(nodes: readonly HtmlNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.value;
    } else if (node.tag === 'br') {
      out += '\n';
    } else if (node.tag !== 'img') {
      out += extractRawText(node.children);
    }
  }
  return out;
}

function wrapInline(content: string, marker: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const leading = /^\s/.test(content) ? ' ' : '';
  const trailing = /\s$/.test(content) ? ' ' : '';
  return `${leading}${marker}${trimmed}${marker}${trailing}`;
}

function isUnsafeHref(href: string): boolean {
  let normalized = '';
  for (let i = 0; i < href.length; i += 1) {
    const code = href.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) {
      normalized += href[i]!;
    }
  }
  const lower = normalized.toLowerCase();
  return lower.length === 0 || lower.startsWith('javascript:') || lower.startsWith('vbscript:');
}

function collectTableRows(node: HtmlElementNode): HtmlElementNode[] {
  const rows: HtmlElementNode[] = [];
  for (const child of node.children) {
    if (child.kind !== 'element') {
      continue;
    }
    if (child.tag === 'tr') {
      rows.push(child);
    } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
      rows.push(...collectTableRows(child));
    }
  }
  return rows;
}

function renderTable(node: HtmlElementNode, ctx: RenderContext): string {
  const rowNodes = collectTableRows(node);
  if (rowNodes.length === 0) {
    return '';
  }
  const grid: string[][] = [];
  let maxCols = 0;
  for (const rowNode of rowNodes) {
    const cells: string[] = [];
    for (const child of rowNode.children) {
      if (child.kind === 'element' && (child.tag === 'th' || child.tag === 'td')) {
        const rendered = renderChildren(child.children, ctx, false)
          .replace(/\r\n?/g, '\n')
          .replace(/\n+/g, ' ')
          .replace(/\|/g, '\\|')
          .trim();
        cells.push(rendered);
      }
    }
    if (cells.length > 0) {
      maxCols = Math.max(maxCols, cells.length);
      grid.push(cells);
    }
  }
  if (grid.length === 0 || maxCols === 0) {
    return '';
  }
  const padRow = (cells: string[]) => {
    const padded = [...cells];
    while (padded.length < maxCols) {
      padded.push('');
    }
    return `| ${padded.join(' | ')} |`;
  };
  const lines: string[] = [
    padRow(grid[0]!),
    `| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < grid.length; i += 1) {
    lines.push(padRow(grid[i]!));
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

function renderListItem(node: HtmlElementNode, ctx: RenderContext): string {
  const depth = ctx.listStack.length;
  const frame = ctx.listStack[depth - 1];
  const indent = '  '.repeat(Math.max(0, depth - 1));
  let bullet = '- ';
  if (frame) {
    frame.index += 1;
    bullet = frame.type === 'ol' ? `${frame.index}. ` : '- ';
  }

  const inlineNodes: HtmlNode[] = [];
  const nestedListNodes: HtmlElementNode[] = [];
  for (const child of node.children) {
    if (child.kind === 'element' && (child.tag === 'ul' || child.tag === 'ol')) {
      nestedListNodes.push(child);
    } else {
      inlineNodes.push(child);
    }
  }

  const body = renderChildren(inlineNodes, ctx, false).trim().replace(/\n+/g, `\n${indent}  `);
  const nested = nestedListNodes
    .map((list) => renderNode(list, ctx).trimEnd().replace(/^\n+/, ''))
    .filter((text) => text.length > 0)
    .join('\n');

  const firstLine = `${indent}${bullet}${body}`.trimEnd();
  return nested.length > 0 ? `${firstLine}\n${nested}` : firstLine;
}

function renderList(node: HtmlElementNode, ctx: RenderContext, type: 'ul' | 'ol'): string {
  const nextCtx: RenderContext = {
    inPre: ctx.inPre,
    listStack: [...ctx.listStack, { type, index: 0 }],
  };
  const lines: string[] = [];
  for (const child of node.children) {
    if (child.kind === 'element' && child.tag === 'li') {
      lines.push(renderListItem(child, nextCtx));
    } else if (child.kind === 'element' && (child.tag === 'ul' || child.tag === 'ol')) {
      const nested = renderList(child, nextCtx, child.tag).trimEnd().replace(/^\n+/, '');
      if (nested.length > 0) {
        lines.push(nested);
      }
    }
  }
  if (lines.length === 0) {
    return '';
  }
  const joined = lines.join('\n');
  return ctx.listStack.length === 0 ? `\n\n${joined}\n\n` : `\n${joined}`;
}

function hasTrailingSelfCloseSlash(inside: string): boolean {
  if (!inside.endsWith('/')) {
    return false;
  }
  let quote: '"' | "'" | null = null;
  let afterEquals = false;
  let inUnquotedValue = false;
  for (let idx = 0; idx < inside.length - 1; idx += 1) {
    const ch = inside[idx]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      inUnquotedValue = false;
      continue;
    }
    if (ch === '=') {
      afterEquals = true;
      continue;
    }
    if (afterEquals) {
      afterEquals = false;
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else {
        inUnquotedValue = true;
      }
    }
  }
  return quote === null && !inUnquotedValue && !afterEquals;
}

function longestBacktickRun(value: string): number {
  let best = 0;
  let current = 0;
  for (let idx = 0; idx < value.length; idx += 1) {
    if (value[idx] === '`') {
      current += 1;
      if (current > best) {
        best = current;
      }
    } else {
      current = 0;
    }
  }
  return best;
}

function isBlockElement(node: HtmlNode | undefined): boolean {
  return node !== undefined && node.kind === 'element' && BLOCK_TAGS.has(node.tag);
}

function renderChildren(
  nodes: readonly HtmlNode[],
  ctx: RenderContext,
  skipWhitespaceOnly: boolean,
): string {
  let out = '';
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx]!;
    if (
      skipWhitespaceOnly &&
      node.kind === 'text' &&
      node.value.trim().length === 0 &&
      (idx === 0 ||
        idx === nodes.length - 1 ||
        isBlockElement(nodes[idx - 1]) ||
        isBlockElement(nodes[idx + 1]))
    ) {
      continue;
    }
    out += renderNode(node, ctx);
  }
  return out;
}

function renderNode(node: HtmlNode, ctx: RenderContext): string {
  if (node.kind === 'text') {
    return ctx.inPre ? node.value : collapseInlineWhitespace(node.value);
  }

  const { tag } = node;
  if (tag === 'img' || tag === 'script' || tag === 'style') {
    return '';
  }
  if (tag === 'br') {
    return '\n';
  }
  if (tag === 'hr') {
    return '\n\n---\n\n';
  }

  const headingMatch = /^h([1-6])$/.exec(tag);
  if (headingMatch) {
    const level = Number(headingMatch[1]);
    const content = renderChildren(node.children, ctx, false).trim();
    return content.length > 0 ? `\n\n${'#'.repeat(level)} ${content}\n\n` : '';
  }

  if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
    const content = renderChildren(node.children, ctx, false).trim();
    return content.length > 0 ? `\n\n${content}\n\n` : '';
  }

  if (tag === 'blockquote') {
    const content = renderChildren(node.children, ctx, false)
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (content.length === 0) {
      return '';
    }
    const quoted = content
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'pre') {
    const codeChild = node.children.find(
      (child): child is HtmlElementNode => child.kind === 'element' && child.tag === 'code',
    );
    const raw = extractRawText(codeChild ? codeChild.children : node.children)
      .replace(/\r\n?/g, '\n')
      .replace(/^\n/, '')
      .replace(/\n$/, '');
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(raw) + 1));
    return `\n\n${fence}\n${raw}\n${fence}\n\n`;
  }

  if (tag === 'code') {
    if (ctx.inPre) {
      return extractRawText(node.children);
    }
    const raw = collapseInlineWhitespace(extractRawText(node.children)).trim();
    if (raw.length === 0) {
      return '';
    }
    const maxRun = longestBacktickRun(raw);
    if (maxRun > 0) {
      const fence = '`'.repeat(maxRun + 1);
      return `${fence} ${raw} ${fence}`;
    }
    return `\`${raw}\``;
  }

  if (tag === 'strong' || tag === 'b') {
    return wrapInline(renderChildren(node.children, ctx, false), '**');
  }

  if (tag === 'em' || tag === 'i') {
    return wrapInline(renderChildren(node.children, ctx, false), '*');
  }

  if (tag === 'del' || tag === 's') {
    return wrapInline(renderChildren(node.children, ctx, false), '~~');
  }

  if (tag === 'a') {
    const label = renderChildren(node.children, ctx, false);
    const href = (node.attrs.href ?? '').trim();
    if (isUnsafeHref(href)) {
      return label;
    }
    const trimmedLabel = label.trim();
    if (trimmedLabel.length === 0) {
      return '';
    }
    return `[${trimmedLabel}](${href})`;
  }

  if (tag === 'ul' || tag === 'ol') {
    return renderList(node, ctx, tag);
  }

  if (tag === 'li') {
    return renderListItem(node, ctx);
  }

  if (tag === 'table') {
    return renderTable(node, ctx);
  }

  return renderChildren(node.children, ctx, STRUCTURAL_CONTAINER_TAGS.has(tag));
}

export function zoteroHtmlToMarkdown(html: string): string {
  if (typeof html !== 'string' || html.length === 0) {
    return '';
  }
  const nodes = parseHtml(html);
  const hasBlockChildren = nodes.some(
    (node) => node.kind === 'element' && BLOCK_TAGS.has(node.tag),
  );
  const raw = renderChildren(nodes, { inPre: false, listStack: [] }, hasBlockChildren);
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let inFenceLen = 0;
  let inList = false;
  const cleaned = lines.map((line) => {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,})$/.exec(trimmed);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      if (inFenceLen === 0) {
        inFenceLen = fenceLen;
        inList = false;
        return trimmed;
      }
      if (fenceLen >= inFenceLen) {
        inFenceLen = 0;
        return trimmed;
      }
    }
    if (inFenceLen > 0) {
      return line;
    }
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd.length === 0) {
      inList = false;
      return '';
    }
    const listMatch = /^(\s*(?:- |\d+\. ))(.*)$/.exec(trimmedEnd);
    if (listMatch) {
      inList = true;
      return `${listMatch[1]}${listMatch[2]!.replace(/ {2,}/g, ' ')}`;
    }
    if (inList && /^\s+/.test(trimmedEnd)) {
      const indentMatch = /^(\s+)(.*)$/.exec(trimmedEnd);
      if (indentMatch) {
        return `${indentMatch[1]}${indentMatch[2]!.replace(/ {2,}/g, ' ')}`;
      }
    }
    inList = false;
    return trimmedEnd.trimStart().replace(/ {2,}/g, ' ');
  });
  return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
