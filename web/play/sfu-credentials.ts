import { z } from '../../shared/zod-jitless.ts';
import type { IceServerConfig, SfuProviderKind, SfuSessionCredentials } from '../transport/sfu-adapter.ts';

const ICE_URL_RE = /^(?:stun|turn|turns):[^\s]+$/i;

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

interface SfuCredsRequestPayload {
  readonly roomId: string;
  readonly preferredProvider: SfuProviderKind;
  reconnectToken?: string;
  spectatorPid?: string;
}

interface MutableIceServerConfig {
  urls: string | readonly string[];
  username?: string;
  credential?: string;
}

export const DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS = 10_000;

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

  const rawTimeout = params.timeoutMs;
  const timeoutMs =
    rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_SFU_CREDENTIAL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timeoutError = (): Error => new Error(`SFU credential request timed out after ${timeoutMs}ms`);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(timedOut ? timeoutError() : new Error('SFU credential request aborted')),
      { once: true },
    );
  });
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let rawJson: unknown;
  try {
    const fetchPromise = fetchImpl('/api/v2/sfu/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    fetchPromise.catch(() => {});
    const res = await Promise.race([fetchPromise, aborted]);
    if (!res.ok) {
      throw new Error(`SFU credential request failed (HTTP ${res.status})`);
    }
    const jsonPromise = res.json();
    jsonPromise.catch(() => {});
    rawJson = await Promise.race([jsonPromise, aborted]);
  } finally {
    globalThis.clearTimeout(timer);
  }
  const grant = SfuGrantResponseSchema.parse(rawJson);
  const creds: SfuSessionCredentials = {
    provider: grant.provider,
    endpointUrl: grant.endpointUrl,
    sessionId: `${grant.roomId}:${grant.attemptId}`,
    token: grant.token,
    role: grant.canSendInputs ? 'player' : 'watcher',
    expiresAtMs: Date.now() + 3_600_000,
  };
  if (grant.iceServers && grant.iceServers.length > 0) {
    const normalized: IceServerConfig[] = grant.iceServers.map((s) => {
      const entry: MutableIceServerConfig = { urls: s.urls };
      if (s.username !== undefined) entry.username = s.username;
      if (s.credential !== undefined) entry.credential = s.credential;
      return entry;
    });
    return { ...creds, iceServers: normalized };
  }
  return creds;
}
