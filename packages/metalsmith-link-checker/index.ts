import deepmerge from 'deepmerge';
import Metalsmith from 'metalsmith';
import path from 'path';
import userAgents from 'top-user-agents';
import { URL } from 'url';

import htmlLinks, { HtmlTags } from './src/htmlLinks.js';
import createUrlValidator from './src/httpValidator.js';
import markdownLinks from './src/markdownLinks.js';

export interface Options {
  html?: false | null | HtmlOptions;
  markdown?: false | null | MarkdownOptions;
  ignore?: string[] | RegExp[];
  timeout?: number;
  attempts?: number;
  userAgent?: string;
  parallelism?: number;
  parallelismPerHost?: number;
}

export interface HtmlOptions {
  pattern?: string | false | null;
  tags?: HtmlTags;
}

export interface MarkdownOptions {
  pattern?: string | false | null;
  checkFrontmatter?: boolean;
}

interface FilenameAndLink {
  filename: string;
  link: string;
  // The file that a link to a folder points to, e.g. `index.html`
  directoryIndex: string;
}

interface FilenameAndLinkWithResult extends FilenameAndLink {
  result?: string;
}

type Validator = (link: string) => string | undefined | Promise<string | undefined>;

/**
 * Return a fake user agent.
 */
const userAgent = userAgents[0];

/**
 * A lenient WHATWG version of url.parse().
 */
const urlParse = (input: string): URL | undefined => {
  try {
    return new URL(input);
  } catch {
    return undefined;
  }
};

/**
 * Resolve a file type's glob pattern. A falsy `section` or `section.pattern` disables checking
 * that file type, and an undefined one uses the default.
 */
const resolvePattern = (
  section: Options['html'] | Options['markdown'],
  defaultPattern: string,
): string | undefined => {
  if (section === undefined) {
    return defaultPattern;
  }
  if (!section) {
    return undefined;
  }
  if (section.pattern === undefined) {
    return defaultPattern;
  }
  return section.pattern || undefined;
};

/**
 * Deeply remove `undefined` and `null` values from plain objects, because deepmerge copies
 * them over the defaults.
 */
const withoutNullish = <T>(value: T): T => {
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => child !== undefined && child !== null)
      .map(([key, child]) => [key, withoutNullish(child)]),
  ) as T;
};

/**
 * Gather all links from all files that match a pattern, using a format-specific extractor.
 */
const gatherLinks = (
  metalsmith: Metalsmith,
  files: Metalsmith.Files,
  pattern: string | undefined,
  directoryIndex: string,
  extract: (contents: Buffer) => string[],
): FilenameAndLink[] =>
  // An undefined pattern means this file type is disabled
  (pattern === undefined ? [] : metalsmith.match(pattern, Object.keys(files))).flatMap(
    (filename) => {
      const normalizedFilename = filename.replace(/[/\\]/g, '/');
      return extract(files[filename].contents).map(
        (link) =>
          ({ filename: normalizedFilename, link, directoryIndex }) satisfies FilenameAndLink,
      );
    },
  );

/**
 * Validate a FaceTime link.
 */
const validFacetime = (link: string) => {
  // https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/FacetimeLinks/FacetimeLinks.html
  if (link === 'facetime:') {
    return undefined;
  }
  if (link.indexOf('@') === -1 && !link.match(/[0-9]/)) {
    return 'invalid';
  }
  if (link.indexOf('@') !== -1) {
    if (!link.match(/^facetime:[^@]+@.+$/)) {
      return 'invalid email address';
    }
  } else {
    if (link.indexOf(' ') !== -1) {
      return 'contains a space';
    }
    if (!link.match(/^facetime:[0-9.+-]+$/)) {
      return 'invalid phone number';
    }
  }
  return undefined;
};

/**
 * Validate a mailto: link.
 */
