export const FEEDBACK_MAX_PER_HOUR = 5;
export const MAX_ROOMS = 500;
const LIMITER_MAX_KEYS = 10_000;

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSec: number;
}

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

  private computeRetryAfterSec(fresh: readonly number[], nowMs: number): number {
    const oldest = fresh[0];
    if (oldest === undefined) return Math.max(1, Math.ceil(this.windowMs / 1000));
    return Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
  }

  /** Check whether `key` is already at or above limit without recording a new hit. */
  inspect(key: string, nowMs: number): RateLimitDecision {
    const fresh = (this.hits.get(key) ?? []).filter((ts) => nowMs - ts < this.windowMs);
    if (fresh.length === 0) {
      this.hits.delete(key);
      return { allowed: true, retryAfterSec: 0 };
    }
    this.hits.set(key, fresh);
    if (fresh.length >= this.max) {
      return { allowed: false, retryAfterSec: this.computeRetryAfterSec(fresh, nowMs) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  allowWithRetry(key: string, nowMs: number): RateLimitDecision {
    const fresh = (this.hits.get(key) ?? []).filter((ts) => nowMs - ts < this.windowMs);
    const known = this.hits.delete(key);
    if (fresh.length >= this.max) {
      this.hits.set(key, fresh);
      return { allowed: false, retryAfterSec: this.computeRetryAfterSec(fresh, nowMs) };
    }
    if (!known && this.hits.size >= this.maxKeys) this.evict(nowMs);
    fresh.push(nowMs);
    this.hits.set(key, fresh);
    return { allowed: true, retryAfterSec: 0 };
  }

  allow(key: string, nowMs: number): boolean {
    return this.allowWithRetry(key, nowMs).allowed;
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

export const ROOM_LOOKUP_MAX_PER_MINUTE = 120;
export const ROOM_CREATE_MAX_PER_MINUTE = 10;
export const ROOM_LOOKUP_MISS_MAX_PER_MINUTE = 5;
export const ROOM_LOOKUP_PENDING_MAX_PER_IP = 16;
export const WS_UPGRADE_MAX_PER_MINUTE = 30;
export const PUBLIC_READ_MAX_PER_MINUTE = 60;
export const TRAINING_CONSENT_MAX_PER_MINUTE = 30;
export const UPLOAD_MAX_PER_MINUTE = 60;
export const OBSERVABILITY_MAX_PER_MINUTE = 240;

/** Bounded per-key in-flight request counter so concurrent lookups do not eat the 5-miss budget. */
export class PendingRequestTracker {
  private readonly counts = new Map<string, number>();
  private readonly maxPerKey: number;
  private readonly maxKeys: number;

  constructor(maxPerKey: number, maxKeys: number = LIMITER_MAX_KEYS) {
    this.maxPerKey = maxPerKey;
    this.maxKeys = maxKeys;
  }

  acquire(key: string): boolean {
    const cur = this.counts.get(key) ?? 0;
    if (cur >= this.maxPerKey) return false;
    if (cur === 0 && this.counts.size >= this.maxKeys) {
      const oldest = this.counts.keys().next().value;
      if (oldest !== undefined) this.counts.delete(oldest);
    }
    this.counts.set(key, cur + 1);
    return true;
  }

  release(key: string): void {
    const cur = this.counts.get(key);
    if (cur === undefined) return;
    if (cur <= 1) this.counts.delete(key);
    else this.counts.set(key, cur - 1);
  }

  reset(): void {
    this.counts.clear();
  }
}

export interface WorkerRouteLimiters {
  readonly roomCreate: SlidingWindowLimiter;
  readonly roomLookupMiss: SlidingWindowLimiter;
  readonly roomLookupPending: PendingRequestTracker;
  readonly wsUpgrade: SlidingWindowLimiter;
  readonly publicRead: SlidingWindowLimiter;
}

export function createDefaultRouteLimiters(): WorkerRouteLimiters {
  return {
    roomCreate: new SlidingWindowLimiter(ROOM_CREATE_MAX_PER_MINUTE, 60_000),
    roomLookupMiss: new SlidingWindowLimiter(ROOM_LOOKUP_MISS_MAX_PER_MINUTE, 60_000),
    roomLookupPending: new PendingRequestTracker(ROOM_LOOKUP_PENDING_MAX_PER_IP),
    wsUpgrade: new SlidingWindowLimiter(WS_UPGRADE_MAX_PER_MINUTE, 60_000),
    publicRead: new SlidingWindowLimiter(PUBLIC_READ_MAX_PER_MINUTE, 60_000),
  };
}

export function rateLimitResponse(retryAfterSec: number): Response {
  return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(Math.max(1, retryAfterSec)),
    },
  });
}

export async function lookupWithMissGuard<T>(
  ip: string,
  nowMs: number,
  limiters: WorkerRouteLimiters,
  fetchRoom: () => Promise<T | null>,
): Promise<{ readonly ok: true; readonly view: T } | { readonly ok: false; readonly response: Response }> {
  const missCheck = limiters.roomLookupMiss.inspect(ip, nowMs);
  if (!missCheck.allowed) return { ok: false, response: rateLimitResponse(missCheck.retryAfterSec) };
  if (!limiters.roomLookupPending.acquire(ip)) return { ok: false, response: rateLimitResponse(1) };
  let view: T | null = null;
  try {
    view = await fetchRoom();
  } finally {
    limiters.roomLookupPending.release(ip);
  }
  if (view === null) {
    const missVerdict = limiters.roomLookupMiss.allowWithRetry(ip, nowMs);
    if (!missVerdict.allowed) return { ok: false, response: rateLimitResponse(missVerdict.retryAfterSec) };
    return {
      ok: false,
      response: new Response(JSON.stringify({ error: 'Room not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    };
  }
  return { ok: true, view };
}

// Isolate-scoped: `workerEntry.fetch` builds a fresh app per request, so per-app limiters would never accumulate.
const isolateFeedbackLimiter = new FeedbackRateLimiter();
const isolateRoomLookupLimiter = new SlidingWindowLimiter(ROOM_LOOKUP_MAX_PER_MINUTE, 60_000);
const isolateRoomCreateLimiter = new SlidingWindowLimiter(ROOM_CREATE_MAX_PER_MINUTE, 60_000);
const isolateRoomLookupMissLimiter = new SlidingWindowLimiter(ROOM_LOOKUP_MISS_MAX_PER_MINUTE, 60_000);
const isolateRoomLookupPending = new PendingRequestTracker(ROOM_LOOKUP_PENDING_MAX_PER_IP);
const isolateWsUpgradeLimiter = new SlidingWindowLimiter(WS_UPGRADE_MAX_PER_MINUTE, 60_000);
const isolatePublicReadLimiter = new SlidingWindowLimiter(PUBLIC_READ_MAX_PER_MINUTE, 60_000);
const isolateTrainingConsentLimiter = new SlidingWindowLimiter(TRAINING_CONSENT_MAX_PER_MINUTE, 60_000);
const isolateUploadLimiter = new SlidingWindowLimiter(UPLOAD_MAX_PER_MINUTE, 60_000);
const isolateObservabilityLimiter = new SlidingWindowLimiter(OBSERVABILITY_MAX_PER_MINUTE, 60_000);

export const getIsolateFeedbackLimiter = (): FeedbackRateLimiter => isolateFeedbackLimiter;
export const getIsolateRoomLookupLimiter = (): SlidingWindowLimiter => isolateRoomLookupLimiter;
export const getIsolateRoomCreateLimiter = (): SlidingWindowLimiter => isolateRoomCreateLimiter;
export const getIsolateRoomLookupMissLimiter = (): SlidingWindowLimiter => isolateRoomLookupMissLimiter;
export const getIsolateWsUpgradeLimiter = (): SlidingWindowLimiter => isolateWsUpgradeLimiter;
export const getIsolatePublicReadLimiter = (): SlidingWindowLimiter => isolatePublicReadLimiter;
export const getIsolateTrainingConsentLimiter = (): SlidingWindowLimiter => isolateTrainingConsentLimiter;
export const getIsolateUploadLimiter = (): SlidingWindowLimiter => isolateUploadLimiter;
export const getIsolateObservabilityLimiter = (): SlidingWindowLimiter => isolateObservabilityLimiter;

export function getIsolateRouteLimiters(): WorkerRouteLimiters {
  return {
    roomCreate: isolateRoomCreateLimiter,
    roomLookupMiss: isolateRoomLookupMissLimiter,
    roomLookupPending: isolateRoomLookupPending,
    wsUpgrade: isolateWsUpgradeLimiter,
    publicRead: isolatePublicReadLimiter,
  };
}

export function resetIsolateRateLimitersForTest(): void {
  isolateFeedbackLimiter.reset();
  isolateRoomLookupLimiter.reset();
  isolateRoomCreateLimiter.reset();
  isolateRoomLookupMissLimiter.reset();
  isolateRoomLookupPending.reset();
  isolateWsUpgradeLimiter.reset();
  isolatePublicReadLimiter.reset();
  isolateTrainingConsentLimiter.reset();
  isolateUploadLimiter.reset();
  isolateObservabilityLimiter.reset();
}

export function resetSiteLimitersForTest(): void {
  resetIsolateRateLimitersForTest();
}
