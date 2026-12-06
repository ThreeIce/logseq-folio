import { describe, expect, it } from 'vitest';
import { escapeBlockContent } from '../../src/reconcile/block-content';

describe('reconcile/block-content — escapeBlockContent', () => {
  const cases: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
    [
      'repro: cannibalox wikilinks with slashes and relative path',
      'Collapse [[prefix/page/test]] -> [[../test]]',
      'Collapse \\[[prefix/page/test]] -> \\[[../test]]',
    ],
    [
      'repro: cannibalox wikilink containing hash',
      '[[a#b]]',
      '\\[[a\\#b]]',
    ],
    [
      'repro: How To Take Smart Notes Principle #1:',
      'Principle #1: Writing is not the outcome of thinking; it is the medium in which thinking takes place',
      'Principle \\#1: Writing is not the outcome of thinking; it is the medium in which thinking takes place',
    ],
    [
      'repro: 12 Favorite Problems starting at #1',
      'starting at #1',
      'starting at \\#1',
    ],
    ['trigger: parenthesized tag (#1)', '(#1)', '(\\#1)'],
    ['trigger: quoted tag "#1"', '"#1"', '"\\#1"'],
    ['trigger: double hash ##foo', '##foo', '\\#\\#foo'],
    ['trigger: inline issue#123', 'issue#123', 'issue\\#123'],
    ['trigger: css color:#fff', 'color:#fff', 'color:\\#fff'],
    ['trigger: tag page ref #[[a/b]]', '#[[a/b]]', '\\#\\[[a/b]]'],
    ['trigger: block ref ((not-a-uuid))', '((not-a-uuid))', '\\((not-a-uuid))'],
    ['trigger: macro {{query (and [[foo]])}}', '{{query (and [[foo]])}}', '\\{{query (and \\[[foo]])}}'],
    ['trigger: leading Logseq property Author:: Tiago Forte', 'Author:: Tiago Forte', 'Author:\\: Tiago Forte'],
    ['trigger: leading Logseq property with empty value', 'Author::', 'Author:\\:'],
    ['trigger: multiline leading Logseq property', 'Line 1\nfoo:: bar', 'Line 1\nfoo:\\: bar'],
    ['trigger: indented property with hash in key', '  #foo:: #bar', '  \\#foo:\\: \\#bar'],
    ['trigger: hash at end of property key', 'foo#:: bar', 'foo\\#:\\: bar'],
    ['preserve: C# and F#', 'C# and F#', 'C# and F#'],
    ['preserve: trailing #', 'item #', 'item #'],
    ['preserve: # followed by space', 'item # 1', 'item # 1'],
    ['preserve: ATX heading # Heading', '# Heading', '# Heading'],
    ['preserve: ATX heading with inline #1', '## Principle #1: text', '## Principle \\#1: text'],
    ['preserve: ATX heading with wikilink', '### See [[a/b]]', '### See \\[[a/b]]'],
    ['preserve: bare URL with fragment', 'Read https://example.com/a#frag now', 'Read https://example.com/a#frag now'],
    ['preserve: bare mailto URL', 'Contact mailto:user@example.com#note', 'Contact mailto:user@example.com#note'],
    [
      'preserve: Markdown link destination while escaping label',
      '[See #1](https://example.com/a#frag)',
      '[See \\#1](https://example.com/a#frag)',
    ],
    [
      'preserve: Markdown link with balanced parens in URL',
      '[Wiki #1](https://en.wikipedia.org/wiki/Foo_(bar)#Section_1)',
      '[Wiki \\#1](https://en.wikipedia.org/wiki/Foo_(bar)#Section_1)',
    ],
    [
      'preserve: Markdown image destination while escaping alt text',
      '![Diagram #1](https://example.com/img.png#v2)',
      '![Diagram \\#1](https://example.com/img.png#v2)',
    ],
    [
      'preserve: inline code span single backtick',
      'Use `[[a/b]] #tag ((id)) {{macro}}` here',
      'Use `[[a/b]] #tag ((id)) {{macro}}` here',
    ],
    [
      'preserve: inline code span double backticks',
      'Use ``a ` [[a/b]] #1`` here',
      'Use ``a ` [[a/b]] #1`` here',
    ],
    [
      'preserve: inline code starting line with property syntax',
      '`foo:: bar`',
      '`foo:: bar`',
    ],
    [
      'preserve: fenced code block with backticks',
      'Before #1\n```ts\nconst x = "[[a/b]] #tag";\nAuthor:: Bob\n```\nAfter #2',
      'Before \\#1\n```ts\nconst x = "[[a/b]] #tag";\nAuthor:: Bob\n```\nAfter \\#2',
    ],
    [
      'preserve: fenced code block with tildes and nested backticks',
      '~~~md\n```\n[[a/b]] #1\nfoo:: bar\n```\n~~~\nOutside [[a/b]]',
      '~~~md\n```\n[[a/b]] #1\nfoo:: bar\n```\n~~~\nOutside \\[[a/b]]',
    ],
    [
      'preserve: C++ std::vector<int>',
      'std::vector<int>',
      'std::vector<int>',
    ],
    [
      'preserve: already-escaped sequences',
      '\\[[a/b]] \\((id)) \\{{macro}} \\#1 foo:\\: bar',
      '\\[[a/b]] \\((id)) \\{{macro}} \\#1 foo:\\: bar',
    ],
    [
      'preserve: CRLF line endings with fenced block and property',
      'foo:: bar\r\n```\r\n[[a/b]]\r\n```\r\nPrinciple #1:',
      'foo:\\: bar\r\n```\r\n[[a/b]]\r\n```\r\nPrinciple \\#1:',
    ],
    ['preserve: empty string', '', ''],
  ];

  for (const [name, input, expected] of cases) {
    it(name, () => {
      const escaped = escapeBlockContent(input);
      expect(escaped).toBe(expected);
      expect(escapeBlockContent(escaped)).toBe(escaped);
    });
  }

  it('handles unclosed backticks and unclosed link destinations without suppressing later escapes', () => {
    const unclosedCode = 'Broken `code #1 [[a/b]]';
    expect(escapeBlockContent(unclosedCode)).toBe('Broken `code \\#1 \\[[a/b]]');
    expect(escapeBlockContent(escapeBlockContent(unclosedCode))).toBe('Broken `code \\#1 \\[[a/b]]');

    const unclosedLink = 'Broken [label](https://example.com/a #1 [[a/b]]';
    expect(escapeBlockContent(unclosedLink)).toBe('Broken [label](https://example.com/a \\#1 \\[[a/b]]');
    expect(escapeBlockContent(escapeBlockContent(unclosedLink))).toBe(
      'Broken [label](https://example.com/a \\#1 \\[[a/b]]',
    );
  });

  it('does not treat single-line triple-backtick inline code as an unclosed fenced block', () => {
    const input = '```[[a/b]] #1```\nNext line #2';
    const expected = '```[[a/b]] #1```\nNext line \\#2';
    expect(escapeBlockContent(input)).toBe(expected);
    expect(escapeBlockContent(expected)).toBe(expected);
  });
});
