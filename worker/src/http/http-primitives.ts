import type { AdminAuthGuard } from '../auth/admin.ts';
import type { D1DatabaseLike, R2BucketLike } from '../cron/cf-adapters.ts';
import type { SfuCredentialBroker } from '../sfu/provider.ts';
import type { SfuCredentialLimiter } from '../sfu/turn.ts';
import type { IssuedUploadRecord, LobbyDirectoryAdapter, RoomDirectoryAdapter } from './api-schemas.ts';
import type { SlidingWindowLimiter, WorkerRouteLimiters } from './rate-limit.ts';
import type { SiteRouteDeps } from './site-routes.ts';

export const RECEIPT_RE = /^[a-f0-9]{64}$/;

/** Extracts a trimmed Bearer token from an Authorization header. */
export function extractBearerToken(authHeader: string | undefined): string | null {
  const tok = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return tok.length > 0 ? tok : null;
}

export function isMissingTableMessage(message: string): boolean {
  return /no such table/i.test(message);
}

/** Converts a validated 64-character lowercase hex string into 32 raw bytes. */
export function bytesFromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Computes lowercase SHA-256 hex digest of the raw 32-byte receipt (matching Python `bytes.fromhex`). */
export async function hashTrainingReceipt(receipt: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytesFromHex(receipt)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface TrainingRouteDeps {
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly ipHashSalt?: string;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly inputTrainingEnabled?: boolean;
  readonly trainingConsentLimiter?: SlidingWindowLimiter;
  readonly trainingConsentReadDeadlineMs?: number;
}

export interface OgPreviewRouteDeps {
  readonly tokenSigningSecret: string;
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly rooms: Pick<RoomDirectoryAdapter, 'validateUploadScope' | 'getRoomView'>;
  readonly lobby?: Pick<LobbyDirectoryAdapter, 'noteRoomFrame'> | undefined;
  readonly ipHashSalt?: string;
  readonly db?: D1DatabaseLike;
  readonly ogPreviewsBucket?: R2BucketLike;
  readonly roomLookupLimiter?: SlidingWindowLimiter;
  readonly frameReadDeadlineMs?: number;
  readonly ogUploadIpMaxPerMin?: number;
  readonly ogUploadRoomMaxPerMin?: number;
  readonly ogUploadGlobalMaxPerMin?: number;
}

export interface ObservabilityRouteDeps {
  readonly isProd?: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly observabilityLimiter?: SlidingWindowLimiter;
  readonly observabilityReadDeadlineMs?: number;
}

export interface UploadRouteDeps {
  readonly tokenSigningSecret: string;
  readonly isProd: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly rooms: Pick<RoomDirectoryAdapter, 'validateUploadScope' | 'getRoomView'>;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly uploadLimiter?: SlidingWindowLimiter;
  readonly uploadReadDeadlineMs?: number;
}

export interface RoomMatchesRouteDeps {
  readonly tokenSigningSecret: string;
  readonly isProd: boolean;
  readonly trustedClientIpHeader?: string | undefined;
  readonly rooms: Pick<
    RoomDirectoryAdapter,
    | 'getRoomView'
    | 'getRoomMatches'
    | 'verifyMatchMember'
    | 'getRoomMatch'
    | 'claimMatchKrecUpload'
    | 'markMatchKrecUploaded'
    | 'releaseMatchKrecUpload'
  >;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly uploadLimiter?: SlidingWindowLimiter;
  readonly uploadReadDeadlineMs?: number;
}

export interface WorkerAppDeps extends SiteRouteDeps, TrainingRouteDeps, OgPreviewRouteDeps, ObservabilityRouteDeps {
  readonly tokenSigningSecret: string;
  readonly ipHashSalt: string;
  readonly adminKey: string;
  readonly isProd: boolean;
  readonly rooms: RoomDirectoryAdapter;
  readonly lobby: LobbyDirectoryAdapter;
  readonly sfuBroker: SfuCredentialBroker;
  readonly db?: D1DatabaseLike;
  readonly krecBucket?: R2BucketLike;
  readonly allowedWsOrigins?: readonly string[];
  readonly allowedCorsOrigins?: readonly string[];
  readonly trustedClientIpHeader?: string | undefined;
  readonly assetsFetcher?: (request: Request) => Promise<Response>;
  readonly nowMs?: () => number;
  readonly uploadTokenTtlSec?: number;
  readonly uploadLimiter?: SlidingWindowLimiter;
  readonly uploadReadDeadlineMs?: number;
  readonly adminMaxFailures?: number;
  readonly adminLockoutMs?: number;
  readonly adminGuard?: AdminAuthGuard;
  readonly uploadIdempotencyCache?: Map<string, IssuedUploadRecord>;
  readonly sfuCredentialLimiter?: SfuCredentialLimiter;
  readonly routeLimiters?: WorkerRouteLimiters;
  readonly maxRooms?: number;
}
