import { z } from '../../shared/zod-jitless.ts';
import { ControlMessageSchema, type ControlMessage } from '../../shared/protocol/control-schemas.ts';

export const CfNewSessionResponseSchema = z.object({ sessionId: z.string().min(1) }).strict();

export const CfDataChannelAllocationSchema = z
  .object({
    location: z.enum(['local', 'remote']),
    dataChannelName: z.string().min(1),
    id: z.number().int().min(0).max(65_534),
    sessionId: z.string().min(1).optional(),
  })
  .strict();

export const CfNewDataChannelsResponseSchema = z
  .object({ dataChannels: z.array(CfDataChannelAllocationSchema).min(2) })
  .strict();

export const CfEstablishResponseSchema = z
  .object({
    sessionDescription: z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1) }).strict(),
  })
  .strict();

export const ControlEnvelopeSchema = z
  .object({ fromSlot: z.number().int().min(0).max(3), message: ControlMessageSchema })
  .strict();

export type DataChannelPayload = string | ArrayBuffer | Uint8Array;

export interface MinimalDataChannel {
  readonly label: string;
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  binaryType: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((event: { readonly data: DataChannelPayload }) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

export interface MinimalDataChannelInit {
  readonly ordered?: boolean;
  readonly maxRetransmits?: number;
  readonly negotiated?: boolean;
  readonly id?: number;
}

export interface MinimalPeerConnection {
  createDataChannel(label: string, init?: MinimalDataChannelInit): MinimalDataChannel;
  createOffer(): Promise<{ readonly type: 'offer'; readonly sdp?: string }>;
  setLocalDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { readonly type: 'offer' | 'answer'; readonly sdp: string }): Promise<void>;
  close(): void;
}

export interface RemotePeerChannels {
  readonly slot: number;
  readonly sessionId: string;
  readonly inputsDc: MinimalDataChannel;
  readonly controlDc: MinimalDataChannel;
}

export function parseInputsPayload(
  data: DataChannelPayload,
): { fromSlot: number; payload: Uint8Array; byteLength: number } | null {
  const bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  if (!bytes || bytes.byteLength < 2) return null;
  return { fromSlot: (bytes[0] ?? 0) & 0x03, payload: bytes.subarray(1), byteLength: bytes.byteLength };
}

export function parseControlPayload(
  data: DataChannelPayload,
): { fromSlot: number; message: ControlMessage; length: number } | null {
  if (typeof data !== 'string') return null;
  try {
    const checked = ControlEnvelopeSchema.safeParse(JSON.parse(data));
    return checked.success
      ? { fromSlot: checked.data.fromSlot, message: checked.data.message, length: data.length }
      : null;
  } catch {
    return null;
  }
}

export function closeRemotePeerChannels(entry: RemotePeerChannels): void {
  entry.inputsDc.onmessage = null;
  entry.controlDc.onmessage = null;
  entry.inputsDc.close();
  entry.controlDc.close();
}

export const DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS = 10_000;
export const REMOTE_SYNC_BACKOFF_MS = [250, 500, 1000, 2000] as const;
export const MAX_REMOTE_SYNC_RETRIES = 4;

export interface SubscribeRemoteChannelsParams {
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly localSessionId: string;
  readonly token: string;
  readonly pc: MinimalPeerConnection;
  readonly slot: number;
  readonly peerSessionId: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly shouldContinue: () => boolean;
  readonly onInputs: (data: DataChannelPayload) => void;
  readonly onControl: (data: DataChannelPayload) => void;
}

export function scheduleRemoteRetry(delayMs: number, fn: () => void): () => void {
  const timer = globalThis.setTimeout(() => {
    fn();
  }, delayMs);
  return () => {
    globalThis.clearTimeout(timer);
  };
}

export async function subscribeRemotePeerChannels(
  p: SubscribeRemoteChannelsParams,
): Promise<RemotePeerChannels | null> {
  const deadlineMs =
    p.timeoutMs !== undefined && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
      ? p.timeoutMs
      : DEFAULT_SFU_REMOTE_SUBSCRIBE_TIMEOUT_MS;
  const reqAbort = new AbortController();
  const onParentAbort = () => reqAbort.abort();
  if (p.signal) {
    if (p.signal.aborted) reqAbort.abort();
    else p.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    reqAbort.abort();
  }, deadlineMs);
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const fail = () => reject(new Error('Cloudflare Realtime remote subscribe aborted'));
    if (reqAbort.signal.aborted) return fail();
    reqAbort.signal.addEventListener('abort', fail, { once: true });
  });
  abortPromise.catch(() => {});
  try {
    const res = await Promise.race([
      p.fetchImpl(`${p.baseUrl}/sessions/${encodeURIComponent(p.localSessionId)}/datachannels/new`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' },
        signal: reqAbort.signal,
        body: JSON.stringify({
          dataChannels: [
            { location: 'remote', sessionId: p.peerSessionId, dataChannelName: 'inputs' },
            { location: 'remote', sessionId: p.peerSessionId, dataChannelName: 'control' },
          ],
        }),
      }),
      abortPromise,
    ]);
    if (!p.shouldContinue()) return null;
    if (!res.ok) throw new Error(`Cloudflare Realtime remote DataChannel subscribe failed (HTTP ${res.status})`);
    const parsed = CfNewDataChannelsResponseSchema.parse(await Promise.race([res.json(), abortPromise]));
    if (!p.shouldContinue()) return null;
    const inputsAlloc = parsed.dataChannels.find((ch) => ch.dataChannelName === 'inputs');
    const controlAlloc = parsed.dataChannels.find((ch) => ch.dataChannelName === 'control');
    if (!inputsAlloc || !controlAlloc)
      throw new Error('Cloudflare Realtime remote response omitted inputs/control IDs');
    const inputsDc = p.pc.createDataChannel(`inputs-p${p.slot}`, {
      negotiated: true,
      id: inputsAlloc.id,
      ordered: false,
      maxRetransmits: 0,
    });
    inputsDc.binaryType = 'arraybuffer';
    inputsDc.onmessage = (ev) => p.onInputs(ev.data);
    const controlDc = p.pc.createDataChannel(`control-p${p.slot}`, {
      negotiated: true,
      id: controlAlloc.id,
      ordered: true,
    });
    controlDc.onmessage = (ev) => p.onControl(ev.data);
    return { slot: p.slot, sessionId: p.peerSessionId, inputsDc, controlDc };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Cloudflare Realtime remote DataChannel subscribe timed out after ${deadlineMs}ms`);
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
    p.signal?.removeEventListener('abort', onParentAbort);
  }
}
