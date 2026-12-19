import http from 'http';
import https from 'https';
import Metalsmith from 'metalsmith';
import { URL } from 'url';
import zlib from 'zlib';

import type { Options } from '../index.js';
import HostLimiter from './hostLimiter.js';

/**
 * Only advertise encodings that this Node.js version can decompress (zstd needs v22.15.0+).
 */
const supportsZstd = typeof (zlib as Partial<typeof zlib>).createZstdDecompress === 'function';
const acceptEncoding = ['gzip', 'deflate', 'br', ...(supportsZstd ? ['zstd'] : [])].join(', ');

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
    if (userAgent.includes('Android')) {
      clientHints['sec-ch-ua-platform'] = '"Android"';
    } else if (userAgent.includes('Windows')) {
      clientHints['sec-ch-ua-platform'] = '"Windows"';
    } else if (userAgent.includes('Macintosh')) {
      clientHints['sec-ch-ua-platform'] = '"macOS"';
    } else if (userAgent.includes('CrOS')) {
      clientHints['sec-ch-ua-platform'] = '"Chrome OS"';
    } else if (userAgent.includes('Linux')) {
      clientHints['sec-ch-ua-platform'] = '"Linux"';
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
 * Read (and decompress) up to `limit` bytes of a response body.
 */
const readBody = async (res: http.IncomingMessage, limit: number): Promise<string> =>
  new Promise((resolve) => {
    const flush = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
    let stream: NodeJS.ReadableStream = res;
    switch ((res.headers['content-encoding'] ?? '').trim().toLowerCase()) {
      case 'gzip':
      case 'x-gzip':
        stream = res.pipe(zlib.createGunzip(flush));
        break;
      case 'deflate':
        stream = res.pipe(zlib.createInflate(flush));
        break;
      case 'br':
        stream = res.pipe(
          zlib.createBrotliDecompress({
            finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
          }),
        );
        break;
      case 'zstd':
        if (supportsZstd) {
          stream = res.pipe(zlib.createZstdDecompress());
        }
        break;
    }

    const chunks: Buffer[] = [];
    let length = 0;
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      res.destroy();
      resolve(Buffer.concat(chunks).subarray(0, limit).toString('utf8'));
    };

    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= limit) {
        finish();
      }
    });
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
    res.on('error', finish);
  });

/**
 * Return the name of the anti-bot defense that produced a response, if it looks like
 * a challenge or block page rather than a genuine error from the origin server.
 */
const detectChallenge = (headers: http.IncomingHttpHeaders, body: string): string | undefined => {
  const header = (name: string) => {
    const value = headers[name];
    return (Array.isArray(value) ? value.join(', ') : (value ?? '')).toLowerCase();
  };

  if (header('cf-mitigated') === 'challenge') {
    return 'Cloudflare';
  }
  if (header('x-vercel-mitigated')) {
    return 'Vercel';
  }
  if (/challenge|captcha/.test(header('x-amzn-waf-action'))) {
    return 'AWS WAF';
  }
  if (Object.keys(headers).some((name) => name.startsWith('x-kpsdk-'))) {
    return 'Kasada';
  }

  if (
    header('server') === 'cloudflare' &&
    /\/cdn-cgi\/challenge-platform\/|<title>Just a moment\.\.\.<\/title>|Attention Required! \| Cloudflare|id="cf-error-details"/i.test(
      body,
    )
  ) {
    return 'Cloudflare';
  }
  if (/captcha-delivery\.com/i.test(body)) {
    return 'DataDome';
  }
  if (/px-captcha|captcha\.px-cdn\.net/i.test(body)) {
    return 'HUMAN (PerimeterX)';
  }
  if (/_Incapsula_Resource|Incapsula incident ID/i.test(body)) {
    return 'Imperva';
  }
  if (/errors\.edgesuite\.net/i.test(body)) {
    return 'Akamai';
  }
  if (/Sucuri WebSite Firewall/i.test(body)) {
    return 'Sucuri';
  }
  return undefined;
};

