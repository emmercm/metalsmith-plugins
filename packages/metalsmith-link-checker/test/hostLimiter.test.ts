import { describe, expect, it } from 'vitest';

import HostLimiter from '../src/hostLimiter.js';

const sleep = async (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Run `count` tasks against each host, and return the max concurrency seen per host.
 */
const maxConcurrency = async (
  limiter: HostLimiter,
  hosts: string[],
  count: number,
): Promise<{ [host: string]: number }> => {
  const active: { [host: string]: number } = {};
  const max: { [host: string]: number } = {};
  await Promise.all(
    hosts.flatMap((host) =>
      Array.from({ length: count }, async () =>
        limiter.run(host, async () => {
          active[host] = (active[host] ?? 0) + 1;
          max[host] = Math.max(max[host] ?? 0, active[host]);
          await sleep(5);
          active[host] -= 1;
        }),
      ),
    ),
  );
  return max;
};

describe('HostLimiter', () => {
  it.each([1, 2, 5])('should run at most %i tasks per host at a time', async (limit) => {
    const max = await maxConcurrency(new HostLimiter(limit, Infinity), ['a.com'], 10);
    expect(max['a.com']).toEqual(limit);
  });

  it('should limit each host independently', async () => {
    const max = await maxConcurrency(new HostLimiter(2, Infinity), ['a.com', 'b.com', 'c.com'], 6);
    expect(max).toEqual({ 'a.com': 2, 'b.com': 2, 'c.com': 2 });
  });

  it('should run at most the total limit across all hosts', async () => {
    let active = 0;
    let maxActive = 0;
    const limiter = new HostLimiter(2, 3);
    await Promise.all(
      ['a.com', 'b.com', 'c.com', 'd.com'].flatMap((host) =>
        Array.from({ length: 4 }, async () =>
          limiter.run(host, async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await sleep(5);
            active -= 1;
          }),
        ),
      ),
    );
    expect(maxActive).toEqual(3);
  });

  it('should give free slots to other hosts while one host is at its limit', async () => {
    const limiter = new HostLimiter(1, 2);
    const started: string[] = [];
    const tasks = [...Array.from({ length: 5 }, () => 'busy.com'), 'other.com'].map(async (host) =>
      limiter.run(host, async () => {
        started.push(host);
        await sleep(5);
      }),
    );
    // Both slots fill straight away: one for busy.com and, skipping its queue, one for other.com
    await sleep(1);
    expect(started).toEqual(['busy.com', 'other.com']);
    await Promise.all(tasks);
  });

  it.each([
    ['per-host', NaN, Infinity],
    ['total', 2, NaN],
  ])(
    'should not hang when the %s limit is NaN',
    { timeout: 1_000 },
    async (_, limitPerHost, limitTotal) => {
      const limiter = new HostLimiter(limitPerHost, limitTotal);
      await expect(
        Promise.all(
          Array.from({ length: 3 }, async () => limiter.run('a.com', async () => 'done')),
        ),
      ).resolves.toEqual(['done', 'done', 'done']);
    },
  );

  it('should treat a limit below 1 as 1', async () => {
    const max = await maxConcurrency(new HostLimiter(0, Infinity), ['a.com'], 5);
    expect(max['a.com']).toEqual(1);
  });

  it('should return the task result', async () => {
    await expect(new HostLimiter(1, Infinity).run('a.com', async () => 'result')).resolves.toEqual(
      'result',
    );
  });

  it('should release the slot when a task throws', async () => {
    const limiter = new HostLimiter(1, Infinity);
    await expect(
      limiter.run('a.com', async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await expect(limiter.run('a.com', async () => 'next')).resolves.toEqual('next');
  });

  it('should run queued tasks in order', async () => {
    const limiter = new HostLimiter(1, Infinity);
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4].map(async (i) =>
        limiter.run('a.com', async () => {
          await sleep(1);
          order.push(i);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3, 4]);
  });
});
