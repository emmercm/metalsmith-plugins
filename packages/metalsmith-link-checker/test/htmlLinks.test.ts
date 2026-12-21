import { describe, expect, it } from 'vitest';

import htmlLinks from '../src/htmlLinks.js';

const TAGS = { a: 'href', img: ['src', 'data-src'], link: 'href', script: 'src' };

describe('htmlLinks', () => {
  it('should return no links for an empty document', () => {
    expect(htmlLinks('', TAGS)).toEqual([]);
  });

  it('should extract each default tag and attribute', () => {
    const html = `<link href="style.css"><a href="page.html">x</a><img src="a.png"><img data-src="b.png"><script src="app.js"></script>`;
    expect(htmlLinks(html, TAGS).sort()).toEqual([
      'a.png',
      'app.js',
      'b.png',
      'page.html',
      'style.css',
    ]);
  });

  it('should accept a Buffer', () => {
    expect(htmlLinks(Buffer.from('<a href="x.html">x</a>'), TAGS)).toEqual(['x.html']);
  });

  it('should skip empty attributes', () => {
    expect(htmlLinks('<a href="">x</a><img src="">', TAGS)).toEqual([]);
  });

  it('should skip rel="preconnect"', () => {
    expect(htmlLinks('<link rel="preconnect" href="https://fonts.example">', TAGS)).toEqual([]);
  });

  it('should only use the given tags', () => {
    expect(
      htmlLinks('<a href="a.html">x</a><iframe src="f.html"></iframe>', { iframe: 'src' }),
    ).toEqual(['f.html']);
  });

  it('should keep duplicates', () => {
    expect(htmlLinks('<a href="a.html">1</a><a href="a.html">2</a>', TAGS)).toEqual([
      'a.html',
      'a.html',
    ]);
  });

  it('should extract from an HTML fragment', () => {
    expect(htmlLinks('<img src="a.png" alt="">', TAGS)).toEqual(['a.png']);
  });
});
