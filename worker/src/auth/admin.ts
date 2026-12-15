/**
 * D17 Admin Auth, Constant-Time Bearer Verification, Brute-Force Lockout,
 * NFKC + Bidi/Control Sanitization, WS Origin Check, and Portable Token-Bucket Rate Limiter.
 */

// oxlint-disable-next-line no-control-regex -- intentionally stripping ASCII/C1 control and Unicode Bidi_Control (incl. U+061C) (D17)
const BIDI_AND_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Constant-time string comparison via SHA-256 digest XOR (prevents timing leaks). */
export async function constantTimeEquals(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = a.length ^ b.length;
  for (let i = 0; i < ba.byteLength; i += 1) {
    diff |= ba[i]! ^ bb[i]!;
  }
  return diff === 0;
}

/** NFKC normalization + bidi/control stripping for player/room display names (D17). */
export function sanitizeUserText(raw: string, maxLen: number): string {
  const normalized = raw.normalize('NFKC').replace(BIDI_AND_CONTROL_RE, '').trim();
  return normalized.slice(0, maxLen);
}

/** Strict WebSocket Origin check (D17). */
export function isAllowedWsOrigin(originHeader: string | null, allowedOrigins: readonly string[]): boolean {
  if (!originHeader) return false;
  return allowedOrigins.includes(originHeader);
}

export interface LockoutEntry {
  failures: number;
  lockedUntilMs: number;
}

const MAX_TRACKED_IPS = 4096;

export class AdminAuthGuard {
  private readonly adminKey: string;
  private readonly maxFailures: number;
  private readonly lockoutMs: number;
  private readonly attempts = new Map<string, LockoutEntry>();

  constructor(adminKey: string, opts: { readonly maxFailures?: number; readonly lockoutMs?: number } = {}) {
    this.adminKey = adminKey;
    this.maxFailures = opts.maxFailures ?? 5;
    this.lockoutMs = opts.lockoutMs ?? 15 * 60 * 1000;
  }

  async authorize(
    authHeader: string | null,
    clientKey: string,
    nowMs: number,
  ): Promise<'ok' | 'unauthorized' | 'locked'> {
    const rec = this.attempts.get(clientKey);
    if (rec && rec.lockedUntilMs > nowMs) return 'locked';

    if (!this.adminKey || !authHeader || !authHeader.startsWith('Bearer ')) {
      this.recordFailure(clientKey, nowMs);
      return 'unauthorized';
    }
    const presented = authHeader.slice('Bearer '.length);
    const match = await constantTimeEquals(presented, this.adminKey);
    if (!match) {
      this.recordFailure(clientKey, nowMs);
      return 'unauthorized';
    }
    this.attempts.delete(clientKey);
    return 'ok';
  }

  private recordFailure(clientKey: string, nowMs: number): void {
    const prev = this.attempts.get(clientKey) ?? { failures: 0, lockedUntilMs: 0 };
    if (this.attempts.has(clientKey)) {
      this.attempts.delete(clientKey);
    } else if (this.attempts.size >= MAX_TRACKED_IPS) {
      for (const [ip, entry] of this.attempts.entries()) {
        if (entry.lockedUntilMs > 0 && entry.lockedUntilMs <= nowMs) this.attempts.delete(ip);
      }
      while (this.attempts.size >= MAX_TRACKED_IPS) {
        const oldest = this.attempts.keys().next().value;
        if (oldest === undefined) break;
        this.attempts.delete(oldest);
      }
    }
    const failures = prev.failures + 1;
    const lockedUntilMs = failures >= this.maxFailures ? nowMs + this.lockoutMs : 0;
    this.attempts.set(clientKey, { failures, lockedUntilMs });
  }
}

/** Portable per-IP / per-socket token-bucket rate limiter (no CF-only binding required, D17). */
export class PortableRateLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly buckets = new Map<string, { tokens: number; lastMs: number }>();

  constructor(capacity: number, refillPerSecond: number) {
    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
  }

  consume(key: string, nowMs: number, cost = 1): boolean {
    const prev = this.buckets.get(key) ?? { tokens: this.capacity, lastMs: nowMs };
    const elapsed = Math.max(0, nowMs - prev.lastMs);
    const refilled = Math.min(this.capacity, prev.tokens + elapsed * this.refillPerMs);
    if (refilled < cost) {
      this.buckets.set(key, { tokens: refilled, lastMs: nowMs });
      return false;
    }
    this.buckets.set(key, { tokens: refilled - cost, lastMs: nowMs });
    return true;
  }
}
