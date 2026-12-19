interface Waiter {
  host: string;
  resolve: () => void;
}

/**
 * Limit the number of concurrent requests, both in total and to each host, so a single
 * site doesn't see a burst of requests that looks like a bot (or a DoS).
 *
 * Both limits are enforced together: a task only takes a slot once there is room in
 * the total AND for its host. That way, tasks waiting on a busy host never hold a slot
 * that a task for another host could be using.
 */
export default class HostLimiter {
  private readonly limitPerHost: number;

  private readonly limitTotal: number;

  private activeTotal = 0;

  private readonly activePerHost = new Map<string, number>();

  private readonly waiters: Waiter[] = [];

  constructor(limitPerHost: number, limitTotal = Infinity) {
    // A NaN limit would never let anything start, so treat it as no limit instead of hanging
    const sanitize = (limit: number) => (Number.isNaN(limit) ? Infinity : Math.max(1, limit));
    this.limitPerHost = sanitize(limitPerHost);
    this.limitTotal = sanitize(limitTotal);
  }

  async run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    await this.acquire(host);
    try {
      return await fn();
    } finally {
      this.release(host);
    }
  }

  private canStart(host: string): boolean {
    return (
      this.activeTotal < this.limitTotal && (this.activePerHost.get(host) ?? 0) < this.limitPerHost
    );
  }

  private start(host: string): void {
    this.activeTotal += 1;
    this.activePerHost.set(host, (this.activePerHost.get(host) ?? 0) + 1);
  }

  private async acquire(host: string): Promise<void> {
    // Any earlier waiter for this host would have been started if there was room, so
    // starting right away can't jump ahead of one
    if (this.canStart(host)) {
      this.start(host);
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ host, resolve });
    });
  }

  private release(host: string): void {
    this.activeTotal -= 1;
    const active = (this.activePerHost.get(host) ?? 1) - 1;
    if (active <= 0) {
      this.activePerHost.delete(host);
    } else {
      this.activePerHost.set(host, active);
    }

    // Start the oldest waiters that now have room, skipping ones whose host is still busy
    for (let idx = 0; idx < this.waiters.length && this.activeTotal < this.limitTotal;) {
      const waiter = this.waiters[idx];
      if (this.canStart(waiter.host)) {
        this.waiters.splice(idx, 1);
        this.start(waiter.host);
        waiter.resolve();
      } else {
        idx += 1;
      }
    }
  }
}
