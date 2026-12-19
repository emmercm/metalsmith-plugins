import assertDir from 'assert-dir-equal';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import http from 'http';
import Metalsmith from 'metalsmith';
import { AddressInfo } from 'net';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import linkChecker, { Options } from '../index.js';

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

    it('should build', { retry: { count: 2, delay: 1_000 } }, async () => {
      try {
        await Metalsmith(`${dir}`)
          // Run the plugin
          .use(linkChecker(config.options))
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

      assertDir(`${dir}/build`, `${dir}/expected`);
    });
  });
};

describe('metalsmith-link-checker', () => {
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

describe('undefined options', () => {
  it.each(['parallelism', 'parallelismPerHost', 'attempts', 'timeout'])(
    'should use the default when %s is undefined',
    { timeout: 5_000 },
    async (option) => {
      const server = http.createServer((req, res) => res.writeHead(200).end());
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address() as AddressInfo;

      try {
        const files: Metalsmith.Files = {
          'index.html': {
            contents: Buffer.from(`<a href="http://127.0.0.1:${port}/${option}">link</a>`),
          },
        };
        const err = await new Promise<Error | null | undefined>((resolve) => {
          linkChecker({ [option]: undefined })(files, Metalsmith(import.meta.dirname), resolve);
        });

        expect(err).toBeFalsy();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => {
          server.close(resolve);
        });
      }
    },
  );
});

describe('parallelism with parallelismPerHost', () => {
  it('should not let links waiting on a busy host block links to other hosts', async () => {
    // The busy host holds its responses until the other host gets a request (or a
    // fallback timeout passes), so the result doesn't depend on how fast the machine is
    let releaseBusy = () => {};
    const otherStarted = new Promise<void>((resolve) => {
      releaseBusy = resolve;
    });
    const fallback = setTimeout(releaseBusy, 1000);
    let busyCompleted = 0;
    let busyCompletedWhenOtherStarted: number | undefined;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/busy')) {
        void otherStarted.then(() => {
          busyCompleted += 1;
          res.writeHead(200).end();
        });
      } else {
        busyCompletedWhenOtherStarted ??= busyCompleted;
        releaseBusy();
        res.writeHead(200).end();
      }
    });
    // Listen on all interfaces, so that two different hosts can reach the same server
    await new Promise<void>((resolve) => {
      server.listen(0, resolve);
    });
    const { port } = server.address() as AddressInfo;

    try {
      const links = [
        ...Array.from({ length: 20 }, (_, idx) => `http://127.0.0.1:${port}/busy-${idx}`),
        ...Array.from({ length: 2 }, (_, idx) => `http://localhost:${port}/other-${idx}`),
      ];
      const files: Metalsmith.Files = {
        'index.html': {
          contents: Buffer.from(links.map((link) => `<a href="${link}">link</a>`).join('\n')),
        },
      };
      const err = await new Promise<Error | null | undefined>((resolve) => {
        linkChecker({ parallelism: 2, parallelismPerHost: 1 })(
          files,
          Metalsmith(import.meta.dirname),
          resolve,
        );
      });

      expect(err).toBeFalsy();
      // The other host should get the free slot while the busy host is still busy
      expect(busyCompletedWhenOtherStarted).toEqual(0);
    } finally {
      clearTimeout(fallback);
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });
});
