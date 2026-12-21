import http from 'http';
import type Metalsmith from 'metalsmith';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import zlib from 'zlib';

import createUrlValidator, { HttpValidatorOptions } from '../src/httpValidator.js';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const handlers = new Map<string, Handler>();
const requests: http.IncomingMessage[] = [];
let server: http.Server;
let origin: string;
let otherOrigin: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(req);
    const handler = handlers.get(req.url ?? '');
    if (handler) {
      handler(req, res);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => {
    // Listen on all interfaces, so that two different hosts can reach the same server
    server.listen(0, resolve);
  });
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  otherOrigin = `http://localhost:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

beforeEach(() => {
  handlers.clear();
  requests.length = 0;
});

/**
 * Track the most requests that are handled at once. Each response is held until `expected`
 * requests are in flight together (plus a moment more), so that a slow request (e.g. a slow `localhost` lookup on a
 * CI runner) can't finish before the others arrive. Responses are released after a timeout if
 * `expected` is never reached, so that a limit that's too low fails rather than hangs.
 */
const concurrencyTracker = (expected: number) => {
  let active = 0;
  let maxActive = 0;
  let held: (() => void)[] = [];
  const release = () => {
    const releasing = held;
    held = [];
    releasing.forEach((respond) => respond());
  };
  const handler: Handler = (req, res) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    held.push(() => {
      active -= 1;
      res.writeHead(200).end();
    });
    if (active >= expected) {
      // Keep holding briefly, so that requests beyond `expected` are counted if they're let through
      setTimeout(release, 25);
    } else {
      setTimeout(release, 500);
    }
  };
  return { handler, maxActive: () => maxActive };
};

const requestsFor = (path: string) => requests.filter((req) => req.url === path);

const debug = Object.assign(() => {}, {
  info: () => {},
  warn: () => {},
  error: () => {},
}) as unknown as Metalsmith.Debugger;

/**
 * Validate every link concurrently with one validator, and return the error messages for
 * the ones that failed.
 */
const check = async (
  links: string[],
  options: Partial<HttpValidatorOptions> = {},
): Promise<string[]> => {
  const validUrl = createUrlValidator(
    {
      timeout: 10_000,
      attempts: 1,
      userAgent: 'Mozilla/5.0',
      parallelism: Infinity,
      parallelismPerHost: Infinity,
      ...options,
    },
    debug,
  );
  const results = await Promise.all(
    links.map(async (link) => validUrl(/^https?:/i.test(link) ? link : origin + link)),
  );
  return results.filter((result): result is string => result !== undefined);
};

describe('duplicate links', () => {
  it('should only request a URL once, no matter how many files link to it', async () => {
    const path = '/duplicate';
    handlers.set(path, (req, res) => {
      setTimeout(() => res.writeHead(200).end(), 50);
    });

    const errors = await check(Array.from({ length: 10 }, () => path));

    expect(errors).toEqual([]);
    expect(requestsFor(path)).toHaveLength(1);
  });

  it('should only request a URL once, regardless of its fragment', async () => {
    const path = '/fragment';
    handlers.set(path, (req, res) => {
      setTimeout(() => res.writeHead(200).end(), 50);
    });

    const errors = await check([path, `${path}#one`, `${path}#two`, `${path}#`]);

    expect(errors).toEqual([]);
    expect(requestsFor(path)).toHaveLength(1);
  });

  it('should only request a URL once, regardless of how it is spelled', async () => {
    const port = new URL(origin).port;
    handlers.set('/', (req, res) => {
      setTimeout(() => res.writeHead(200).end(), 50);
    });

    const errors = await check([
      `http://LOCALHOST:${port}`,
      `http://localhost:${port}/`,
      `HTTP://LocalHost:${port}/`,
    ]);

    expect(errors).toEqual([]);
    expect(requestsFor('/')).toHaveLength(1);
  });

  it('should not share checks between validators', async () => {
    const path = '/separate';
    handlers.set(path, (req, res) => res.writeHead(200).end());

    expect(await check([path])).toEqual([]);
    expect(await check([path])).toEqual([]);

    expect(requestsFor(path)).toHaveLength(2);
  });

  it('should not re-request successful URLs', async () => {
    const path = '/success';
    handlers.set(path, (req, res) => res.writeHead(200).end());

    const errors = await check([path], { attempts: 3 });

    expect(errors).toEqual([]);
    expect(requestsFor(path)).toHaveLength(1);
  });

  it.each([1, 2, 3])('should make at most %i request(s) for a failed URL', async (attempts) => {
    const path = '/failure';
    handlers.set(path, (req, res) => res.writeHead(500).end());

    const errors = await check([path], { attempts });

    expect(errors).toEqual(['HTTP 500']);
    expect(requestsFor(path)).toHaveLength(attempts);
  });

  it('should make at least 1 request', async () => {
    const path = '/failure-zero';
    handlers.set(path, (req, res) => res.writeHead(500).end());

    const errors = await check([path], { attempts: 0 });

    expect(errors).toEqual(['HTTP 500']);
    expect(requestsFor(path)).toHaveLength(1);
  });
});

