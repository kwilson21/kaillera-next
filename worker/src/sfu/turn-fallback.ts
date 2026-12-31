import { createHash } from 'node:crypto';

export interface IceServerConfig {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export const MAX_FALLBACK_ICE_SERVERS = 8;
const TURN_ONLY_URL_RE = /^(?:turn|turns):[^\s]+$/i;
const PORT_53_ICE_RE = /:53(?:[/?]|$)/i;
const SAFE_ID_RE = /[^A-Za-z0-9_.:-]/g;

export interface FallbackTurnConfig {
  readonly urls?: readonly string[] | undefined;
  readonly hmacSecret?: string | undefined;
  readonly username?: string | undefined;
  readonly credential?: string | undefined;
}

export interface NormalizedFallbackTurnConfig {
  readonly urls: readonly string[];
  readonly hmacSecret: string | null;
  readonly username: string | null;
  readonly credential: string | null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function validateFallbackTurnUrls(urls?: readonly string[]): readonly string[] {
  if (!urls || urls.length === 0) return [];
  const valid: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!TURN_ONLY_URL_RE.test(trimmed)) continue;
    if (PORT_53_ICE_RE.test(trimmed)) continue;
    valid.push(trimmed);
    if (valid.length >= MAX_FALLBACK_ICE_SERVERS) break;
  }
  return valid;
}

export function normalizeFallbackTurnConfig(cfg: FallbackTurnConfig): NormalizedFallbackTurnConfig | null {
  const urls = validateFallbackTurnUrls(cfg.urls);
  if (urls.length === 0) return null;
  const hmacSecret = cfg.hmacSecret && cfg.hmacSecret.trim().length > 0 ? cfg.hmacSecret.trim() : null;
  const username = cfg.username && cfg.username.trim().length > 0 ? cfg.username.trim() : null;
  const credential = cfg.credential && cfg.credential.trim().length > 0 ? cfg.credential.trim() : null;
  if (hmacSecret === null && (username === null || credential === null)) return null;
  return { urls, hmacSecret, username, credential };
}

/**
 * Mints coturn / LiveKit TURN REST API time-limited HMAC-SHA1 credentials
 * (`username = "<expiryUnixSec>:<identifier>"`, `credential = base64(HMAC-SHA1(secret, username))`).
 */
export async function mintCoturnHmacCredential(
  secret: string,
  customIdentifier: string,
  nowSec: number,
  ttlSec: number,
): Promise<{ readonly username: string; readonly credential: string }> {
  const safeId = customIdentifier.replaceAll(SAFE_ID_RE, '').slice(0, 64) || 'peer';
  const username = `${Math.floor(nowSec) + Math.max(1, Math.floor(ttlSec))}:${safeId}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, [
    'sign',
  ]);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(username)));
  return { username, credential: bytesToBase64(sig) };
}

export async function mintFallbackTurnServers(
  cfg: NormalizedFallbackTurnConfig,
  customIdentifier: string,
  nowMs: number,
  ttlSec: number,
): Promise<readonly IceServerConfig[]> {
  if (cfg.hmacSecret !== null) {
    const creds = await mintCoturnHmacCredential(cfg.hmacSecret, customIdentifier, Math.floor(nowMs / 1000), ttlSec);
    return [{ urls: cfg.urls, username: creds.username, credential: creds.credential }];
  }
  if (cfg.username !== null && cfg.credential !== null) {
    return [{ urls: cfg.urls, username: cfg.username, credential: cfg.credential }];
  }
  return [];
}

export interface TurnBrokerEnvLike {
  readonly CF_TURN_ENDPOINT?: string;
  readonly CF_TURN_KEY_ID?: string;
  readonly CF_TURN_API_TOKEN?: string;
  readonly FALLBACK_TURN_URLS?: string;
  readonly FALLBACK_TURN_SECRET?: string;
  readonly FALLBACK_TURN_USERNAME?: string;
  readonly FALLBACK_TURN_CREDENTIAL?: string;
}

export function hasAnyTurnEnv(env: TurnBrokerEnvLike, fallbackUrls: readonly string[]): boolean {
  const hasCf = Boolean(env.CF_TURN_KEY_ID && env.CF_TURN_API_TOKEN);
  const hasFb =
    fallbackUrls.length > 0 &&
    Boolean(env.FALLBACK_TURN_SECRET || (env.FALLBACK_TURN_USERNAME && env.FALLBACK_TURN_CREDENTIAL));
  return hasCf || hasFb;
}

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function turnBrokerCacheKey(
  env: TurnBrokerEnvLike,
  fallbackTurnUrls: readonly string[],
  stunUrls: readonly string[],
): string {
  const raw = JSON.stringify([
    env.CF_TURN_ENDPOINT ?? '',
    env.CF_TURN_KEY_ID ?? '',
    env.CF_TURN_API_TOKEN ?? '',
    fallbackTurnUrls,
    env.FALLBACK_TURN_SECRET ?? '',
    env.FALLBACK_TURN_USERNAME ?? '',
    env.FALLBACK_TURN_CREDENTIAL ?? '',
    stunUrls,
  ]);
  return sha256Hex(raw);
}