/**
 * Make a single GET request to a remote URL.
 */
const requestUrl = async (
  link: string,
  options: Options,
  debug: Metalsmith.Debugger,
): Promise<string | undefined> =>
  new Promise<string | undefined>((resolve) => {
    const url = new URL(link);
    const library = url.protocol === 'https:' ? https : http;
    const req = library.request(
      url,
      {
        method: 'GET',
        headers: browserHeaders(url, options.userAgent ?? ''),
        timeout: options.timeout,
        rejectUnauthorized: false,
      },
      (res) => {
        debug('GET %s (%s)', link, res.statusCode);
        const statusCode = res.statusCode ?? 0;

        if (CHALLENGE_STATUS_CODES.has(statusCode)) {
          // Anti-bot challenges aren't dead links, but they need the body to identify
          readBody(res, CHALLENGE_BODY_LIMIT)
            .then((body) => {
              const defense = detectChallenge(res.headers, body);
              if (defense) {
                debug('ignoring HTTP %s from %s challenge: %s', statusCode, defense, link);
                resolve(undefined);
              } else {
                resolve(`HTTP ${statusCode}`);
              }
            })
            .catch(() => {
              resolve(`HTTP ${statusCode}`);
            });
          return;
        }

        // Discard the response body — only the status code matters here.
        res.resume();

        if (statusCode >= 400 && statusCode <= 599) {
          resolve(`HTTP ${statusCode}`);
        } else {
          resolve(undefined);
        }
      },
    );

    req.on('error', (err) => {
      debug.error('failed to GET URL "%s": %s', link, err);
      resolve(err.message);
    });

    req.on('timeout', () => {
      debug.error('failed to GET URL "%s": timeout', link);
      req.destroy(); // cause an error
    });

    req.end();
  });

/**
 * Check a remote URL, with retries.
 */
const checkUrl = async (
  link: string,
  options: Options,
  debug: Metalsmith.Debugger,
  hostLimiter: HostLimiter,
): Promise<string | undefined> => {
  const host = new URL(link).host;
  const maxAttempts = Math.max(1, options.attempts ?? 3);
  for (let attempt = 1; ; attempt += 1) {
    debug('checking URL: %s, attempt %i', link, attempt);
    const errorMessage = await hostLimiter.run(host, async () => requestUrl(link, options, debug));
    if (!errorMessage) {
      return undefined;
    }

    // DNS lookup timeouts never reached the server, so they get extra attempts
    const canRetry = errorMessage.includes('EAI_AGAIN')
      ? attempt < maxAttempts + 3
      : attempt < maxAttempts;
    if (!canRetry) {
      return errorMessage;
    }

    // Back off without holding a host slot
    await new Promise((resolve) => {
      setTimeout(resolve, Math.min(1000, 100 * 2 ** attempt));
    });
  }
};

/**
 * In-flight and completed checks, so that each URL is only ever requested once,
 * no matter how many files link to it.
 */
const validUrlCache = new Map<string, Promise<string | undefined>>();

/**
 * Validate a remote HTTP or HTTPS URL.
 */
const validUrl = async (
  link: string,
  options: Options,
  debug: Metalsmith.Debugger,
  hostLimiter: HostLimiter,
): Promise<string | undefined> => {
  // Normalize the URL so different spellings of the same request share one check. Parsing
  // lowercases the scheme and host, adds the root path, and drops default ports; fragments
  // are never sent to the server, so they're dropped too.
  const url = new URL(link);
  url.hash = '';
  const key = url.href;

  // There must be no `await` between reading and writing the cache, so that concurrent
  // callers always see each other's in-flight check
  let result = validUrlCache.get(key);
  if (!result) {
    result = checkUrl(key, options, debug, hostLimiter);
    validUrlCache.set(key, result);
  }
  return result;
};

export default validUrl;