describe('retries', () => {
  it.each([400, 404, 408, 410, 429, 500, 501, 503])('should retry an HTTP %i', async (status) => {
    const path = '/failure';
    handlers.set(path, (req, res) => res.writeHead(status).end());

    const errors = await check([path], { attempts: 2 });

    expect(errors).toEqual([`HTTP ${status}`]);
    expect(requestsFor(path)).toHaveLength(2);
  });

  it('should retry network errors', async () => {
    const path = '/network-error';
    handlers.set(path, (req) => req.socket.destroy());

    const errors = await check([path], { attempts: 2 });

    expect(errors).toEqual(['socket hang up']);
    expect(requestsFor(path)).toHaveLength(2);
  });

  it.each([
    ['seconds', () => '1'],
    ['an HTTP date', () => new Date(Date.now() + 1_500).toUTCString()],
  ])('should wait for a Retry-After in %s', async (_, retryAfter) => {
    const path = '/retry-after';
    const times: number[] = [];
    handlers.set(path, (req, res) => {
      times.push(Date.now());
      if (times.length === 1) {
        res.writeHead(429, { 'retry-after': retryAfter() }).end();
      } else {
        res.writeHead(200).end();
      }
    });

    const errors = await check([path], { attempts: 2 });

    expect(errors).toEqual([]);
    expect(times).toHaveLength(2);
    // HTTP dates only have whole seconds
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(500);
  });

  it("should hold back the host's other requests during a Retry-After", async () => {
    const times: { [path: string]: number } = {};
    let limited = false;
    handlers.set('/limited', (req, res) => {
      if (limited) {
        res.writeHead(200).end();
        return;
      }
      limited = true;
      times['/limited'] = Date.now();
      res.writeHead(429, { 'retry-after': '1' }).end();
    });
    handlers.set('/next', (req, res) => {
      times['/next'] = Date.now();
      res.writeHead(200).end();
    });

    const errors = await check(['/limited', '/next'], { attempts: 2, parallelismPerHost: 1 });

    expect(errors).toEqual([]);
    expect(times['/next'] - times['/limited']).toBeGreaterThanOrEqual(900);
  });

  it('should not wait for a Retry-After longer than a minute', async () => {
    const path = '/retry-after-long';
    handlers.set(path, (req, res) => res.writeHead(503, { 'retry-after': '3600' }).end());

    const errors = await check([path], { attempts: 3 });

    expect(errors).toEqual(['HTTP 503']);
    expect(requestsFor(path)).toHaveLength(1);
  });
});

describe('parallelism per host', () => {
  it.each([1, 3])('should limit concurrent requests to %i per host', async (limit) => {
    const tracker = concurrencyTracker(limit);
    const paths = Array.from({ length: 10 }, (_, idx) => `/concurrent-${idx}`);
    paths.forEach((path) => handlers.set(path, tracker.handler));

    const errors = await check(paths, { parallelismPerHost: limit });

    expect(errors).toEqual([]);
    expect(tracker.maxActive()).toEqual(limit);
  });
});

