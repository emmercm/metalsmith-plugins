import { renderMermaid } from '@mermaid-js/mermaid-cli';
import async from 'async';
import deepmerge from 'deepmerge';
import { readFileSync } from 'fs';
import type { Code, List, Parent, RootContent } from 'mdast';
import { MermaidConfig } from 'mermaid';
import Metalsmith from 'metalsmith';
import { createRequire } from 'module';
import path from 'path';
import puppeteer, { Browser } from 'puppeteer';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { pathToFileURL } from 'url';

export interface Options {
  markdown?: string;
  mermaid?: MermaidConfig;
  iconPacks?: string[];
  iconPacksNamesAndUrls?: Record<string, string>;
}

type IconPacks = Record<string, URL>;

const CONSISTENT_CSS = '.mermaid{line-height:1.2;}';

const mermaidToSvg = async (
  browser: Browser,
  mermaidData: string,
  mermaidOptions: MermaidConfig,
  iconPacks: IconPacks,
) => {
  const mermaidOutput = await renderMermaid(browser, mermaidData, 'svg', {
    mermaidConfig: mermaidOptions,
    myCSS: CONSISTENT_CSS,
    iconPacks,
  });
  const svgData = Buffer.from(mermaidOutput.data).toString();

  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
  await page.setContent(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"></head><body>${svgData}</body></html>`,
  );

  /* istanbul ignore next */
  return page.$eval(
    'svg',
    (svgElem, css) => {
      /* global document */

      // Remove HTML elements that cause problems if their contents are empty
      document.querySelectorAll('title, desc').forEach((elem) => {
        if (!elem.textContent || elem.textContent.trim() === '') {
          elem.remove();
        }
      });

      svgElem.setAttribute('class', 'mermaid');

      // Keep a consistent line height
      const svgStyle = svgElem.querySelector('style');
      if (svgStyle) {
        svgStyle.textContent += css;
      }

      // Remove attributes that restrict size
      svgElem.removeAttribute('style');
      svgElem.removeAttribute('width');
      svgElem.removeAttribute('height');

      return svgElem.outerHTML.replace(/<br>/gi, '<br/>');
    },
    CONSISTENT_CSS,
  );
};

/**
 * Replace each code block that `render` returns HTML for, in the original source, so the rest of
 * the Markdown is left exactly as written (re-stringifying the whole file would reformat syntax
 * remark doesn't know, e.g. GFM and templates).
 */
const replaceCodeBlocks = async (
  contents: string,
  render: (node: Code) => Promise<string> | undefined,
): Promise<string> => {
  const tree = unified().use(remarkParse).parse(contents);

  const parents = new Map<unknown, Parent>();
  // Inside a tight list item the SVG can share a paragraph with adjacent text, because tight list
  // items don't wrap paragraphs in <p>, while a blank line would loosen the whole list
  const joinsParagraph = (node: Code, sibling: RootContent | undefined): boolean => {
    const listItem = parents.get(node);
    const list = parents.get(listItem) as List | undefined;
    return (
      sibling?.type === 'paragraph' &&
      listItem?.type === 'listItem' &&
      list !== undefined &&
      !list.spread &&
      !list.children.some((item) => item.spread)
    );
  };
  // Whether the line after `node` starts another item of a list that `node` is inside
  const followedBySiblingListItem = (node: Code): boolean => {
    let child: unknown = node;
    for (let parent = parents.get(child); parent; parent = parents.get(child)) {
      const index = parent.children.indexOf(child as RootContent);
      if (index < parent.children.length - 1) {
        return (child as RootContent).type === 'listItem';
      }
      child = parent;
    }
    return false;
  };

  const blocks: {
    start: number;
    end: number;
    html: Promise<string>;
    separateBefore: boolean;
    separateAfter: boolean;
  }[] = [];
  visit(tree, (node, index, parent) => {
    if (parent) {
      parents.set(node, parent);
    }
    if (node.type !== 'code' || index === undefined || !parent) {
      return;
    }
    // `position` is optional in the unist types, but always set on parsed nodes
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      return;
    }
    const html = render(node);
    if (html) {
      blocks.push({
        start,
        end,
        html,
        // Unlike a code fence, HTML can't interrupt a paragraph, and the text right after it
        // would join it, so it needs blank lines to separate it from adjacent content
        separateBefore: index > 0 && !joinsParagraph(node, parent.children[index - 1]),
        separateAfter:
          !followedBySiblingListItem(node) && !joinsParagraph(node, parent.children[index + 1]),
      });
    }
  });
  const htmls = await Promise.all(blocks.map((block) => block.html));

  let result = contents;
  // Replace back-to-front so the offsets of the blocks still to be replaced stay valid
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const { start, end, separateBefore, separateAfter } = blocks[i];

    // Continue any container (list item, blockquote) the code block is in, e.g. `> - ` → `>   `
    const lineStart = contents.lastIndexOf('\n', start - 1) + 1;
    const linePrefix = contents.slice(lineStart, start);
    const prefix = linePrefix.replace(/[^>\s]/g, ' ');
    const html = htmls[i].replace(/\n/g, `\n${prefix}`);

    // Blank lines stay in the same container, e.g. `>` in a blockquote
    const blankLine = prefix.trimEnd();
    const hasContent = (line: string): boolean => /[^>\s]/.test(line);
    const previousLine = contents.slice(contents.lastIndexOf('\n', lineStart - 2) + 1, lineStart);
    const nextLineStart = contents.indexOf('\n', end) + 1;
    const nextLineEnd = contents.indexOf('\n', nextLineStart);
    const nextLine = contents.slice(nextLineStart, nextLineEnd === -1 ? undefined : nextLineEnd);
    const blankBefore = separateBefore && hasContent(previousLine);
    const blankAfter = separateAfter && nextLineStart > 0 && hasContent(nextLine);

    result =
      result.slice(0, lineStart) +
      (blankBefore ? `${blankLine}\n` : '') +
      linePrefix +
      html +
      (blankAfter ? `\n${blankLine}` : '') +
      result.slice(end);
  }
  return result;
};

