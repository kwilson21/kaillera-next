export const FEEDBACK_MAX_PER_HOUR = 5;
const LIMITER_MAX_KEYS = 1024;

/** Bounded per-key sliding-window limiter (expired keys, then oldest keys, evicted at `maxKeys`). */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(max: number, windowMs: number, maxKeys: number = LIMITER_MAX_KEYS) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  allow(key: string, nowMs: number): boolean {
    const fresh = (this.hits.get(key) ?? []).filter((ts) => nowMs - ts < this.windowMs);
    const known = this.hits.delete(key);
    if (fresh.length >= this.max) {
      this.hits.set(key, fresh);
      return false;
    }
    if (!known && this.hits.size >= this.maxKeys) this.evict(nowMs);
    fresh.push(nowMs);
    this.hits.set(key, fresh);
    return true;
  }

  size(): number {
    return this.hits.size;
  }

  reset(): void {
    this.hits.clear();
  }

  private evict(nowMs: number): void {
    for (const [k, stamps] of this.hits.entries()) {
      if (stamps.every((ts) => nowMs - ts >= this.windowMs)) this.hits.delete(k);
    }
    while (this.hits.size >= this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}

/** `POST /api/feedback`: 5 submissions per hour per client IP. */
export class FeedbackRateLimiter extends SlidingWindowLimiter {
  constructor(max: number = FEEDBACK_MAX_PER_HOUR, windowMs: number = 3_600_000, maxKeys: number = LIMITER_MAX_KEYS) {
    super(max, windowMs, maxKeys);
  }
}
