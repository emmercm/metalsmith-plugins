import http from 'http';
import https from 'https';
import Metalsmith from 'metalsmith';
import { pipeline, Readable, Transform } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import { URL } from 'url';
import zlib from 'zlib';

import HostLimiter from './hostLimiter.js';

export interface HttpValidatorOptions {
  timeout: number;
  attempts: number;
  userAgent: string;
  parallelism: number;
  parallelismPerHost: number;
}

/**
 * Only advertise encodings that this Node.js version can decompress (zstd needs v22.15.0+).
 */
const supportsZstd = typeof (zlib as Partial<typeof zlib>).createZstdDecompress === 'function';
const acceptEncoding = ['gzip', 'deflate', 'br', ...(supportsZstd ? ['zstd'] : [])].join(', ');

const DECOMPRESSORS: { [contentEncoding: string]: () => Transform } = {
  gzip: () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
  'x-gzip': () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
  deflate: () => zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
  br: () => zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }),
  ...(supportsZstd ? { zstd: () => zlib.createZstdDecompress() } : {}),
};

/**
 * `sec-ch-ua-platform` values, by the first User-Agent substring that matches.
 */
const PLATFORMS: [string, string][] = [
  ['Android', '"Android"'],
  ['Windows', '"Windows"'],
  ['Macintosh', '"macOS"'],
  ['CrOS', '"Chrome OS"'],
  ['Linux', '"Linux"'],
];

/**
 * Build a browser-like header set for outbound requests, to reduce false-positive
 * 403s from anti-bot defenses. Headers are emitted in the same order and casing as
 * the browser family the User-Agent claims to be, because bot detection compares
 * header order against the User-Agent.
 */
const browserHeaders = (url: URL, userAgent: string): { [key: string]: string } => {
  // Firefox, in its HTTP/1.1 order
  if (/Firefox\/\d+/.test(userAgent) && !/Seamonkey\//.test(userAgent)) {
    return {
      Host: url.host,
      'User-Agent': userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
      'Accept-Encoding': acceptEncoding,
      Connection: 'keep-alive',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      Priority: 'u=0, i',
    };
  }

  // Chromium-based browsers (and the default for anything unrecognized), in their HTTP/1.1 order
  const clientHints: { [key: string]: string } = {};
  const chromeMatch = userAgent.match(/Chrome\/(\d+)/);
  if (chromeMatch) {
    const chromiumVersion = chromeMatch[1];
    const edgeMatch = userAgent.match(/Edg\/(\d+)/);
    const operaMatch = userAgent.match(/OPR\/(\d+)/);
    let brand = `"Google Chrome";v="${chromiumVersion}"`;
    if (edgeMatch) {
      brand = `"Microsoft Edge";v="${edgeMatch[1]}"`;
    } else if (operaMatch) {
      brand = `"Opera";v="${operaMatch[1]}"`;
    }
    clientHints['sec-ch-ua'] = `${brand}, "Chromium";v="${chromiumVersion}", "Not_A Brand";v="24"`;
    clientHints['sec-ch-ua-mobile'] = /Mobile|Android/.test(userAgent) ? '?1' : '?0';
    const platform = PLATFORMS.find(([substring]) => userAgent.includes(substring));
    if (platform) {
      clientHints['sec-ch-ua-platform'] = platform[1];
    }
  }

  return {
    Host: url.host,
    Connection: 'keep-alive',
    ...clientHints,
    'Upgrade-Insecure-Requests': '1',
    'User-Agent': userAgent,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-User': '?1',
    'Sec-Fetch-Dest': 'document',
    'Accept-Encoding': acceptEncoding,
    'Accept-Language': 'en-US,en;q=0.9',
  };
};

/**
 * Status codes that anti-bot defenses commonly use for challenges and blocks.
 */
const CHALLENGE_STATUS_CODES = new Set([403, 429, 503]);

/**
 * How much of a challenge response body to read when looking for a fingerprint.
 */
const CHALLENGE_BODY_LIMIT = 128 * 1024;

/**
 * Read (and decompress) up to `limit` bytes of a response body. A body that fails to
 * download or decompress part way through returns what was read before the failure.
 */
const readBody = async (res: http.IncomingMessage, limit: number): Promise<string> => {
  const decompressor = DECOMPRESSORS[(res.headers['content-encoding'] ?? '').trim().toLowerCase()];
  // pipeline() passes errors from the response on to the decompressor, so reading can't hang
  const stream: Readable = decompressor ? pipeline(res, decompressor(), () => {}) : res;

  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
      length += (chunk as Buffer).length;
      if (length >= limit) {
        break;
      }
    }
  } catch {
    // Use whatever was read
  } finally {
    res.destroy();
  }
  return Buffer.concat(chunks).subarray(0, limit).toString('utf8');
};

