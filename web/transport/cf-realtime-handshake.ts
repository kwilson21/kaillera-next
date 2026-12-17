import {
  CfDataChannelApiError,
  CfDataChannelBatchSchema,
  CfNewSessionResponseSchema,
  DEFAULT_LOW_WATER_BYTES,
  extractAllocatedDataChannels,
  scheduleRemoteRetry,
  type CfDataChannelAllocation,
  type DataChannelPayload,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from './cf-realtime-channels.ts';

export const LOCAL_DC_RETRY_BACKOFF_MS = [250, 500, 1000] as const;

export interface HandshakeCfSessionParams {
  readonly pc: MinimalPeerConnection;
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly token: string;
  readonly role: 'player' | 'watcher';
  readonly signal: AbortSignal;
  readonly isAborted: () => boolean;
  readonly scheduleRetry?: ((delayMs: number, fn: () => void) => () => void) | undefined;
}

export interface HandshakeCfSessionResult {
  readonly aborted: boolean;
  readonly sessionId: string;
  readonly bootstrapDc: MinimalDataChannel | null;
  readonly inputsDc: MinimalDataChannel | null;
  readonly controlDc: MinimalDataChannel | null;
}

const ABORTED_RESULT: HandshakeCfSessionResult = {
  aborted: true,
  sessionId: '',
  bootstrapDc: null,
  inputsDc: null,
  controlDc: null,
};

function isRetryableHttpStatus(status: number): boolean {
  return status === 409 || status === 425 || status === 429 || status >= 500;
}

function waitRetryDelay(
  delayMs: number,
  signal: AbortSignal,
  scheduleRetry: (delayMs: number, fn: () => void) => () => void,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let cancelTimer = () => {};
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cancelTimer();
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    cancelTimer = scheduleRetry(delayMs, () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    });
  });
}

