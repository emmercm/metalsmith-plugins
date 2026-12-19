import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import type { Html, Paragraph } from 'mdast';
import Metalsmith from 'metalsmith';
import { join } from 'path';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { describe, expect, it } from 'vitest';

// import assertDir from 'assert-dir-equal';
import vega, { Options } from '../index.js';

interface Config {
  options: Options;
  error?: string;
}

const test = (dir: string, config: Config) => {
  describe(dir, () => {
    // Allow src directory to not exist / be empty and not committed
    if (!existsSync(`${dir}/src`)) {
      mkdirSync(`${dir}/src`);
    }

    it('should build', async () => {
      try {
        await Metalsmith(`${dir}`)
          // Run the plugin
          .use(vega(config.options))
          // Test the output
          .build();
      } catch (err) {
        if (config.error) {
          expect((err ?? '').toString()).toMatch(config.error);
        } else {
          expect(err).toBeNull();
        }
        return;
      }

      // assertDir(`${dir}/build`, `${dir}/expected`);
    });
  });
};

describe('metalsmith-vega', () => {
  const dirs = (p: string) =>
    readdirSync(p)
      .map((f) => join(p, f))
      .filter((f) => statSync(f).isDirectory());
  dirs('test/fixtures').forEach((dir) => {
    const config = existsSync(`${dir}/config.json`)
      ? JSON.parse(readFileSync(`${dir}/config.json`).toString())
      : {};
    test(dir, config);
  });
});

// Run the plugin over a single in-memory Markdown file, and return its output
const processMarkdown = async (markdown: string): Promise<string> => {
  const files = await Metalsmith('test/fixtures/success')
    .use((files) => {
      Object.keys(files).forEach((filename) => delete files[filename]);
      files['index.md'] = { contents: Buffer.from(markdown) };
    })
    .use(vega())
    .process();
  return files['index.md'].contents.toString();
};

// Markdown that remark-stringify would reformat or break if the file were re-written
const UNTOUCHED_BEFORE = `- [ ] task

https://example.com/a_b_c

{{ foo_bar }}

| a | b |
| - | - |
| \\| | c |

- item

`;
const UNTOUCHED_AFTER = `
_emphasis_ and *more*
`;

const SPEC =
  '{"data":{"values":[{"a":1}]},"mark":"bar","encoding":{"x":{"field":"a","type":"quantitative"}}}';
const SVG = /<\?xml [^>]*\?><svg[\s\S]*?<\/svg>/g;

// Each SVG should be one whole HTML block, with nothing else in it
const expectHtmlBlocks = (output: string, count: number): void => {
  const htmls: string[] = [];
  visit(unified().use(remarkParse).parse(output), 'html', (node: Html) => {
    // An indented HTML block keeps its indentation
    htmls.push(node.value.trimStart());
  });
  const svgs = output.match(SVG) ?? [];
  expect(svgs).toHaveLength(count);
  expect(htmls).toEqual(svgs);
};