describe('total and per-host limits', () => {
  it('should saturate parallelism across many hosts', async () => {
    const tracker = concurrencyTracker(4);
    const paths = Array.from({ length: 10 }, (_, idx) => `/saturate-${idx}`);
    paths.forEach((path) => handlers.set(path, tracker.handler));

    const errors = await check(
      [...paths.slice(0, 5), ...paths.slice(5).map((path) => otherOrigin + path)],
      { parallelismPerHost: 2, parallelism: 4 },
    );

    expect(errors).toEqual([]);
    expect(tracker.maxActive()).toEqual(4);
  });

  it('should never exceed parallelism', async () => {
    let active = 0;
    let maxActive = 0;
    const paths = Array.from({ length: 10 }, (_, idx) => `/ceiling-${idx}`);
    paths.forEach((path) => {
      handlers.set(path, (req, res) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          active -= 1;
          res.writeHead(200).end();
        }, 25);
      });
    });

    const errors = await check(paths, { parallelismPerHost: 10, parallelism: 3 });

    expect(errors).toEqual([]);
    expect(maxActive).toEqual(3);
  });
});

describe('anti-bot challenges', () => {
  const challenges: { [name: string]: Handler } = {
    'Cloudflare cf-mitigated header': (req, res) =>
      res.writeHead(403, { 'cf-mitigated': 'challenge', server: 'cloudflare' }).end(),
    'Cloudflare gzipped challenge page': (req, res) =>
      res
        .writeHead(403, { server: 'cloudflare', 'content-encoding': 'gzip' })
        .end(zlib.gzipSync('<html><head><title>Just a moment...</title></head></html>')),
    'Cloudflare brotli challenge page': (req, res) =>
      res
        .writeHead(503, { server: 'cloudflare', 'content-encoding': 'br' })
        .end(
          zlib.brotliCompressSync(
            '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>',
          ),
        ),
    'Vercel firewall': (req, res) =>
      res.writeHead(403, { 'x-vercel-mitigated': 'challenge' }).end(),
    'AWS WAF': (req, res) => res.writeHead(403, { 'x-amzn-waf-action': 'captcha' }).end(),
    Kasada: (req, res) => res.writeHead(429, { 'x-kpsdk-ct': 'abc' }).end(),
    DataDome: (req, res) =>
      res.writeHead(403).end('<script src="https://ct.captcha-delivery.com/c.js"></script>'),
    'HUMAN (PerimeterX)': (req, res) => res.writeHead(403).end('<div id="px-captcha"></div>'),
    Imperva: (req, res) =>
      res.writeHead(403).end('<iframe src="/_Incapsula_Resource?SWUDNSAI=31"></iframe>'),
    Akamai: (req, res) =>
      res
        .writeHead(403, { server: 'AkamaiGHost' })
        .end(
          '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\nReference&#32;&#35;18&#46;1<P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;18&#46;1</P>\n</BODY>\n</HTML>',
        ),
  };

  it.each(Object.keys(challenges))('should not report a %s as broken', async (name) => {
    const path = '/challenge';
    handlers.set(path, challenges[name]);

    const errors = await check([path]);

    expect(errors).toEqual([]);
    expect(requestsFor(path)).toHaveLength(1);
  });

  it.each([403, 429, 503])('should report a genuine HTTP %i as broken', async (status) => {
    const path = '/genuine';
    handlers.set(path, (req, res) => res.writeHead(status).end('<h1>Forbidden</h1>'));

    const errors = await check([path]);

    expect(errors).toEqual([`HTTP ${status}`]);
  });

  it("should report Cloudflare's own error pages as broken", async () => {
    const path = '/cloudflare-error';
    handlers.set(path, (req, res) =>
      res
        .writeHead(403, { server: 'cloudflare' })
        .end(
          '<title>Direct IP access not allowed | Cloudflare</title><div id="cf-error-details">Error 1003</div>',
        ),
    );

    const errors = await check([path]);

    expect(errors).toEqual(['HTTP 403']);
  });

  it('should not report a Cloudflare firewall block as broken', async () => {
    const path = '/cloudflare-block';
    handlers.set(path, (req, res) =>
      res
        .writeHead(403, { server: 'cloudflare' })
        .end(
          '<title>Attention Required! | Cloudflare</title><div id="cf-error-details">Sorry, you have been blocked</div>',
        ),
    );

    const errors = await check([path]);

    expect(errors).toEqual([]);
  });

  it('should report a genuine 403 behind Cloudflare as broken', async () => {
    const path = '/cloudflare-genuine';
    handlers.set(path, (req, res) =>
      res.writeHead(403, { server: 'cloudflare' }).end('<h1>Forbidden</h1>'),
    );

    const errors = await check([path]);

    expect(errors).toEqual(['HTTP 403']);
  });

  it("should report Akamai's own error pages as broken", async () => {
    const path = '/akamai-error';
    handlers.set(path, (req, res) =>
      res
        .writeHead(503, { server: 'AkamaiGHost' })
        .end(
          '<HTML><HEAD><TITLE>Service Unavailable</TITLE></HEAD><BODY><H1>Service Unavailable - Zero size object</H1>Reference&#32;&#35;18&#46;1<P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;18&#46;1</P></BODY></HTML>',
        ),
    );

    const errors = await check([path]);

    expect(errors).toEqual(['HTTP 503']);
  });

  it('should not report a large challenge page as broken', async () => {
    const path = '/large-challenge';
    handlers.set(path, (req, res) =>
      res
        .writeHead(403, { server: 'cloudflare' })
        .end(`<title>Just a moment...</title>${'x'.repeat(1024 * 1024)}`),
    );

    const errors = await check([path]);

    expect(errors).toEqual([]);
  });
});