/** Runs Cloudflare Realtime session negotiation (`sessions/new` with SDP offer for players, empty POST for watchers). */
export async function establishCfRealtimeSession(
  p: HandshakeCfSessionParams,
  onInputs: (data: DataChannelPayload) => void,
  onControl: (data: DataChannelPayload) => void,
  onControlBufferLow: () => void,
): Promise<HandshakeCfSessionResult> {
  if (p.role === 'watcher') {
    const res = await p.fetchImpl(`${p.baseUrl}/sessions/new`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p.token}` },
      signal: p.signal,
    });
    if (p.isAborted()) return ABORTED_RESULT;
    if (!res.ok) throw new Error(`Cloudflare Realtime session creation failed (HTTP ${res.status})`);
    const parsed = CfNewSessionResponseSchema.parse(await res.json());
    if (p.isAborted()) return ABORTED_RESULT;
    return { aborted: false, sessionId: parsed.sessionId, bootstrapDc: null, inputsDc: null, controlDc: null };
  }

  const authHeaders = { Authorization: `Bearer ${p.token}`, 'Content-Type': 'application/json' };
  const bootstrapDc = p.pc.createDataChannel('_bootstrap', { ordered: true });
  const abortWithClose = () => {
    bootstrapDc.close();
    return ABORTED_RESULT;
  };
  try {
    const offer = await p.pc.createOffer();
    if (p.isAborted()) return abortWithClose();
    await p.pc.setLocalDescription(offer);
    if (p.isAborted()) return abortWithClose();

    const res = await p.fetchImpl(`${p.baseUrl}/sessions/new`, {
      method: 'POST',
      headers: authHeaders,
      signal: p.signal,
      body: JSON.stringify({ sessionDescription: { type: 'offer', sdp: offer.sdp ?? '' } }),
    });
    if (p.isAborted()) return abortWithClose();
    if (!res.ok) throw new Error(`Cloudflare Realtime session creation failed (HTTP ${res.status})`);
    const parsedSession = CfNewSessionResponseSchema.parse(await res.json());
    if (p.isAborted()) return abortWithClose();
    if (!parsedSession.sessionDescription) {
      throw new Error('Cloudflare Realtime session creation omitted SDP answer');
    }
    const { sessionId } = parsedSession;
    await p.pc.setRemoteDescription(parsedSession.sessionDescription);
    if (p.isAborted()) return abortWithClose();

    const scheduleRetry = p.scheduleRetry ?? scheduleRemoteRetry;
    let inputsAlloc: CfDataChannelAllocation | undefined;
    let controlAlloc: CfDataChannelAllocation | undefined;
    for (let attempt = 0; attempt <= LOCAL_DC_RETRY_BACKOFF_MS.length; attempt += 1) {
      const requestedChannels: Array<{ location: 'local'; dataChannelName: 'inputs' | 'control' }> = [];
      if (!inputsAlloc) requestedChannels.push({ location: 'local', dataChannelName: 'inputs' });
      if (!controlAlloc) requestedChannels.push({ location: 'local', dataChannelName: 'control' });

      const dcRes = await p.fetchImpl(`${p.baseUrl}/sessions/${encodeURIComponent(sessionId)}/datachannels/new`, {
        method: 'POST',
        headers: authHeaders,
        signal: p.signal,
        body: JSON.stringify({ dataChannels: requestedChannels }),
      });
      if (p.isAborted()) return abortWithClose();
      if (!dcRes.ok) {
        const delayMs = LOCAL_DC_RETRY_BACKOFF_MS[attempt];
        if (isRetryableHttpStatus(dcRes.status) && delayMs !== undefined) {
          const ok = await waitRetryDelay(delayMs, p.signal, scheduleRetry);
          if (!ok || p.isAborted()) return abortWithClose();
          continue;
        }
        throw new Error(`Cloudflare Realtime DataChannel allocation failed (HTTP ${dcRes.status})`);
      }

      const rawParsed = CfDataChannelBatchSchema.safeParse(await dcRes.json());
      if (p.isAborted()) return abortWithClose();
      if (!rawParsed.success) throw new Error('Cloudflare Realtime DataChannel response had unexpected shape');
      const parsed = extractAllocatedDataChannels(rawParsed.data);
      inputsAlloc = parsed.inputs ?? inputsAlloc;
      controlAlloc = parsed.control ?? controlAlloc;
      if (inputsAlloc && controlAlloc) break;
      if (parsed.firstError?.errorCode === 'repeated_local_track_error') {
        throw new CfDataChannelApiError(parsed.firstError.errorCode, parsed.firstError.errorDescription);
      }

      const delayMs = LOCAL_DC_RETRY_BACKOFF_MS[attempt];
      if (parsed.firstError && delayMs !== undefined) {
        const ok = await waitRetryDelay(delayMs, p.signal, scheduleRetry);
        if (!ok || p.isAborted()) return abortWithClose();
        continue;
      }
      throw parsed.firstError
        ? new CfDataChannelApiError(parsed.firstError.errorCode, parsed.firstError.errorDescription)
        : new Error('Cloudflare Realtime response omitted required inputs/control DataChannel IDs');
    }
    if (!inputsAlloc || !controlAlloc) {
      throw new Error('Cloudflare Realtime response omitted required inputs/control DataChannel IDs');
    }

    let inputsDc: MinimalDataChannel;
    try {
      inputsDc = p.pc.createDataChannel('inputs', {
        negotiated: true,
        id: inputsAlloc.id,
        ordered: false,
        maxRetransmits: 0,
      });
    } catch {
      inputsDc = p.pc.createDataChannel('inputs', {
        negotiated: true,
        id: inputsAlloc.id,
        ordered: true,
      });
    }
    inputsDc.binaryType = 'arraybuffer';
    inputsDc.onmessage = (ev) => onInputs(ev.data);

    const controlDc = p.pc.createDataChannel('control', { negotiated: true, id: controlAlloc.id, ordered: true });
    controlDc.binaryType = 'arraybuffer';
    controlDc.bufferedAmountLowThreshold = DEFAULT_LOW_WATER_BYTES;
    controlDc.onbufferedamountlow = onControlBufferLow;
    controlDc.onmessage = (ev) => onControl(ev.data);
    return { aborted: false, sessionId, bootstrapDc, inputsDc, controlDc };
  } catch (err) {
    bootstrapDc.close();
    throw err;
  }
}
