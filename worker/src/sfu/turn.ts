import { z } from '../../../shared/zod-jitless.ts';
import {
  mintFallbackTurnServers,
  normalizeFallbackTurnConfig,
  type NormalizedFallbackTurnConfig,
} from './turn-fallback.ts';

export interface IceServerConfig {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export const DEFAULT_TURN_ENDPOINT = 'https://rtc.live.cloudflare.com/v1';
export const DEFAULT_TURN_TTL_SEC = 600;
export const DEFAULT_TURN_MINT_TIMEOUT_MS = 5_000;
export const DEFAULT_TURN_CACHE_MAX_TTL_SEC = 300;
export const TURN_ERROR_BACKOFF_MS = 60_000;
export const DEFAULT_PUBLIC_STUN_URLS = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] as const;
export const MAX_TURN_CACHE_ENTRIES = 256;
export const MAX_ICE_SERVERS = 8;
export const SFU_CREDENTIAL_IP_MAX_PER_WINDOW = 12;
export const SFU_PROXY_IP_MAX_PER_WINDOW = 60;
export const TURN_MINT_IP_MAX_PER_WINDOW = 4;
export const TURN_LIMITER_WINDOW_MS = 60_000;
export const MAX_LIMITER_IPS = 512;

const ICE_URL_RE = /^(?:stun|turn|turns):[^\s]+$/i;
const STUN_ONLY_URL_RE = /^stun:[^\s]+$/i;

