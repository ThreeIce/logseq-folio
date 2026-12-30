import { describe, expect, it } from 'vitest';
import { zoteroHtmlToMarkdown } from '../../../src/sources/zotero/html-to-markdown';

describe('zoteroHtmlToMarkdown', () => {
  it('returns empty string for empty input', () => {
    expect(zoteroHtmlToMarkdown('')).toBe('');
    expect(zoteroHtmlToMarkdown('   \n\t  ')).toBe('');
  });

  it('strips script, style (with inner text), comments, and img tags completely', () => {
    const html =
      '<style>body { color: red; }</style>' +
      '<p>Hello <!-- hidden --> <img src="data:image/png;base64,abc" alt="pic">world</p>' +
      '<script>alert("xss")</script>';
    expect(zoteroHtmlToMarkdown(html)).toBe('Hello world');
  });

  it('converts headings, paragraphs, divs, and line breaks', () => {
    const html = '<h1>Title</h1><h2>Sub</h2><p>Line 1<br>Line 2</p><div>Block</div>';
    expect(zoteroHtmlToMarkdown(html)).toBe('# Title\n\n## Sub\n\nLine 1\nLine 2\n\nBlock');
  });

  it('converts inline formatting', () => {
    const html =
      '<p><strong>bold</strong> <b>b</b> <em>italic</em> <i>i</i> <code>fn()</code> <del>old</del> <s>strike</s></p>';
    expect(zoteroHtmlToMarkdown(html)).toBe(
      '**bold** **b** *italic* *i* `fn()` ~~old~~ ~~strike~~',
    );
  });

  it('converts valid links and strips javascript: and empty hrefs while keeping text', () => {
    const html =
      '<p><a href="https://example.com?a=1&amp;b=2">Docs</a> ' +
      '<a href="javascript:alert(1)">Bad</a> ' +
      '<a href="   ">Empty</a> ' +
      '<a>None</a></p>';
    expect(zoteroHtmlToMarkdown(html)).toBe('[Docs](https://example.com?a=1&b=2) Bad Empty None');
  });

  it('converts blockquotes and preserves multi-paragraph quotes', () => {
    const html = '<blockquote><p>First quote</p><p>Second quote</p></blockquote>';
    expect(zoteroHtmlToMarkdown(html)).toBe('> First quote\n>\n> Second quote');
  });

  it('converts fenced code blocks while preserving whitespace and decoding entities', () => {
    const html = '<pre><code>if (a &lt; b) {\n  return 1;\n}\n</code></pre>';
    expect(zoteroHtmlToMarkdown(html)).toBe('```\nif (a < b) {\n  return 1;\n}\n```');
  });

  it('converts nested unordered and ordered lists', () => {
    const html =
      '<ul>' +
      '<li>Parent 1<ul><li>Child A</li><li>Child B</li></ul></li>' +
      '<li>Parent 2<ol><li>First</li><li>Second</li></ol></li>' +
      '</ul>';
    expect(zoteroHtmlToMarkdown(html)).toBe(
      '- Parent 1\n  - Child A\n  - Child B\n- Parent 2\n  1. First\n  2. Second',
    );
  });

  it('converts tables to Markdown tables', () => {
    const html =
      '<table><thead><tr><th>Name</th><th>Note</th></tr></thead>' +
      '<tbody><tr><td>Alpha</td><td>A | B</td></tr></tbody></table>';
    expect(zoteroHtmlToMarkdown(html)).toBe(
      '| Name | Note |\n| --- | --- |\n| Alpha | A \\| B |',
    );
  });

  it('decodes named and numeric HTML entities', () => {
    const html = '<p>&amp; &lt; &gt; &quot; &#39; a&nbsp;b &mdash; &ndash; &#123; &#x1F4A1;</p>';
    expect(zoteroHtmlToMarkdown(html)).toBe('& < > " \' a b — – { 💡');
  });

  it('collapses 3+ consecutive newlines to 2 and trims outer whitespace', () => {
    const html = '   <p>One</p><br><br><br><p>Two</p>   ';
    expect(zoteroHtmlToMarkdown(html)).toBe('One\n\nTwo');
  });

  it('handles list continuation indent, nested backticks, mixed inline/block spaces, and unquoted trailing slash attrs', () => {
    expect(zoteroHtmlToMarkdown('<ul><li>a<br>b</li></ul>')).toBe('- a\n  b');
    expect(zoteroHtmlToMarkdown('<pre><code>```js\n1\n```</code></pre>')).toBe(
      '````\n```js\n1\n```\n````',
    );
    expect(zoteroHtmlToMarkdown('<code>a``b</code>')).toBe('``` a``b ```');
    expect(zoteroHtmlToMarkdown('<b>a</b> <i>b</i><p>c</p>')).toBe('**a** *b*\n\nc');
    expect(zoteroHtmlToMarkdown('<a href=https://example.com/>x</a>')).toBe(
      '[x](https://example.com/)',
    );
  });
});
