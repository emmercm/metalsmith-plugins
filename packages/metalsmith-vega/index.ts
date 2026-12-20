import async from 'async';
import deepmerge from 'deepmerge';
import type { Code } from 'mdast';
import Metalsmith from 'metalsmith';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { Config as VegaConfig, parse as vegaParse, Spec as VegaSpec, View as VegaView } from 'vega';
import { compile as vegaLiteCompile, Config as VegaLiteConfig, TopLevelSpec } from 'vega-lite';
import { CompileOptions } from 'vega-lite/types_unstable/compile/compile.js';
import { LayoutSizeMixins } from 'vega-lite/types_unstable/spec/index.js';
import xml2js from 'xml2js';

export interface Options {
  markdown?: string;
  vegaLite?: VegaLiteConfig;
  vega?: VegaConfig & LayoutSizeMixins;
}

const vegaToSvg = async (vegaBody: VegaSpec, vegaOptions: VegaConfig = {}) => {
  const view = new VegaView(vegaParse(vegaBody, vegaOptions), {
    renderer: 'none',
  });
  const svg = await view.toSVG();

  const xml: { svg: { $: { class?: string } } } = await new Promise((resolve, reject) => {
    xml2js.parseString(svg, (err, result) => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    });
  });
  xml.svg.$.class = `vega ${xml.svg.$.class || ''}`.trim();

  return new xml2js.Builder({
    renderOpts: {
      pretty: false,
    },
  }).buildObject(xml);
};

const parseJson = <T>(value: string): T => {
  try {
    return JSON.parse(value) as T;
  } catch (e) {
    throw new Error(`Failed to JSON parse '${value.replace(/\n +/g, '').trim()}' : ${e}`);
  }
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

  const blocks: { start: number; end: number; html: Promise<string> }[] = [];
  visit(tree, 'code', (node) => {
    // `position` is optional in the unist types, but always set on parsed nodes
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      return;
    }
    const html = render(node);
    if (html) {
      blocks.push({ start, end, html });
    }
  });
  const htmls = await Promise.all(blocks.map((block) => block.html));

  let result = contents;
  // Replace back-to-front so the offsets of the blocks still to be replaced stay valid
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const { start, end } = blocks[i];

    // Continue any container (list item, blockquote) the code block is in, e.g. `> - ` → `>   `
    const lineStart = contents.lastIndexOf('\n', start - 1) + 1;
    const prefix = contents.slice(lineStart, start).replace(/[^>\s]/g, ' ');

    const html = htmls[i].replace(/\n/g, `\n${prefix}`);
    result = result.slice(0, start) + html + result.slice(end);
  }
  return result;
};

const renderVega =
  (vegaLiteOptions: CompileOptions, vegaOptions: VegaConfig, debug: Metalsmith.Debugger) =>
  (node: Code): Promise<string> | undefined => {
    if (!node.value) {
      return undefined;
    }

    const lang = (node.lang || '').toLowerCase();
    if (lang === 'vega-lite') {
      debug('rendering %s beginning with: %s', node.lang, node.value.slice(0, 100));
      return vegaToSvg(vegaLiteCompile(parseJson<TopLevelSpec>(node.value), vegaLiteOptions).spec);
    }
    if (lang === 'vega') {
      debug('rendering %s beginning with: %s', node.lang, node.value.slice(0, 100));
      return vegaToSvg(parseJson<VegaSpec>(node.value), vegaOptions);
    }
    return undefined;
  };

export default (options: Options = {}): Metalsmith.Plugin => {
  const defaultedOptions = deepmerge(
    {
      markdown: '**/*.md',
      vega: {
        // ----- general consistency -----
        padding: 1,

        // ----- make vega consistent with vega-lite -----
        // the default size is 0x0 plus padding, so provide a default
        width: 200,
        height: 200,
        // default the background color, other default colors assume a light background
        background: 'white',
      },
    } satisfies Options,
    options || {},
  );

  return (files, metalsmith, done) => {
    const debug = metalsmith.debug('metalsmith-vega');
    debug('running with options: %O', defaultedOptions);

    const render = renderVega(
      {
        config: defaultedOptions.vegaLite || {
          // vega's top-level options are "view" options, but vega-lite is inconsistent about
          // whether those options belong at the top-level or under the 'view' key. Examples:
          // background, padding, autosize, config, usermeta
          ...defaultedOptions.vega,
          // "Correctly" use vega's top-level view options for 'view'
          view: defaultedOptions.vega,
        },
      },
      defaultedOptions.vega,
      debug,
    );

    const markdownFiles = metalsmith.match(defaultedOptions.markdown, Object.keys(files));

    async.each(
      markdownFiles,
      async.asyncify(async (filename: string) => {
        const file = files[filename];
        file.contents = Buffer.from(await replaceCodeBlocks(file.contents.toString(), render));
      }),
      (err) => {
        done(err ?? undefined);
      },
    );

    // TODO: html files?
  };
};
