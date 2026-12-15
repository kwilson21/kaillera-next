import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import type { IceServerConfig, SfuProviderKind, SfuSessionCredentials } from '../transport/sfu-adapter.ts';

const ICE_URL_RE = /^(?:stun|turn|turns):[^\s]+$/i;
const TURN_URL_RE = /^turns?:[^\s]+$/i;

const IceServerEntrySchema = z
  .object({
    urls: z.union([z.string().regex(ICE_URL_RE), z.array(z.string().regex(ICE_URL_RE)).min(1).max(8)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })
  .strict();

const SfuGrantResponseSchema = z
  .object({
    provider: z.enum(['cloudflare-realtime', 'livekit']),
    roomId: z.string().min(1),
    attemptId: z.number().int().min(0),
    slot: z.number().int().min(0).max(3),
    canPublishMedia: z.boolean(),
    canSendInputs: z.boolean(),
    endpointUrl: z.string().min(1),
    token: z.string().min(1),
    iceServers: z.array(IceServerEntrySchema).max(8).optional(),
    iceServersTtlSec: z.number().int().min(1).max(86_400).optional(),
  })
  .strict();

const SfuIceResponseSchema = z
  .object({
    iceServers: z.array(IceServerEntrySchema).max(8),
    ttlSec: z.number().int().min(1).max(86_400).optional(),
    turnDegraded: z.boolean().optional(),
  })
  .strict();

interface SfuCredsReq {
  readonly roomId: string;
  readonly preferredProvider: SfuProviderKind;
  reconnectToken?: string;
  spectatorToken?: string;
}
interface SfuIceReq {
  readonly roomId: string;
  readonly reconnectToken: string;
}
interface MutableIce {
  urls: string | readonly string[];
  username?: string;
  credential?: string;
}
interface MutableCreds {
  readonly provider: SfuProviderKind;
  readonly endpointUrl: string;
  readonly sessionId: string;
  readonly token: string;
  readonly role: 'player' | 'watcher';
  readonly expiresAtMs: number;
  iceServers?: readonly IceServerConfig[];
  iceServersTtlSec?: number;
}
export interface FetchTurnIceResult {
  readonly iceServers: readonly IceServerConfig[];
  readonly ttlSec?: number;
  readonly turnDegraded?: boolean;
}
interface MutableTurnIceResult {
  readonly iceServers: readonly IceServerConfig[];
  ttlSec?: number;
  turnDegraded?: boolean;
}

export const DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS = 10_000;
export const DEFAULT_TURN_RENEW_TTL_SEC = 600;
export const MIN_TURN_RENEW_DELAY_MS = 30_000;
export const TURN_RENEW_POLL_INTERVAL_MS = 15_000;
export const TURN_RENEW_ERROR_BACKOFF_MS = 60_000;
export const MAX_TURN_RENEW_FAILURES = 3;

export function computeTurnRenewDelayMs(ttlSec?: number): number {
  return Math.max(MIN_TURN_RENEW_DELAY_MS, Math.floor((ttlSec ?? DEFAULT_TURN_RENEW_TTL_SEC) * 750));
}

export function hasTurnUrl(servers?: readonly IceServerConfig[]): boolean {
  return Boolean(
    servers?.some((s) => (typeof s.urls === 'string' ? [s.urls] : s.urls).some((u) => TURN_URL_RE.test(u))),
  );
}

function normalizeIceServers(rawServers: readonly z.infer<typeof IceServerEntrySchema>[]): IceServerConfig[] {
  return rawServers.map((s) => {
    const entry: MutableIce = { urls: s.urls };
    if (s.username !== undefined) entry.username = s.username;
    if (s.credential !== undefined) entry.credential = s.credential;
    return entry;
  });
}

async function postJsonWithTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  payload: SfuCredsReq | SfuIceReq,
  schema: z.ZodType<T>,
  label: string,
  rawTimeout?: number,
): Promise<T> {
  const timeoutMs =
    rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(timedOut ? new Error(`${label} timed out after ${timeoutMs}ms`) : new Error(`${label} aborted`)),
      { once: true },
    );
  });
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const fetchPromise = fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    fetchPromise.catch(() => {});
    const res = await Promise.race([fetchPromise, aborted]);
    if (!res.ok) throw new Error(`${label} failed (HTTP ${res.status})`);
    const jsonPromise = res.json();
    jsonPromise.catch(() => {});
    return schema.parse(await Promise.race([jsonPromise, aborted]));
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function fetchSfuCredentials(
  fetchImpl: typeof fetch,
  params: {
    readonly roomId: string;
    readonly reconnectToken?: string;
    readonly spectatorToken?: string;
    readonly provider: SfuProviderKind;
    readonly timeoutMs?: number;
  },
): Promise<SfuSessionCredentials> {
  const payload: SfuCredsReq = { roomId: params.roomId, preferredProvider: params.provider };
  if (params.reconnectToken !== undefined) payload.reconnectToken = params.reconnectToken;
  else if (params.spectatorToken !== undefined) payload.spectatorToken = params.spectatorToken;
  const grant = await postJsonWithTimeout(
    fetchImpl,
    '/api/v2/sfu/credentials',
    payload,
    SfuGrantResponseSchema,
    'SFU credential request',
    params.timeoutMs,
  );
  const creds: MutableCreds = {
    provider: grant.provider,
    endpointUrl: grant.endpointUrl,
    sessionId: `${grant.roomId}:${grant.attemptId}`,
    token: grant.token,
    role: grant.canSendInputs ? 'player' : 'watcher',
    expiresAtMs: Date.now() + 3_600_000,
  };
  if (grant.iceServers && grant.iceServers.length > 0) creds.iceServers = normalizeIceServers(grant.iceServers);
  if (grant.iceServersTtlSec !== undefined) creds.iceServersTtlSec = grant.iceServersTtlSec;
  return creds;
}

export function isRoomTurnEligible(view: RoomView, localPid: string): boolean {
  if (view.state !== 'playing') return false;
  const active = view.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  return active.length >= 2 && !active.some((s) => s.sfuOnlyPreferred) && active.some((s) => s.pid === localPid);
}

export async function fetchTurnIceServersWithTtl(
  fetchImpl: typeof fetch,
  params: { readonly roomId: string; readonly reconnectToken: string; readonly timeoutMs?: number | undefined },
): Promise<FetchTurnIceResult> {
  const parsed = await postJsonWithTimeout(
    fetchImpl,
    '/api/v2/sfu/ice',
    { roomId: params.roomId, reconnectToken: params.reconnectToken },
    SfuIceResponseSchema,
    'SFU ICE refresh request',
    params.timeoutMs,
  );
  const iceServers = parsed.iceServers.length > 0 ? normalizeIceServers(parsed.iceServers) : [];
  const out: MutableTurnIceResult = { iceServers };
  if (parsed.ttlSec !== undefined) out.ttlSec = parsed.ttlSec;
  if (parsed.turnDegraded === true) out.turnDegraded = true;
  return out;
}

export async function fetchTurnIceServers(
  fetchImpl: typeof fetch,
  params: { readonly roomId: string; readonly reconnectToken: string; readonly timeoutMs?: number | undefined },
): Promise<readonly IceServerConfig[]> {
  return (await fetchTurnIceServersWithTtl(fetchImpl, params)).iceServers;
}
