import * as cheerio from 'cheerio';

export type HtmlTags = { [key: string]: string | string[] };

/**
 * Gather all links from an HTML document's given tags and attributes.
 */
export default (contents: string | Buffer, tags: HtmlTags): string[] => {
  const $ = cheerio.load(contents);

  // For each given tag
  return Object.entries(tags).flatMap(([tag, attributes]) =>
    [attributes].flat().flatMap((attribute) =>
      $(`${tag}[${attribute}][${attribute}!=''][rel!='preconnect']`)
        .map((i, elem) => $(elem).attr(attribute))
        .get(),
    ),
  );
};
