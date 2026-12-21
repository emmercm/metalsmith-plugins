import { describe, expect, it } from 'vitest';

import markdownLinks from '../src/markdownLinks.js';

const TAGS = { a: 'href', img: ['src', 'data-src'], link: 'href', script: 'src' };

describe('markdownLinks', () => {
  it('should return no links for an empty document', () => {
    expect(markdownLinks('', TAGS)).toEqual([]);
  });

  it('should extract inline links', () => {
    expect(markdownLinks('[a](./a.md) and [b](https://example.com/b "title")', TAGS)).toEqual([
      './a.md',
      'https://example.com/b',
    ]);
  });

  it('should extract images', () => {
    expect(markdownLinks('![alt](static/logo.png)', TAGS)).toEqual(['static/logo.png']);
  });

  it('should extract autolinks', () => {
    expect(markdownLinks('<https://example.com> <mailto:a@example.com>', TAGS)).toEqual([
      'https://example.com',
      'mailto:a@example.com',
    ]);
  });

  it('should extract reference definitions once, not link references', () => {
    const md = `[one][ref] and [two][ref]

[ref]: ./target.md`;
    expect(markdownLinks(md, TAGS)).toEqual(['./target.md']);
  });

  it('should not extract links from code', () => {
    const md = `\`[x](inline.md)\`

\`\`\`markdown
[y](fenced.md)
<a href="fenced.html">z</a>
\`\`\``;
    expect(markdownLinks(md, TAGS)).toEqual([]);
  });

  it('should extract links from raw HTML blocks', () => {
    const md = `<div>
<a href="block.html">x</a>
</div>`;
    expect(markdownLinks(md, TAGS)).toEqual(['block.html']);
  });

  it('should extract links from raw HTML blocks that start with a closing tag', () => {
    const md = `</div>
<a href="after-close.html">x</a>`;
    expect(markdownLinks(md, TAGS)).toEqual(['after-close.html']);
  });

  it('should extract links from inline raw HTML', () => {
    expect(
      markdownLinks('Text <img src="inline.png"> and <a href="a.html">a</a> more', TAGS).sort(),
    ).toEqual(['a.html', 'inline.png']);
  });

  it('should use the given HTML tags for raw HTML', () => {
    expect(markdownLinks('<iframe src="f.html"></iframe>', { iframe: 'src' })).toEqual(['f.html']);
  });

  it('should skip empty URLs', () => {
    expect(markdownLinks('[empty]() ![](  )', TAGS)).toEqual([]);
  });

  it('should not extract links from front matter by default', () => {
    const md = `---
description: see [docs](draft.md)
image: <img src="draft.png">
---

[a](a.md)`;
    expect(markdownLinks(md, TAGS)).toEqual(['a.md']);
  });

  it('should not extract links from front matter with CRLF line endings', () => {
    const md = '---\r\ndescription: see [docs](draft.md)\r\n---\r\n\r\n[a](a.md)\r\n';
    expect(markdownLinks(md, TAGS)).toEqual(['a.md']);
  });

  it('should extract links from front matter when checkFrontmatter is true', () => {
    const md = `---
description: see [docs](draft.md)
---

[a](a.md)`;
    expect(markdownLinks(md, TAGS, true)).toEqual(['draft.md', 'a.md']);
  });

  it('should accept a Buffer with CRLF line endings', () => {
    expect(markdownLinks(Buffer.from('[a](a.md)\r\n\r\n[b]: b.md\r\n'), TAGS)).toEqual([
      'a.md',
      'b.md',
    ]);
  });
});