const validMailto = (link: string) => {
  // https://www.w3docs.com/snippets/html/how-to-create-mailto-links.html
  if (!link.match(/^mailto:[^@]+/)) {
    return 'invalid local-part';
  }
  if (!link.match(/^mailto:[^@]+@[^?]+/)) {
    return 'invalid domain';
  }
  if (
    !link.match(
      /^mailto:[^@]+@[^?]+(\?(subject|cc|bcc|body)=[^&]+(&(subject|cc|bcc|body)=[^&]+)?)?$/,
    )
  ) {
    return 'invalid query params';
  }
  return undefined;
};

/**
 * Validate a sms: link.
 */
const validSms = (link: string) => {
  // https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/SMSLinks/SMSLinks.html
  if (!link.replace(/ /g, '').match(/^sms:([0-9.+-]+)?$/)) {
    return 'invalid';
  }
  if (link.indexOf(' ') !== -1) {
    return 'contains a space';
  }
  return undefined;
};

/**
 * Validate a tel: link.
 */
const validTel = (link: string) => {
  // https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/PhoneLinks/PhoneLinks.html#//apple_ref/doc/uid/TP40007899-CH6-SW1
  if (!link.replace(/ /g, '').match(/^tel:([0-9.+-]+)?$/)) {
    return 'invalid';
  }
  if (link.indexOf(' ') !== -1) {
    return 'contains a space';
  }
  return undefined;
};

/**
 * Decode a percent-encoded link, or return undefined if it isn't validly encoded.
 */
const decodeLink = (link: string): string | undefined => {
  try {
    return decodeURIComponent(link);
  } catch {
    return undefined;
  }
};

/**
 * Return if a `dest` link from a `src` file is valid or not.
 */