const TurnIceServerSchema = z.object({
  urls: z.union([z.string().regex(ICE_URL_RE), z.array(z.string().regex(ICE_URL_RE)).min(1).max(MAX_ICE_SERVERS)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});

const CfTurnGenerateResponseSchema = z.object({
  iceServers: z.array(TurnIceServerSchema).max(MAX_ICE_SERVERS),
});

export interface TurnBrokerConfig {
  readonly cfTurnEndpoint?: string | undefined;
  readonly cfTurnKeyId?: string | undefined;
  readonly cfTurnApiToken?: string | undefined;
  readonly stunUrls?: readonly string[] | undefined;
  readonly fallbackTurnUrls?: readonly string[] | undefined;
  readonly fallbackTurnSecret?: string | undefined;
  readonly fallbackTurnUsername?: string | undefined;
  readonly fallbackTurnCredential?: string | undefined;
  readonly ttlSec?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly errorBackoffMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly ipLimiter?: SfuCredentialLimiter | undefined;
}

/** Bounded per-IP sliding-window limiter for SFU credentials, SFU proxy calls, and metered TURN mints. */
export class SfuCredentialLimiter {
  private readonly credentialLog = new Map<string, number[]>();
  private readonly turnLog = new Map<string, number[]>();
  private readonly proxyLog = new Map<string, number[]>();

  allowCredentialRequest(ip: string, nowMs: number = Date.now()): boolean {
    return this.recordAttempt(this.credentialLog, ip, SFU_CREDENTIAL_IP_MAX_PER_WINDOW, nowMs);
  }

  allowTurnMint(ip: string, nowMs: number = Date.now()): boolean {
    return this.recordAttempt(this.turnLog, ip, TURN_MINT_IP_MAX_PER_WINDOW, nowMs);
  }

  allowSfuProxy(ip: string, nowMs: number = Date.now()): boolean {
    return this.recordAttempt(this.proxyLog, ip, SFU_PROXY_IP_MAX_PER_WINDOW, nowMs);
  }

  reset(): void {
    this.credentialLog.clear();
    this.turnLog.clear();
    this.proxyLog.clear();
  }

  private recordAttempt(map: Map<string, number[]>, ip: string, max: number, nowMs: number): boolean {
    const existing = map.get(ip);
    const fresh = existing ? existing.filter((ts) => nowMs - ts < TURN_LIMITER_WINDOW_MS) : [];
    if (fresh.length >= max) {
      map.delete(ip);
      map.set(ip, fresh);
      return false;
    }
    if (existing) map.delete(ip);
    else if (map.size >= MAX_LIMITER_IPS) {
      for (const [k, stamps] of map.entries()) {
        if (stamps.every((ts) => nowMs - ts >= TURN_LIMITER_WINDOW_MS)) map.delete(k);
      }
      while (map.size >= MAX_LIMITER_IPS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
    fresh.push(nowMs);
    map.set(ip, fresh);
    return true;
  }
}

export interface IceServersWithTtlResult {
  readonly iceServers: readonly IceServerConfig[];
  readonly ttlSec?: number;
  readonly turnDegraded?: boolean;
}

interface CachedTurnEntry {
  readonly iceServers: readonly IceServerConfig[];
  readonly expiresAtMs: number;
  readonly credentialExpiresAtMs: number;
}

interface MutableIceServerConfig {
  urls: string | readonly string[];
  username?: string;
  credential?: string;
}

const PORT_53_ICE_RE = /:53(?:[/?]|$)/i;

function normalizeIceServer(entry: z.infer<typeof TurnIceServerSchema>): IceServerConfig | null {
  const rawList = typeof entry.urls === 'string' ? [entry.urls] : entry.urls;
  const filtered = rawList.filter((u) => !PORT_53_ICE_RE.test(u.trim()));
  if (filtered.length === 0) return null;
  const urls: string | readonly string[] = typeof entry.urls === 'string' ? filtered[0]! : filtered;
  const out: MutableIceServerConfig = { urls };
  if (entry.username !== undefined && entry.username.length > 0) out.username = entry.username;
  if (entry.credential !== undefined && entry.credential.length > 0) out.credential = entry.credential;
  return out;
}

export function validateStunFallbackUrls(stunUrls?: readonly string[]): readonly IceServerConfig[] {
  if (!stunUrls || stunUrls.length === 0) return [];
  const valid: IceServerConfig[] = [];
  for (const raw of stunUrls) {
    const trimmed = raw.trim();
    if (!STUN_ONLY_URL_RE.test(trimmed)) continue;
    valid.push({ urls: trimmed });
    if (valid.length >= MAX_ICE_SERVERS) break;
  }
  return valid;
}

/**
 * Mints short-lived Cloudflare Realtime TURN ICE server credentials with strict
 * scheme validation, bounded fetch timeout, and per-isolate LRU+TTL caching.
 */
export class TurnCredentialBroker {
  private readonly cfTurnEndpoint: string;
  private readonly cfTurnKeyId: string | null;
  private readonly cfTurnApiToken: string | null;
  private readonly stunFallback: readonly IceServerConfig[];
  private readonly fallbackTurn: NormalizedFallbackTurnConfig | null;
  private readonly ttlSec: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly errorBackoffMs: number;
  private readonly nowMsFn: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly ipLimiter: SfuCredentialLimiter;
  private readonly cache = new Map<string, CachedTurnEntry>();
  private readonly inFlightMints = new Map<string, Promise<IceServersWithTtlResult>>();
  private backoffUntilMs = 0;

  constructor(cfg: TurnBrokerConfig) {
    const rawEndpoint = cfg.cfTurnEndpoint?.trim();
    this.cfTurnEndpoint =
      rawEndpoint && rawEndpoint.length > 0 ? rawEndpoint.replace(/\/+$/, '') : DEFAULT_TURN_ENDPOINT;
    this.cfTurnKeyId = cfg.cfTurnKeyId && cfg.cfTurnKeyId.trim().length > 0 ? cfg.cfTurnKeyId.trim() : null;
    this.cfTurnApiToken = cfg.cfTurnApiToken && cfg.cfTurnApiToken.trim().length > 0 ? cfg.cfTurnApiToken.trim() : null;
    this.stunFallback = validateStunFallbackUrls(cfg.stunUrls);
    this.fallbackTurn = normalizeFallbackTurnConfig({
      urls: cfg.fallbackTurnUrls,
      hmacSecret: cfg.fallbackTurnSecret,
      username: cfg.fallbackTurnUsername,
      credential: cfg.fallbackTurnCredential,
    });
    this.ttlSec =
      cfg.ttlSec !== undefined && Number.isFinite(cfg.ttlSec) && cfg.ttlSec > 0
        ? Math.floor(cfg.ttlSec)
        : DEFAULT_TURN_TTL_SEC;
    this.timeoutMs =
      cfg.timeoutMs !== undefined && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0
        ? cfg.timeoutMs
        : DEFAULT_TURN_MINT_TIMEOUT_MS;
    const cacheTtlSec = Math.min(Math.floor(this.ttlSec / 2), DEFAULT_TURN_CACHE_MAX_TTL_SEC);
    this.cacheTtlMs = Math.max(0, cacheTtlSec) * 1000;
    this.errorBackoffMs =
      cfg.errorBackoffMs !== undefined && Number.isFinite(cfg.errorBackoffMs) && cfg.errorBackoffMs >= 0
        ? cfg.errorBackoffMs
        : TURN_ERROR_BACKOFF_MS;
    this.nowMsFn = cfg.nowMs ?? (() => Date.now());
    this.fetchFn = cfg.fetchFn ?? ((input, init) => fetch(input, init));
    this.ipLimiter = cfg.ipLimiter ?? new SfuCredentialLimiter();
  }

  hasIceConfig(): boolean {
    return this.isTurnConfigured() || this.stunFallback.length > 0;
  }

  isCloudflareTurnConfigured(): boolean {
    return this.cfTurnKeyId !== null && this.cfTurnApiToken !== null;
  }

  isFallbackTurnConfigured(): boolean {
    return this.fallbackTurn !== null;
  }

  isTurnConfigured(): boolean {
    return this.isCloudflareTurnConfigured() || this.isFallbackTurnConfigured();
  }

  getStunFallback(): readonly IceServerConfig[] {
    return this.stunFallback;
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  async getIceServersWithTtl(
    customIdentifier: string,
    nowMs: number = this.nowMsFn(),
    clientKey?: string,
  ): Promise<IceServersWithTtlResult> {
    if (!this.isTurnConfigured()) return { iceServers: this.stunFallback };

    const cached = this.cache.get(customIdentifier);
    if (cached) {
      if (nowMs < cached.expiresAtMs) {
        this.cache.delete(customIdentifier);
        this.cache.set(customIdentifier, cached);
        const ttlSec = Math.max(1, Math.floor((cached.credentialExpiresAtMs - nowMs) / 1000));
        return { iceServers: cached.iceServers, ttlSec };
      }
      this.cache.delete(customIdentifier);
    }

    const inflight = this.inFlightMints.get(customIdentifier);
    if (inflight) return inflight;

    if (clientKey && !this.ipLimiter.allowTurnMint(clientKey, nowMs)) {
      return { iceServers: this.stunFallback, turnDegraded: true };
    }

    if (nowMs < this.backoffUntilMs) {
      if (this.fallbackTurn !== null) return this.mintAndCacheFallback(customIdentifier, nowMs);
      return { iceServers: this.stunFallback, turnDegraded: true };
    }

    const mintPromise = (async (): Promise<IceServersWithTtlResult> => {
      if (!this.isCloudflareTurnConfigured() && this.fallbackTurn !== null) {
        try {
          return await this.mintAndCacheFallback(customIdentifier, nowMs);
        } finally {
          this.inFlightMints.delete(customIdentifier);
        }
      }
      try {
        const minted = await this.mintFromCloudflareTurn(customIdentifier);
        if (minted.length === 0) {
          this.backoffUntilMs = nowMs + this.errorBackoffMs;
          if (this.fallbackTurn !== null) return await this.mintAndCacheFallback(customIdentifier, nowMs);
          return { iceServers: this.stunFallback, turnDegraded: true };
        }
        this.backoffUntilMs = 0;
        const credentialExpiresAtMs = nowMs + this.ttlSec * 1000;
        if (this.cacheTtlMs > 0) {
          this.storeInCache(customIdentifier, minted, nowMs + this.cacheTtlMs, credentialExpiresAtMs, nowMs);
        }
        return { iceServers: minted, ttlSec: Math.max(1, this.ttlSec) };
      } catch (err) {
        this.backoffUntilMs = nowMs + this.errorBackoffMs;
        if (this.fallbackTurn !== null) return await this.mintAndCacheFallback(customIdentifier, nowMs);
        throw err;
      } finally {
        this.inFlightMints.delete(customIdentifier);
      }
    })();
    this.inFlightMints.set(customIdentifier, mintPromise);
    return mintPromise;
  }

  async getIceServers(
    customIdentifier: string,
    nowMs: number = this.nowMsFn(),
    clientKey?: string,
  ): Promise<readonly IceServerConfig[]> {
    return (await this.getIceServersWithTtl(customIdentifier, nowMs, clientKey)).iceServers;
  }

  private storeInCache(
    key: string,
    iceServers: readonly IceServerConfig[],
    expiresAtMs: number,
    credentialExpiresAtMs: number,
    nowMs: number,
  ): void {
    this.cache.delete(key);
    if (this.cache.size >= MAX_TURN_CACHE_ENTRIES) {
      for (const [entryKey, entryVal] of this.cache.entries()) {
        if (nowMs >= entryVal.expiresAtMs) {
          this.cache.delete(entryKey);
        }
      }
      while (this.cache.size >= MAX_TURN_CACHE_ENTRIES) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) break;
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, { iceServers, expiresAtMs, credentialExpiresAtMs });
  }

  private async mintAndCacheFallback(customIdentifier: string, nowMs: number): Promise<IceServersWithTtlResult> {
    if (!this.fallbackTurn) return { iceServers: this.stunFallback, turnDegraded: true };
    const fallbackServers = await mintFallbackTurnServers(this.fallbackTurn, customIdentifier, nowMs, this.ttlSec);
    if (fallbackServers.length === 0) return { iceServers: this.stunFallback, turnDegraded: true };
    const merged = [...this.stunFallback, ...fallbackServers].slice(0, MAX_ICE_SERVERS);
    const credentialExpiresAtMs = nowMs + this.ttlSec * 1000;
    if (this.cacheTtlMs > 0) {
      this.storeInCache(customIdentifier, merged, nowMs + this.cacheTtlMs, credentialExpiresAtMs, nowMs);
    }
    return { iceServers: merged, ttlSec: Math.max(1, this.ttlSec) };
  }

  private async mintFromCloudflareTurn(customIdentifier: string): Promise<readonly IceServerConfig[]> {
    if (!this.cfTurnKeyId || !this.cfTurnApiToken) {
      return this.stunFallback;
    }
    const url = `${this.cfTurnEndpoint}/turn/keys/${encodeURIComponent(this.cfTurnKeyId)}/credentials/generate-ice-servers`;
    const controller = new AbortController();
    let timedOut = false;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      const fail = () =>
        reject(
          timedOut
            ? new Error(`Cloudflare TURN mint timed out after ${this.timeoutMs}ms`)
            : new Error('Cloudflare TURN mint aborted'),
        );
      if (controller.signal.aborted) return fail();
      controller.signal.addEventListener('abort', fail, { once: true });
    });
    abortPromise.catch(() => {});
    const timer = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const fetchPromise = this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.cfTurnApiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: this.ttlSec, customIdentifier }),
        signal: controller.signal,
      });
      fetchPromise.catch(() => {});
      const resp = await Promise.race([fetchPromise, abortPromise]);
      if (!resp.ok) {
        throw new Error(`Cloudflare TURN API error: HTTP ${resp.status}`);
      }
      const jsonPromise = resp.json();
      jsonPromise.catch(() => {});
      const parsed = CfTurnGenerateResponseSchema.safeParse(await Promise.race([jsonPromise, abortPromise]));
      if (!parsed.success) {
        throw new Error('Cloudflare TURN API response failed ICE server validation');
      }
      const normalized: IceServerConfig[] = [];
      for (const entry of parsed.data.iceServers) {
        const item = normalizeIceServer(entry);
        if (item) normalized.push(item);
      }
      return normalized;
    } finally {
      globalThis.clearTimeout(timer);
    }
  }
}
