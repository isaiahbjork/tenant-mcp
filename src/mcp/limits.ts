/**
 * Tool calls per organization per minute, as a token bucket: a full minute's allowance can be spent at
 * once, then it refills steadily. One organization's busy agent can't starve the others. The buckets live
 * in this process; several server processes would each enforce the limit, so a shared store (Redis,
 * Postgres) belongs here before scaling out.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Takes one call from the organization's bucket. Returns 0 if allowed, else seconds until one is free. */
  take(orgId: string, perMinute: number): number {
    const now = this.now();
    const b = this.buckets.get(orgId) ?? { tokens: perMinute, at: now };
    const refilled = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    if (refilled >= 1) {
      this.buckets.set(orgId, { tokens: refilled - 1, at: now });
      return 0;
    }
    this.buckets.set(orgId, { tokens: refilled, at: now });
    return Math.ceil(((1 - refilled) / perMinute) * 60);
  }
}