const validLocal = (
  files: { [key: string]: unknown },
  src: string,
  dest: string,
  directoryIndex: string,
) => {
  // TODO: anchor validation
  // Strip trailing anchor link
  const destNormalized = dest.replace(/#.*$/, '');

  // Reference to self is always valid
  if (destNormalized === '' || destNormalized === '.' || destNormalized === './') {
    return true;
  }

  // Links are often percent-encoded (e.g. spaces as `%20`), but files might not be
  const destDecoded = decodeLink(destNormalized);
  return (
    existsLocal(files, src, destNormalized, directoryIndex) ||
    (destDecoded !== undefined && existsLocal(files, src, destDecoded, directoryIndex))
  );
};

/**
 * Return if a `dest` path from a `src` file exists or not.
 */
const existsLocal = (
  files: { [key: string]: unknown },
  src: string,
  destNormalized: string,
  directoryIndex: string,
) => {
  // Root-relative links (e.g. `/about.html`) are relative to the build root, not the linking file
  if (destNormalized.startsWith('/')) {
    const rootPath = destNormalized.replace(/^\/+/, '');
    return (
      (rootPath !== '' && rootPath in files) ||
      path.join(rootPath, directoryIndex).replace(/[/\\]/g, '/') in files
    );
  }

  const linkPath = path.join(path.dirname(src), destNormalized).replace(/[/\\]/g, '/');
  // Reference to self is always valid
  if (linkPath === '' || linkPath === '.' || linkPath === './') {
    return true;
  }

  return linkPath in files || path.join(linkPath, directoryIndex).replace(/[/\\]/g, '/') in files;
};

/**
 * Plugin entrypoint.
 */
export default (options: Options = {}): Metalsmith.Plugin => {
  // `html` and `markdown` can be falsy, so they're resolved separately from the other options
  const { html, markdown, ...otherOptions }: Options = options ?? {};
  const defaultedOptions = {
    ...deepmerge<Required<Omit<Options, 'html' | 'markdown' | 'ignore'>>, typeof otherOptions>(
      {
        timeout: 10 * 1000,
        attempts: 3,
        userAgent,
        parallelism: 100,
        parallelismPerHost: 2,
      },
      withoutNullish(otherOptions),
    ),
    html: {
      pattern: resolvePattern(html, '**/*.html'),
      // Custom tags are added to the defaults, even if HTML files aren't checked, because they're
      // also used for raw HTML in markdown files
      tags: deepmerge(
        {
          a: 'href',
          img: ['src', 'data-src'],
          link: 'href',
          script: 'src',
        } satisfies HtmlTags,
        withoutNullish((html && html.tags) || {}),
      ),
    },
    markdown: {
      pattern: resolvePattern(markdown, '**/*.md'),
      checkFrontmatter: (markdown && markdown.checkFrontmatter) || false,
    },
  };

  return (files, metalsmith, done) => {
    const debug = metalsmith.debug('metalsmith-link-checker');
    debug('running with options: %O', defaultedOptions);

    // Every build gets its own validators, so that nothing is shared between builds
    const validUrl = createUrlValidator(defaultedOptions, debug);
    const protocolValidators: { [key: string]: Validator } = {
      'facetime:': validFacetime,
      'facetime-audio:': validFacetime,
      'http:': validUrl,
      'https:': validUrl,
      'mailto:': validMailto,
      'sms:': validSms,
      'tel:': validTel,
    };

    const normalizedFilenames = Object.keys(files).reduce(
      (reducer, filename) => {
        reducer[filename.replace(/[/\\]/g, '/')] = true;
        return reducer;
      },
      {} as { [key: string]: boolean },
    );

    // Gather a list of filename + link combinations, and remove ignored links
    const ignore = (defaultedOptions.ignore ?? []).map((pattern) => new RegExp(pattern));
    const seen = new Set<string>();
    const filenamesAndLinks = [
      ...gatherLinks(metalsmith, files, defaultedOptions.html.pattern, 'index.html', (contents) =>
        htmlLinks(contents, defaultedOptions.html.tags),
      ),
      ...gatherLinks(metalsmith, files, defaultedOptions.markdown.pattern, 'index.md', (contents) =>
        markdownLinks(
          contents,
          defaultedOptions.html.tags,
          defaultedOptions.markdown.checkFrontmatter,
        ),
      ),
      // TODO: CSS files
      // TODO: manifest files
    ]
      // Filter this out if this a duplicate of an item earlier in the array
      .filter(({ filename, link }) => {
        const key = `${filename}\0${link}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      // Filter this out if any ignore regex matches
      .filter((filenameAndLink) => {
        const comparator = (re: RegExp) => re.test(filenameAndLink.link);
        return !ignore.some(comparator);
      });

    // For each link, find the files it is broken for
    // Start every check at once: network requests are limited by the URL validator, which
    // enforces both `parallelism` and `parallelismPerHost`, and everything else is local
    Promise.all(
      filenamesAndLinks.map(async (filenameAndLink): Promise<FilenameAndLinkWithResult> => {
        const { filename, link, directoryIndex } = filenameAndLink;

        // Validate links with a protocol (remote links)
        const linkUrl = urlParse(link);
        if (linkUrl && linkUrl.protocol) {
          if (protocolValidators[linkUrl.protocol] !== undefined) {
            const result = await protocolValidators[linkUrl.protocol](link);
            return { ...filenameAndLink, result };
          }

          // Assume all unknown protocols are valid
          return { ...filenameAndLink, result: undefined };
        }

        // Validate local files
        return {
          ...filenameAndLink,
          result: validLocal(normalizedFilenames, filename, link, directoryIndex)
            ? undefined
            : 'not found',
        };
      }),
    ).then((results) => {
      const filenamesToLinkErrors = results
        .filter((filenameAndLink) => filenameAndLink.result)
        .reduce(
          (obj, filenameAndLink) => {
            if (!obj[filenameAndLink.filename]) {
              obj[filenameAndLink.filename] = [];
            }
            obj[filenameAndLink.filename].push(
              `${filenameAndLink.link} (${filenameAndLink.result})`,
            );
            return obj;
          },
          {} as { [key: string]: string[] },
        );

      // Return a pretty formatted error if there are bad links
      if (Object.keys(filenamesToLinkErrors).length) {
        const message = Object.keys(filenamesToLinkErrors)
          .sort()
          .map((filename) => {
            const output = filenamesToLinkErrors[filename]
              .sort()
              .map((linkError) => `  ${linkError}`)
              .join('\n');
            return `${filename}:\n${output}`;
          })
          .join('\n\n');
        done(new Error(`Broken links found:\n\n${message}`));
        return;
      }

      done();
    }, done);
  };
};
