import {
  CfNewDataChannelsResponseSchema,
  CfNewSessionResponseSchema,
  DEFAULT_LOW_WATER_BYTES,
  type DataChannelPayload,
  type MinimalDataChannel,
  type MinimalPeerConnection,
} from './cf-realtime-channels.ts';

export interface HandshakeCfSessionParams {
  readonly pc: MinimalPeerConnection;
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly token: string;
  readonly role: 'player' | 'watcher';
  readonly signal: AbortSignal;
  readonly isAborted: () => boolean;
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

    const dcRes = await p.fetchImpl(`${p.baseUrl}/sessions/${encodeURIComponent(sessionId)}/datachannels/new`, {
      method: 'POST',
      headers: authHeaders,
      signal: p.signal,
      body: JSON.stringify({
        dataChannels: [
          { location: 'local', dataChannelName: 'inputs' },
          { location: 'local', dataChannelName: 'control' },
        ],
      }),
    });
    if (p.isAborted()) return abortWithClose();
    if (!dcRes.ok) throw new Error(`Cloudflare Realtime DataChannel allocation failed (HTTP ${dcRes.status})`);
    const { dataChannels } = CfNewDataChannelsResponseSchema.parse(await dcRes.json());
    if (p.isAborted()) return abortWithClose();
    const inputsAlloc = dataChannels.find((ch) => ch.dataChannelName === 'inputs');
    const controlAlloc = dataChannels.find((ch) => ch.dataChannelName === 'control');
    if (!inputsAlloc || !controlAlloc) {
      throw new Error('Cloudflare Realtime response omitted required inputs/control DataChannel IDs');
    }

    const inputsDc = p.pc.createDataChannel('inputs', {
      negotiated: true,
      id: inputsAlloc.id,
      ordered: false,
      maxRetransmits: 0,
    });
    inputsDc.binaryType = 'arraybuffer';
    inputsDc.onmessage = (ev) => onInputs(ev.data);

    const controlDc = p.pc.createDataChannel('control', { negotiated: true, id: controlAlloc.id, ordered: true });
    controlDc.bufferedAmountLowThreshold = DEFAULT_LOW_WATER_BYTES;
    controlDc.onbufferedamountlow = onControlBufferLow;
    controlDc.onmessage = (ev) => onControl(ev.data);
    return { aborted: false, sessionId, bootstrapDc, inputsDc, controlDc };
  } catch (err) {
    bootstrapDc.close();
    throw err;
  }
}
