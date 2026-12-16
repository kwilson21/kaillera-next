import { z } from '../../../shared/zod-jitless.ts';
import { KrecLifecycleSchema } from '../../../shared/protocol/krec-schemas.ts';

/**
 * D17 Hardened Security Tokens:
 * - Separate `TOKEN_SIGNING_SECRET` from `IP_HASH_SALT` (fail-closed < 32 bytes in prod)
 * - Stateless Web Crypto HMAC-SHA256 `reconnectToken` `(pid, seatGeneration, attemptId, exp)`
 * - Idempotent artifact-scoped `uploadToken` `(roomId, matchId, attemptId, slot, artifactKind, idempotencyKey, maxBytes, exp)`
 */
export const MIN_SECRET_BYTES = 32;

const ReconnectClaimsSchema = z
  .object({
    kind: z.literal('reconnect'),
    roomId: z.string().min(3).max(16),
    pid: z.string().min(1).max(64),
    seatGeneration: z.number().int().min(1),
    attemptId: z.number().int().min(0),
    exp: z.number().int().min(1),
  })
  .strict();

export type ReconnectClaims = z.infer<typeof ReconnectClaimsSchema>;

const SpectatorSfuClaimsSchema = z
  .object({
    kind: z.literal('spectator-sfu'),
    roomId: z.string().min(3).max(16),
    pid: z.string().min(1).max(64),
    attemptId: z.number().int().min(0),
    exp: z.number().int().min(1),
  })
  .strict();

export type SpectatorSfuClaims = z.infer<typeof SpectatorSfuClaimsSchema>;

const UploadClaimsSchema = z
  .object({
    kind: z.literal('upload'),
    roomId: z.string().min(3).max(16),
    matchId: z.string().min(1).max(128),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3),
    pid: z.string().min(1).max(64).optional(),
    seatGeneration: z.number().int().min(1).optional(),
    artifactKind: z.enum([
      'session-log',
      'screenshot',
      'og-preview',
      'diagnostics',
      'training',
      'shared',
      'session-save',
    ]),
    lifecycle: KrecLifecycleSchema.optional(),
    r2Key: z.string().min(1).max(256).optional(),
    sessionSaveKey: z.string().min(1).max(256).nullable().optional(),
    sessionSaveHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    coreBuildId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    romSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    coldBoot: z.boolean().optional(),
    allPlayersConsented: z.boolean().optional(),
    contributorId: z.string().min(1).max(64).optional(),
    expiresAtIso: z.string().datetime().optional(),
    idempotencyKey: z.string().min(8).max(128),
    maxBytes: z
      .number()
      .int()
      .min(1)
      .max(64 * 1024 * 1024),
    exp: z.number().int().min(1),
  })
  .strict();

export type UploadClaims = z.infer<typeof UploadClaimsSchema>;

export interface SecretConfig {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly isProd: boolean;
}

export function assertValidSecrets(cfg: SecretConfig): void {
  const encoder = new TextEncoder();
  const signBytes = encoder.encode(cfg.tokenSigningSecret).byteLength;
  const saltBytes = encoder.encode(cfg.ipHashSalt).byteLength;
  if (cfg.isProd) {
    if (signBytes < MIN_SECRET_BYTES) {
      throw new Error(`TOKEN_SIGNING_SECRET must be >= ${MIN_SECRET_BYTES} bytes in production`);
    }
    if (saltBytes < MIN_SECRET_BYTES) {
      throw new Error(`IP_HASH_SALT must be >= ${MIN_SECRET_BYTES} bytes in production`);
    }
    if (cfg.tokenSigningSecret === cfg.ipHashSalt) {
      throw new Error('TOKEN_SIGNING_SECRET must be strictly separate from IP_HASH_SALT (D17)');
    }
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function signPayload(payloadJson: string, secret: string): Promise<string> {
  const key = await importHmacKey(secret);
  const payloadBytes = new TextEncoder().encode(payloadJson);
  const payloadB64 = toBase64Url(payloadBytes);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${toBase64Url(sig)}`;
}

async function verifyAndParse<T extends { readonly exp: number }>(
  token: string,
  secret: string,
  schema: z.ZodType<T>,
  nowSec: number,
): Promise<T | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) return null;

  const key = await importHmacKey(secret);
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(payloadB64));
  if (!valid) return null;

  try {
    const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(payloadBytes)));
    if (!parsed.success) return null;
    if (parsed.data.exp <= nowSec) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export async function issueReconnectToken(claims: ReconnectClaims, secret: string): Promise<string> {
  const checked = ReconnectClaimsSchema.parse(claims);
  return signPayload(JSON.stringify(checked), secret);
}

export async function verifyReconnectToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<ReconnectClaims | null> {
  return verifyAndParse(token, secret, ReconnectClaimsSchema, nowSec);
}

export async function issueSpectatorSfuToken(claims: SpectatorSfuClaims, secret: string): Promise<string> {
  const checked = SpectatorSfuClaimsSchema.parse(claims);
  return signPayload(JSON.stringify(checked), secret);
}

export async function verifySpectatorSfuToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<SpectatorSfuClaims | null> {
  return verifyAndParse(token, secret, SpectatorSfuClaimsSchema, nowSec);
}

export async function issueUploadToken(claims: UploadClaims, secret: string): Promise<string> {
  const checked = UploadClaimsSchema.parse(claims);
  return signPayload(JSON.stringify(checked), secret);
}

export async function verifyUploadToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<UploadClaims | null> {
  return verifyAndParse(token, secret, UploadClaimsSchema, nowSec);
}

/** Hash client IP strictly with `IP_HASH_SALT` (never `TOKEN_SIGNING_SECRET`, D17). */
export async function hashClientIp(ip: string, ipHashSalt: string): Promise<string> {
  const key = await importHmacKey(ipHashSalt);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip)));
  let hex = '';
  for (let i = 0; i < digest.byteLength; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}
