import remarkFrontmatter from 'remark-frontmatter';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';

import htmlLinks, { HtmlTags } from './htmlLinks.js';

// Front matter becomes its own node, which is never searched for links
const parserWithoutFrontmatter = unified().use(remarkParse).use(remarkFrontmatter);
// Front matter is parsed as markdown, the same as the rest of the document
const parserWithFrontmatter = unified().use(remarkParse);

/**
 * Gather all links from a markdown document, including links in raw HTML.
 */
export default (
  contents: string | Buffer,
  htmlTags: HtmlTags,
  checkFrontmatter = false,
): string[] => {
  const parser = checkFrontmatter ? parserWithFrontmatter : parserWithoutFrontmatter;
  const tree = parser.parse(contents.toString());

  const links: string[] = [];
  visit(tree, (node) => {
    switch (node.type) {
      case 'link':
      case 'image':
      case 'definition':
        if (node.url.trim() !== '') {
          links.push(node.url);
        }
        break;
      case 'html':
        links.push(...htmlLinks(node.value, htmlTags));
        break;
    }
  });

  return links;
};
