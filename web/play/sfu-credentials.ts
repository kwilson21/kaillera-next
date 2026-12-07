import { z } from '../../shared/zod-jitless.ts';
import type { SfuProviderKind, SfuSessionCredentials } from '../transport/sfu-adapter.ts';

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
  })
  .strict();

interface SfuCredsRequestPayload {
  readonly roomId: string;
  readonly preferredProvider: SfuProviderKind;
  reconnectToken?: string;
  spectatorPid?: string;
}

export async function fetchSfuCredentials(
  fetchImpl: typeof fetch,
  params: {
    readonly roomId: string;
    readonly reconnectToken?: string;
    readonly spectatorPid?: string;
    readonly provider: SfuProviderKind;
  },
): Promise<SfuSessionCredentials> {
  const payload: SfuCredsRequestPayload = { roomId: params.roomId, preferredProvider: params.provider };
  if (params.reconnectToken !== undefined) payload.reconnectToken = params.reconnectToken;
  else if (params.spectatorPid !== undefined) payload.spectatorPid = params.spectatorPid;

  const res = await fetchImpl('/api/v2/sfu/credentials', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`SFU credential request failed (HTTP ${res.status})`);
  }
  const grant = SfuGrantResponseSchema.parse(await res.json());
  return {
    provider: grant.provider,
    endpointUrl: grant.endpointUrl,
    sessionId: `${grant.roomId}:${grant.attemptId}`,
    token: grant.token,
    role: grant.canSendInputs ? 'player' : 'watcher',
    expiresAtMs: Date.now() + 3_600_000,
  };
}