describe('headers', () => {
  const headerNames = async (userAgent: string): Promise<string[]> => {
    const path = '/headers';
    handlers.set(path, (req, res) => res.writeHead(200).end());

    const errors = await check([path], { userAgent });

    expect(errors).toEqual([]);
    const [req] = requestsFor(path);
    return req.rawHeaders.filter((_, idx) => idx % 2 === 0);
  };

  it('should send Chrome headers in Chrome order', async () => {
    const names = await headerNames(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
    );
    expect(names).toEqual([
      'Host',
      'Connection',
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
      'Upgrade-Insecure-Requests',
      'User-Agent',
      'Accept',
      'Sec-Fetch-Site',
      'Sec-Fetch-Mode',
      'Sec-Fetch-User',
      'Sec-Fetch-Dest',
      'Accept-Encoding',
      'Accept-Language',
    ]);
  });

  it('should send Chrome client hints that match the User-Agent', async () => {
    const path = '/client-hints';
    handlers.set(path, (req, res) => res.writeHead(200).end());

    await check([path], {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/154.0.0.0',
    });

    const [req] = requestsFor(path);
    expect(req.headers['sec-ch-ua']).toEqual(
      '"Microsoft Edge";v="154", "Chromium";v="155", "Not_A Brand";v="24"',
    );
    expect(req.headers['sec-ch-ua-mobile']).toEqual('?0');
    expect(req.headers['sec-ch-ua-platform']).toEqual('"Windows"');
  });

  it('should send Firefox headers in Firefox order, without client hints', async () => {
    const names = await headerNames(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0',
    );
    expect(names).toEqual([
      'Host',
      'User-Agent',
      'Accept',
      'Accept-Language',
      'Accept-Encoding',
      'Connection',
      'Upgrade-Insecure-Requests',
      'Sec-Fetch-Dest',
      'Sec-Fetch-Mode',
      'Sec-Fetch-Site',
      'Sec-Fetch-User',
      'Priority',
    ]);
  });
});