describe('metalsmith-vega (standalone)', () => {
  it('should leave files without diagrams unchanged', async () => {
    const markdown = `${UNTOUCHED_BEFORE}  text
${UNTOUCHED_AFTER}`;
    expect(await processMarkdown(markdown)).toEqual(markdown);
  });

  it('should only replace diagram code blocks', async () => {
    const output = await processMarkdown(`${UNTOUCHED_BEFORE}  \`\`\`vega-lite
  ${SPEC}
  \`\`\`
${UNTOUCHED_AFTER}`);
    expect(output.startsWith(UNTOUCHED_BEFORE)).toEqual(true);
    expect(output.endsWith(UNTOUCHED_AFTER)).toEqual(true);

    const replaced = output.slice(UNTOUCHED_BEFORE.length, output.length - UNTOUCHED_AFTER.length);
    expect(replaced).toMatch(/^ {2}(<\?xml [^>]*\?>)?<svg[\s\S]*<\/svg>\n$/);
    // Continuation lines stay inside the list item
    replaced
      .split('\n')
      .slice(1, -1)
      .forEach((line) => {
        expect(line).toMatch(/^ {2}|^$/);
      });
  });

  // Unlike Mermaid, no blank lines are added around diagrams. That relies on vega's SVGs being one
  // line starting with `<?xml`, which is an HTML block that ends at the end of its line and can
  // interrupt a paragraph. If that changes, adjacent text would merge into the SVG, or the SVG would
  // be parsed as Markdown.
  it('should render diagrams as HTML blocks separate from adjacent content', async () => {
    const output = await processMarkdown(`para
\`\`\`vega-lite
${SPEC}
\`\`\`
more

> quote
> \`\`\`vega-lite
> ${SPEC}
> \`\`\`
> more

- \`\`\`vega-lite
  ${SPEC}
  \`\`\`
- next

\`\`\`vega-lite
${SPEC}
\`\`\`
2. a list item that can't interrupt a paragraph
`);

    expectHtmlBlocks(output, 4);

    const tree = unified().use(remarkParse).parse(output);

    const paragraphs: string[] = [];
    visit(tree, 'paragraph', (node: Paragraph) => {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      paragraphs.push(output.slice(start, end));
    });
    expect(paragraphs).toEqual([
      'para',
      'more',
      'quote',
      'more',
      'next',
      "a list item that can't interrupt a paragraph",
    ]);

    const list = tree.children.find((node) => node.type === 'list' && node.start === 2);
    expect(list).toBeDefined();
  });

  it('should not render diagram syntax that is not a diagram code block', async () => {
    const markdown = `\`\`\`\`markdown
\`\`\`vega-lite
${SPEC}
\`\`\`
\`\`\`\`

<!--
\`\`\`vega-lite
${SPEC}
\`\`\`
-->

    \`\`\`vega-lite
    ${SPEC}
    \`\`\`
`;
    expect(await processMarkdown(markdown)).toEqual(markdown);
  });

  it('should render every kind of code fence', async () => {
    const output = await processMarkdown(`~~~vega-lite
${SPEC}
~~~

\`\`\`\`vega-lite
${SPEC}
\`\`\`\`

\`\`\`VEGA-LITE title="info string"
${SPEC}
\`\`\`

   \`\`\`vega-lite
   ${SPEC}
   \`\`\`
`);
    expect(output.replace(SVG, 'SVG')).toEqual(`SVG

SVG

SVG

   SVG
`);
    expectHtmlBlocks(output, 4);
  });

  it('should render diagrams in nested containers', async () => {
    const output = await processMarkdown(`- > \`\`\`vega-lite
  > ${SPEC}
  > \`\`\`

> - \`\`\`vega-lite
>   ${SPEC}
>   \`\`\`
> - next

10. \`\`\`vega-lite
    ${SPEC}
    \`\`\`
11. next

- a
  - \`\`\`vega-lite
    ${SPEC}
    \`\`\`
- b
`);
    expect(output.replace(SVG, 'SVG')).toEqual(`- > SVG

> - SVG
> - next

10. SVG
11. next

- a
  - SVG
- b
`);
    expectHtmlBlocks(output, 4);
  });

  it('should keep offsets with multibyte text and CRLF line endings', async () => {
    const output = await processMarkdown(
      `\`\`\`vega-lite
${SPEC}
\`\`\`
🎉 émoji 中文

\`\`\`vega-lite
${SPEC}
\`\`\`
中文 text

\`\`\`vega-lite
${SPEC}
\`\`\``.replace(/\n/g, '\r\n'),
    );
    expect(output.replace(SVG, 'SVG')).toEqual(
      `SVG
🎉 émoji 中文

SVG
中文 text

SVG`.replace(/\n/g, '\r\n'),
    );
    expectHtmlBlocks(output, 3);
  });
});
