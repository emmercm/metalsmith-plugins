import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import Metalsmith from 'metalsmith';
import { createRequire } from 'module';
import { basename, join } from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';

// import assertDir from 'assert-dir-equal';
import mermaid, { Options } from '../index.js';

interface Config {
  options?: Options;
  error?: string;
}

const test = (dir: string, config: Config) => {
  describe(dir, () => {
    // Allow src directory to not exist / be empty and not committed
    if (!existsSync(`${dir}/src`)) {
      mkdirSync(`${dir}/src`);
    }

    it('should build', { retry: 2 }, async () => {
      try {
        await Metalsmith(`${dir}`)
          // Run the plugin
          .use(mermaid(config.options))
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

      // TODO: can't test file contents, CircleCI's Puppeteer viewport renders different
      // assertDir(`${dir}/build`, `${dir}/expected`);
      readdirSync(`${dir}/build`)
        .map((builtFilename) => join(`${dir}/build`, builtFilename))
        .forEach((builtFilename) => {
          const builtContents = readFileSync(builtFilename).toString();

          // metalsmith-mermaid@0.0.10 / mermaid@9.3.0 style errors
          expect(builtContents).not.toContain('Syntax error in graph');

          // metalsmith-mermaid@0.0.10 blank rendering issue
          expect(builtContents).not.toContain('<g></g></svg>');

          // Mermaid's fallback for icons that couldn't be found in any registered icon pack
          expect(builtContents).not.toContain('>?</tspan>');
        });
    });
  });
};

// Options that can't be expressed in a static config.json, such as absolute file:// URLs
const programmaticOptions: Record<string, Options> = {
  'icon-packs-names-and-urls': {
    iconPacksNamesAndUrls: {
      logos: pathToFileURL(createRequire(import.meta.url).resolve('@iconify-json/logos/icons.json'))
        .href,
    },
  },
};

describe('metalsmith-mermaid', () => {
  const dirs = (p: string) =>
    readdirSync(p)
      .map((f) => join(p, f))
      .filter((f) => statSync(f).isDirectory());
  dirs('test/fixtures').forEach((dir) => {
    const config: Config = existsSync(`${dir}/config.json`)
      ? JSON.parse(readFileSync(`${dir}/config.json`).toString())
      : {};
    const dirName = basename(dir);
    if (programmaticOptions[dirName]) {
      config.options = { ...config.options, ...programmaticOptions[dirName] };
    }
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
    .use(mermaid())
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

describe('metalsmith-mermaid (standalone)', () => {
  it('should leave files without diagrams unchanged', { retry: 2 }, async () => {
    const markdown = `${UNTOUCHED_BEFORE}  text
${UNTOUCHED_AFTER}`;
    expect(await processMarkdown(markdown)).toEqual(markdown);
  });

  it('should only replace diagram code blocks', { retry: 2 }, async () => {
    const output = await processMarkdown(`${UNTOUCHED_BEFORE}  \`\`\`mermaid
  graph TD;
    A-->B;
  \`\`\`
${UNTOUCHED_AFTER}`);
    expect(output.startsWith(UNTOUCHED_BEFORE)).toEqual(true);
    expect(output.endsWith(UNTOUCHED_AFTER)).toEqual(true);

    const replaced = output.slice(UNTOUCHED_BEFORE.length, output.length - UNTOUCHED_AFTER.length);
    expect(replaced).toMatch(/^ {2}<svg[\s\S]*<\/svg>\n$/);
    // Continuation lines stay inside the list item
    replaced
      .split('\n')
      .slice(1, -1)
      .forEach((line) => {
        expect(line).toMatch(/^ {2}|^$/);
      });
  });

  it('should separate diagrams from adjacent content', { retry: 2 }, async () => {
    const output = await processMarkdown(`para
\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
more

> quote
> \`\`\`mermaid
> graph TD;
>   A-->B;
> \`\`\`
> more

- \`\`\`mermaid
  graph TD;
    A-->B;
  \`\`\`
- next

\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
2. a list item that can't interrupt a paragraph
`);
    // A following item of the same list ends the paragraph on its own, so the list stays tight
    expect(output.replace(/<svg[\s\S]*?<\/svg>/g, 'SVG')).toEqual(`para

SVG

more

> quote
>
> SVG
>
> more

- SVG
- next

SVG

2. a list item that can't interrupt a paragraph
`);
  });

  it('should not render diagram syntax that is not a diagram code block', async () => {
    const markdown = `\`\`\`\`markdown
\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
\`\`\`\`

<!--
\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
-->

    \`\`\`mermaid
    graph TD;
      A-->B;
    \`\`\`
`;
    expect(await processMarkdown(markdown)).toEqual(markdown);
  });

  it('should render every kind of code fence', { retry: 2 }, async () => {
    const output = await processMarkdown(`~~~mermaid
graph TD;
  A-->B;
~~~

\`\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`\`

\`\`\`MERMAID title="info string"
graph TD;
  A-->B;
\`\`\`

   \`\`\`mermaid
   graph TD;
     A-->B;
   \`\`\`
`);
    expect(output.replace(/<svg[\s\S]*?<\/svg>/g, 'SVG')).toEqual(`SVG

SVG

SVG

   SVG
`);
  });

  it('should render diagrams in nested containers', { retry: 2 }, async () => {
    const output = await processMarkdown(`- > \`\`\`mermaid
  > graph TD;
  >   A-->B;
  > \`\`\`

> - \`\`\`mermaid
>   graph TD;
>     A-->B;
>   \`\`\`
> - next

10. \`\`\`mermaid
    graph TD;
      A-->B;
    \`\`\`
11. next

- a
  - \`\`\`mermaid
    graph TD;
      A-->B;
    \`\`\`
- b
`);
    expect(output.replace(/<svg[\s\S]*?<\/svg>/g, 'SVG')).toEqual(`- > SVG

> - SVG
> - next

10. SVG
11. next

- a
  - SVG
- b
`);
    // Continuation lines stay inside their containers
    const svgs = output.match(/<svg[\s\S]*?<\/svg>/g) ?? [];
    ['  > ', '>   ', '    ', '    '].forEach((prefix, i) => {
      svgs[i]
        .split('\n')
        .slice(1)
        .forEach((line) => {
          expect(line.startsWith(prefix)).toEqual(true);
        });
    });
  });

  it('should keep offsets with multibyte text and CRLF line endings', { retry: 2 }, async () => {
    const output = await processMarkdown(
      `\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
🎉 émoji 中文

\`\`\`mermaid
graph TD;
  A-->B;
\`\`\`
中文 text

\`\`\`mermaid
graph TD;
  A-->B;
\`\`\``.replace(/\n/g, '\r\n'),
    );
    // The inserted blank lines and the SVGs themselves use LF
    expect(output.replace(/<svg[\s\S]*?<\/svg>/g, 'SVG').replace(/\r\n/g, '\n')).toEqual(`SVG

🎉 émoji 中文

SVG

中文 text

SVG`);
  });

  it('should keep tight lists tight', { retry: 2 }, async () => {
    const output = await processMarkdown(`- intro
  \`\`\`mermaid
  graph TD;
    A-->B;
  \`\`\`
- \`\`\`mermaid
  graph TD;
    A-->B;
  \`\`\`
  more
- next
`);
    // Tight list items don't wrap paragraphs in <p>, so diagrams can share them with adjacent text
    expect(output.replace(/<svg[\s\S]*?<\/svg>/g, 'SVG')).toEqual(`- intro
  SVG
- SVG
  more
- next
`);
  });
});
