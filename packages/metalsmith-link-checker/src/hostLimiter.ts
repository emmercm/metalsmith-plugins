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

  /**
   * Waiting tasks, in order, for each host.
   */
  private readonly queues = new Map<string, (() => void)[]>();

  /**
   * Hosts that have waiting tasks and room for another one, in the order they became
   * ready. These tasks are only waiting for room in the total.
   */
  private readonly readyHosts = new Set<string>();

  constructor(limitPerHost: number, limitTotal: number) {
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

  private hostHasRoom(host: string): boolean {
    return (this.activePerHost.get(host) ?? 0) < this.limitPerHost;
  }

  private start(host: string): void {
    this.activeTotal += 1;
    this.activePerHost.set(host, (this.activePerHost.get(host) ?? 0) + 1);
  }

  private async acquire(host: string): Promise<void> {
    // Any earlier waiter for this host would have been started if there was room, so
    // starting right away can't jump ahead of one
    if (this.activeTotal < this.limitTotal && this.hostHasRoom(host)) {
      this.start(host);
      return;
    }
    await new Promise<void>((resolve) => {
      const queue = this.queues.get(host);
      if (queue) {
        queue.push(resolve);
      } else {
        this.queues.set(host, [resolve]);
      }
      if (this.hostHasRoom(host)) {
        this.readyHosts.add(host);
      }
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
    if (this.queues.has(host)) {
      this.readyHosts.add(host);
    }

    // Start waiting tasks while there is room, taking turns between ready hosts
    for (const readyHost of this.readyHosts) {
      if (this.activeTotal >= this.limitTotal) {
        break;
      }
      this.readyHosts.delete(readyHost);
      const queue = this.queues.get(readyHost) ?? [];
      const resolve = queue.shift();
      if (queue.length === 0) {
        this.queues.delete(readyHost);
      }
      if (resolve) {
        this.start(readyHost);
        resolve();
      }
      if (this.queues.has(readyHost) && this.hostHasRoom(readyHost)) {
        // Back of the line, behind the other ready hosts
        this.readyHosts.add(readyHost);
      }
    }
  }
}