const header = (headers: http.IncomingHttpHeaders, name: string): string =>
  String(headers[name] ?? '').toLowerCase();

/**
 * Return the name of the anti-bot defense that produced a response, if its headers
 * alone show that it is a challenge or block rather than a genuine error.
 */
const detectHeaderChallenge = (headers: http.IncomingHttpHeaders): string | undefined => {
  if (header(headers, 'cf-mitigated') === 'challenge') {
    return 'Cloudflare';
  }
  if (header(headers, 'x-vercel-mitigated')) {
    return 'Vercel';
  }
  if (/challenge|captcha/.test(header(headers, 'x-amzn-waf-action'))) {
    return 'AWS WAF';
  }
  if (Object.keys(headers).some((name) => name.startsWith('x-kpsdk-'))) {
    return 'Kasada';
  }
  return undefined;
};

/**
 * Response body fingerprints of anti-bot challenge and block pages. A fingerprint with a
 * `server` only counts when the response's `Server` header matches it, and one with a
 * `statusCode` only counts for that status code.
 */
const BODY_FINGERPRINTS: {
  defense: string;
  body: RegExp;
  server?: string;
  statusCode?: number;
}[] = [
  {
    defense: 'Cloudflare',
    body: /\/cdn-cgi\/challenge-platform\/|<title>Just a moment\.\.\.<\/title>|Attention Required! \| Cloudflare/i,
    server: 'cloudflare',
  },
  { defense: 'DataDome', body: /captcha-delivery\.com/i },
  { defense: 'HUMAN (PerimeterX)', body: /px-captcha|captcha\.px-cdn\.net/i },
  { defense: 'Imperva', body: /_Incapsula_Resource|Incapsula incident ID/i },
  {
    // Every Akamai edge error page links to errors.edgesuite.net (usually HTML-escaped),
    // including genuine outages, so only its "Access Denied" block page counts
    defense: 'Akamai',
    body: /^(?=[\s\S]*<title>\s*Access Denied\s*<\/title>)(?=[\s\S]*errors(?:\.|&#46;|&#x2e;)edgesuite(?:\.|&#46;|&#x2e;)net)/i,
    statusCode: 403,
  },
  { defense: 'Sucuri', body: /Sucuri WebSite Firewall/i },
];

/**
 * Return the name of the anti-bot defense that produced a response, if its body looks
 * like a challenge or block page rather than a genuine error from the origin server.
 */
const detectBodyChallenge = (
  statusCode: number,
  headers: http.IncomingHttpHeaders,
  body: string,
): string | undefined =>
  BODY_FINGERPRINTS.find(
    (fingerprint) =>
      (fingerprint.server === undefined || header(headers, 'server') === fingerprint.server) &&
      (fingerprint.statusCode === undefined || statusCode === fingerprint.statusCode) &&
      fingerprint.body.test(body),
  )?.defense;

/**
 * The longest `Retry-After` to wait for. A server that asks for longer fails the link
 * instead of stalling the build.
 */
const MAX_RETRY_AFTER = 60 * 1000;

interface Failure {
  message: string;
  retryAfterMs?: number;
}

/**
 * Parse a `Retry-After` header, either a number of seconds or an HTTP date, into milliseconds.
 */
const parseRetryAfter = (value: string | undefined): number | undefined => {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  if (/^\d+$/.test(value.trim())) {
    return Number(value.trim()) * 1000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};

const statusFailure = (statusCode: number, headers: http.IncomingHttpHeaders): Failure => ({
  message: `HTTP ${statusCode}`,
  retryAfterMs: parseRetryAfter(headers['retry-after']),
});

/**
 * Make a single GET request to a remote URL.
 */
const requestUrl = async (
  url: URL,
  options: HttpValidatorOptions,
  debug: Metalsmith.Debugger,
): Promise<Failure | undefined> =>
  new Promise<Failure | undefined>((resolve) => {
    const library = url.protocol === 'https:' ? https : http;
    const req = library.request(
      url,
      {
        method: 'GET',
        headers: browserHeaders(url, options.userAgent),
        timeout: options.timeout,
        rejectUnauthorized: false,
      },
      (res) => {
        debug('GET %s (%s)', url.href, res.statusCode);
        const statusCode = res.statusCode ?? 0;

        if (CHALLENGE_STATUS_CODES.has(statusCode)) {
          // Anti-bot challenges aren't dead links
          const ignoreChallenge = (defense: string) => {
            debug('ignoring HTTP %s from %s challenge: %s', statusCode, defense, url.href);
            resolve(undefined);
          };

          const headerDefense = detectHeaderChallenge(res.headers);
          if (headerDefense) {
            res.destroy();
            ignoreChallenge(headerDefense);
            return;
          }

          // Some challenges can only be identified by their body
          readBody(res, CHALLENGE_BODY_LIMIT)
            .then((body) => {
              const bodyDefense = detectBodyChallenge(statusCode, res.headers, body);
              if (bodyDefense) {
                ignoreChallenge(bodyDefense);
              } else {
                resolve(statusFailure(statusCode, res.headers));
              }
            })
            .catch(() => {
              resolve(statusFailure(statusCode, res.headers));
            });
          return;
        }

        // Discard the response body — only the status code matters here.
        res.resume();

        if (statusCode >= 400 && statusCode <= 599) {
          resolve(statusFailure(statusCode, res.headers));
        } else {
          resolve(undefined);
        }
      },
    );

    req.on('error', (err) => {
      debug.error('failed to GET URL "%s": %s', url.href, err);
      resolve({ message: err.message });
    });

    req.on('timeout', () => {
      debug.error('failed to GET URL "%s": timeout', url.href);
      req.destroy(); // cause an error
    });

    req.end();
  });

interface CheckState {
  hostLimiter: HostLimiter;
  /**
   * When each host's `Retry-After` ends.
   */
  hostRetryAt: Map<string, number>;
}

/**
 * Check a remote URL, with retries.
 */
const checkUrl = async (
  url: URL,
  options: HttpValidatorOptions,
  debug: Metalsmith.Debugger,
  { hostLimiter, hostRetryAt }: CheckState,
): Promise<string | undefined> => {
  const maxAttempts = Math.max(1, options.attempts);
  for (let attempt = 1; ; attempt += 1) {
    debug('checking URL: %s, attempt %i', url.href, attempt);
    const failure = await hostLimiter.run(url.host, async () => {
      // A `Retry-After` applies to the whole host, so wait it out while holding the host's
      // slot, which also holds back every other request to that host
      const pause = (hostRetryAt.get(url.host) ?? 0) - Date.now();
      if (pause > 0) {
        await sleep(pause);
      }
      const result = await requestUrl(url, options, debug);
      if (result?.retryAfterMs !== undefined && result.retryAfterMs <= MAX_RETRY_AFTER) {
        hostRetryAt.set(
          url.host,
          Math.max(hostRetryAt.get(url.host) ?? 0, Date.now() + result.retryAfterMs),
        );
      }
      return result;
    });
    if (!failure) {
      return undefined;
    }

    // DNS lookup timeouts never reached the server, so they get extra attempts
    const attemptsLeft =
      (failure.message.includes('EAI_AGAIN') ? maxAttempts + 3 : maxAttempts) - attempt;
    if (attemptsLeft <= 0) {
      return failure.message;
    }
    if (failure.retryAfterMs !== undefined && failure.retryAfterMs > MAX_RETRY_AFTER) {
      debug('not retrying URL: %s, Retry-After is %i ms', url.href, failure.retryAfterMs);
      return failure.message;
    }

    // Back off without holding a host slot
    await sleep(Math.min(1000, 100 * 2 ** attempt));
  }
};

/**
 * Create a validator for remote HTTP and HTTPS URLs. Each validator has its own limits
 * and its own record of checked URLs, so that each URL is only ever requested once, no
 * matter how many files link to it.
 */
export default (
  options: HttpValidatorOptions,
  debug: Metalsmith.Debugger,
): ((link: string) => Promise<string | undefined>) => {
  const state: CheckState = {
    hostLimiter: new HostLimiter(options.parallelismPerHost, options.parallelism),
    hostRetryAt: new Map(),
  };
  const checks = new Map<string, Promise<string | undefined>>();

  return async (link) => {
    // Normalize the URL so different spellings of the same request share one check. Parsing
    // lowercases the scheme and host, adds the root path, and drops default ports; fragments
    // are never sent to the server, so they're dropped too.
    const url = new URL(link);
    url.hash = '';

    // There must be no `await` between reading and writing the map, so that concurrent
    // callers always see each other's in-flight check
    let result = checks.get(url.href);
    if (!result) {
      result = checkUrl(url, options, debug, state);
      checks.set(url.href, result);
    }
    return result;
  };
};
