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
  })
  .strict();

const SfuIceResponseSchema = z.object({ iceServers: z.array(IceServerEntrySchema).max(8) }).strict();

interface SfuCredsRequestPayload {
  readonly roomId: string;
  readonly preferredProvider: SfuProviderKind;
  reconnectToken?: string;
  spectatorPid?: string;
}
interface SfuIceRequestPayload {
  readonly roomId: string;
  readonly reconnectToken: string;
}
interface MutableIceServerConfig {
  urls: string | readonly string[];
  username?: string;
  credential?: string;
}

export const DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS = 10_000;

function normalizeIceServers(rawServers: readonly z.infer<typeof IceServerEntrySchema>[]): IceServerConfig[] {
  return rawServers.map((s) => {
    const entry: MutableIceServerConfig = { urls: s.urls };
    if (s.username !== undefined) entry.username = s.username;
    if (s.credential !== undefined) entry.credential = s.credential;
    return entry;
  });
}

async function postJsonWithTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  payload: SfuCredsRequestPayload | SfuIceRequestPayload,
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
    readonly spectatorPid?: string;
    readonly provider: SfuProviderKind;
    readonly timeoutMs?: number;
  },
): Promise<SfuSessionCredentials> {
  const payload: SfuCredsRequestPayload = { roomId: params.roomId, preferredProvider: params.provider };
  if (params.reconnectToken !== undefined) payload.reconnectToken = params.reconnectToken;
  else if (params.spectatorPid !== undefined) payload.spectatorPid = params.spectatorPid;

  const grant = await postJsonWithTimeout(
    fetchImpl,
    '/api/v2/sfu/credentials',
    payload,
    SfuGrantResponseSchema,
    'SFU credential request',
    params.timeoutMs,
  );
  const creds: SfuSessionCredentials = {
    provider: grant.provider,
    endpointUrl: grant.endpointUrl,
    sessionId: `${grant.roomId}:${grant.attemptId}`,
    token: grant.token,
    role: grant.canSendInputs ? 'player' : 'watcher',
    expiresAtMs: Date.now() + 3_600_000,
  };
  if (grant.iceServers && grant.iceServers.length > 0) {
    return { ...creds, iceServers: normalizeIceServers(grant.iceServers) };
  }
  return creds;
}

export function isRoomTurnEligible(view: RoomView, localPid: string): boolean {
  if (view.state !== 'playing') return false;
  const activeConnected = view.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  if (activeConnected.length < 2 || activeConnected.some((s) => s.sfuOnlyPreferred)) return false;
  return activeConnected.some((s) => s.pid === localPid);
}

export async function fetchTurnIceServers(
  fetchImpl: typeof fetch,
  params: { readonly roomId: string; readonly reconnectToken: string; readonly timeoutMs?: number | undefined },
): Promise<readonly IceServerConfig[]> {
  const parsed = await postJsonWithTimeout(
    fetchImpl,
    '/api/v2/sfu/ice',
    { roomId: params.roomId, reconnectToken: params.reconnectToken },
    SfuIceResponseSchema,
    'SFU ICE refresh request',
    params.timeoutMs,
  );
  return parsed.iceServers.length > 0 ? normalizeIceServers(parsed.iceServers) : [];
}

export interface TurnIceRefresher {
  noteInitialIceServers(attemptId: number, iceServers?: readonly IceServerConfig[]): void;
  syncRoomView(view: RoomView): void;
  dispose(): void;
}

export function createTurnIceRefresher(opts: {
  readonly fetchImpl: typeof fetch;
  readonly roomId: string;
  readonly localPid: string;
  readonly getReconnectToken: () => string | null;
  readonly onIceServers: (iceServers: readonly IceServerConfig[]) => void;
  readonly timeoutMs?: number;
}): TurnIceRefresher {
  const handledAttempts = new Set<number>();
  let latestAttemptId: number | null = null;
  let disposed = false;
  const hasTurnUrl = (servers?: readonly IceServerConfig[]): boolean =>
    Boolean(servers?.some((s) => (typeof s.urls === 'string' ? [s.urls] : s.urls).some((u) => TURN_URL_RE.test(u))));

  return {
    noteInitialIceServers(attemptId: number, iceServers?: readonly IceServerConfig[]): void {
      if (hasTurnUrl(iceServers)) handledAttempts.add(attemptId);
    },
    syncRoomView(view: RoomView): void {
      latestAttemptId = view.attemptId;
      if (disposed || !isRoomTurnEligible(view, opts.localPid) || handledAttempts.has(view.attemptId)) return;
      const reconnectToken = opts.getReconnectToken();
      if (!reconnectToken) return;
      const targetAttempt = view.attemptId;
      handledAttempts.add(targetAttempt);
      void (async () => {
        try {
          const iceServers = await fetchTurnIceServers(opts.fetchImpl, {
            roomId: opts.roomId,
            reconnectToken,
            timeoutMs: opts.timeoutMs,
          });
          if (!disposed && latestAttemptId === targetAttempt && iceServers.length > 0) opts.onIceServers(iceServers);
        } catch {
          // Fail open without retrying in a loop when TURN refresh is unavailable or rate-limited.
        }
      })();
    },
    dispose(): void {
      disposed = true;
    },
  };
}