const renderDiagram =
  (
    browser: Browser,
    mermaidOptions: MermaidConfig,
    iconPacks: IconPacks,
    debug: Metalsmith.Debugger,
  ) =>
  (node: Code): Promise<string> | undefined => {
    if ((node.lang || '').toLowerCase() !== 'mermaid') {
      return undefined;
    }

    debug('rendering %s beginning with: %s', node.lang, node.value.slice(0, 100));
    return mermaidToSvg(browser, node.value, mermaidOptions, iconPacks);
  };

/**
 * Resolve Iconify icon pack npm packages (e.g. `@iconify-json/logos`) from the Metalsmith
 * project's directory, the same way `@mermaid-js/mermaid-cli`'s `--iconPacks` option does.
 */
const resolveIconPackages = (directory: string, packageNames: string[]): IconPacks => {
  const require = createRequire(path.join(directory, 'package.json'));
  return packageNames.reduce((iconPacks, packageName) => {
    const specifier = `${packageName}/icons.json`;

    let iconPackPath: string;
    try {
      iconPackPath = require.resolve(specifier);
    } catch {
      throw new Error(
        `Could not find icon pack ${JSON.stringify(specifier)}. Have you installed it with 'npm install ${packageName}'?`,
      );
    }

    let iconPackJson: unknown;
    try {
      iconPackJson = JSON.parse(readFileSync(iconPackPath).toString());
    } catch {
      throw new Error(`Failed to read icon pack JSON from ${JSON.stringify(iconPackPath)}.`);
    }
    if (
      !iconPackJson ||
      typeof iconPackJson !== 'object' ||
      !('prefix' in iconPackJson) ||
      typeof iconPackJson.prefix !== 'string'
    ) {
      throw new Error(
        `Invalid icon pack JSON from ${JSON.stringify(iconPackPath)}. Missing or invalid "prefix" property.`,
      );
    }

    return { ...iconPacks, [iconPackJson.prefix]: pathToFileURL(iconPackPath) };
  }, {} as IconPacks);
};

const resolveIconPackUrls = (namesAndUrls: Record<string, string>): IconPacks =>
  Object.entries(namesAndUrls).reduce((iconPacks, [name, url]) => {
    let iconPackUrl: URL;
    try {
      iconPackUrl = new URL(url);
    } catch {
      throw new Error(
        `Failed to parse a valid URL for icon pack ${JSON.stringify(name)}: ${JSON.stringify(url)}`,
      );
    }
    return { ...iconPacks, [name]: iconPackUrl };
  }, {} as IconPacks);

export default (options: Options = {}): Metalsmith.Plugin => {
  const defaultedOptions = deepmerge(
    {
      markdown: '**/*.md',
      mermaid: {
        theme: 'neutral',
        er: {
          diagramPadding: 10,
        },
        flowchart: {
          diagramPadding: 10,
        },
        sequence: {
          diagramMarginX: 10,
          diagramMarginY: 10,
        },
        gantt: {},
      },
      iconPacks: [],
      iconPacksNamesAndUrls: {},
    } satisfies Options,
    options || {},
  );

  return async (files, metalsmith, done) => {
    const debug = metalsmith.debug('metalsmith-mermaid');
    debug('running with options: %O', defaultedOptions);

    let iconPacks: IconPacks;
    try {
      iconPacks = {
        ...resolveIconPackages(metalsmith.directory(), defaultedOptions.iconPacks),
        ...resolveIconPackUrls(defaultedOptions.iconPacksNamesAndUrls),
      };
    } catch (err) {
      done(err as Error);
      return;
    }
    debug('using icon packs: %O', iconPacks);

    const browser = await puppeteer.launch();

    const render = renderDiagram(browser, defaultedOptions.mermaid, iconPacks, debug);

    const markdownFiles = metalsmith.match(defaultedOptions.markdown, Object.keys(files));
    async.eachLimit(
      markdownFiles,
      1,
      async.asyncify(async (filename: string) => {
        const file = files[filename];
        file.contents = Buffer.from(await replaceCodeBlocks(file.contents.toString(), render));
      }),
      async (err) => {
        await browser.close();
        done(err ?? undefined);
      },
    );

    // TODO: html files?
  };
};
