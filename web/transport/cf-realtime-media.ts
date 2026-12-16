import { tuneVideoOfferSdp, tuneVideoSenderParameters } from '../streaming/video-tuning.ts';
import { z } from '../../shared/zod-jitless.ts';
import {
  CfSessionDescriptionSchema,
  createTimedRequestScope,
  type MinimalPeerConnection,
  type MinimalRtpTransceiver,
} from './cf-realtime-channels.ts';
import {
  extractRtcStreamingStats,
  type SfuMediaSenderLike,
  type SfuMediaTrackLike,
  type SfuPublishedTrack,
  type SfuRemoteMediaEvent,
  type SfuRemoteStreamLike,
} from './sfu-adapter.ts';

export interface LowLatencyReceiverLike {
  playoutDelayHint?: number | undefined;
  jitterBufferTarget?: number | null | undefined;
}

/** Minimizes WebRTC playout delay and jitter buffer target on an incoming track receiver. */
export function applyLowLatencyReceiver(receiver: LowLatencyReceiverLike | null | undefined): void {
  if (!receiver) return;
  try {
    receiver.playoutDelayHint = 0;
  } catch {
    /* ignore unsupported playoutDelayHint */
  }
  if ('jitterBufferTarget' in receiver) {
    try {
      receiver.jitterBufferTarget = 0;
    } catch {
      /* ignore unsupported jitterBufferTarget */
    }
  }
}

/** Samples active candidate-pair RTT (ms) from a PeerConnection's `getStats()` report. */
export async function sampleCfStatsRttMs(pc: MinimalPeerConnection | null): Promise<number | null> {
  if (!pc?.getStats) return null;
  try {
    const parsed = extractRtcStreamingStats(await pc.getStats(), null);
    return parsed?.stats.rttMs ?? null;
  } catch {
    return null;
  }
}

export interface CfMediaTrackSpec {
  readonly location: 'local' | 'remote';
  readonly mid?: string;
  readonly trackName: string;
  readonly sessionId?: string;
}
const TrackResp = z.object({
  location: z.enum(['local', 'remote']).optional(),
  mid: z.string().optional(),
  trackName: z.string().min(1),
  errorCode: z.string().optional(),
  errorDescription: z.string().optional(),
});
export const CfTracksNewResponseSchema = z.object({
  requiresImmediateRenegotiation: z.boolean().optional(),
  sessionDescription: CfSessionDescriptionSchema.optional(),
  tracks: z.array(TrackResp).optional(),
});
export const CfRenegotiateResponseSchema = z.object({ sessionDescription: CfSessionDescriptionSchema.optional() });

/** Normalizes non-published SDP `m=` sections to `a=recvonly` or `a=inactive` (`validateSpectatorRenegotiateSdp`). */
export function ensureRecvOnlySdp(sdp: string, publishedMids?: ReadonlySet<string>): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  return sdp
    .split(/(?=^m=)/m)
    .map((sec, i) => {
      if (i === 0) return sec.replace(/^a=(sendrecv|sendonly)[ \t]*(?:\r?\n|$)/gim, '');
      const mid = /^a=mid:([^\r\n\s]+)/im.exec(sec)?.[1];
      if (mid && publishedMids?.has(mid)) return sec;
      const dir = /^a=inactive[ \t]*\r?$/im.test(sec) ? 'a=inactive' : 'a=recvonly';
      const s = sec.replace(/^a=(sendrecv|sendonly|recvonly|inactive)[ \t]*(?:\r?\n|$)/gim, '');
      return s.endsWith('\n') || s.endsWith('\r') ? `${s}${dir}${eol}` : `${s}${eol}${dir}`;
    })
    .join('');
}

type TimedScope = ReturnType<typeof createTimedRequestScope>;
const race = <T>(p: Promise<T>, s: TimedScope): Promise<T> => (p.catch(() => {}), Promise.race([p, s.abortPromise]));
const abortOrTimeout = (s: TimedScope, aborted: () => boolean, label: string): boolean => {
  if (s.isTimedOut()) throw new Error(`Cloudflare Realtime ${label} timed out after ${s.deadlineMs}ms`);
  return aborted();
};

export async function runBoundedReplaceTrack(
  sender: SfuMediaSenderLike,
  withTrack: SfuMediaTrackLike | null,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  isAborted: () => boolean,
): Promise<void> {
  if (isAborted()) return;
  const s = createTimedRequestScope(timeoutMs, signal, 'Cloudflare Realtime replaceTrack');
  try {
    await race(sender.replaceTrack(withTrack), s);
  } catch (err) {
    if (!abortOrTimeout(s, isAborted, 'replaceTrack')) throw err;
  } finally {
    s.cleanup();
  }
}

export interface CfMediaRequestBase {
  readonly pc: MinimalPeerConnection;
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly authToken: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly isAborted: () => boolean;
  readonly isSuperseded?: (() => boolean) | undefined;
}

async function cfJson(
  p: CfMediaRequestBase,
  path: 'tracks/new' | 'renegotiate',
  method: 'POST' | 'PUT',
  body: string,
  s: TimedScope,
) {
  const url = `${p.baseUrl}/sessions/${encodeURIComponent(p.sessionId)}/${path}`;
  const headers = { Authorization: `Bearer ${p.authToken}`, 'Content-Type': 'application/json' };
  const res = await race(p.fetchImpl(url, { method, headers, signal: s.reqAbort.signal, body }), s);
  if (p.isAborted()) return null;
  if (!res.ok) throw new Error(`Cloudflare Realtime /${path} failed (HTTP ${res.status})`);
  return await race(res.json(), s);
}

async function postTracksNew(p: CfMediaRequestBase, body: string, s: TimedScope) {
  const raw = p.isAborted() ? null : await cfJson(p, 'tracks/new', 'POST', body, s);
  if (!raw || p.isAborted()) return null;
  const parsed = CfTracksNewResponseSchema.parse(raw);
  const err = parsed.tracks?.find((t) => t.errorCode);
  if (err) throw new Error(err.errorDescription ?? err.errorCode ?? 'Track allocation rejected');
  return parsed;
}

async function putReneg(p: CfMediaRequestBase, type: 'offer' | 'answer', sdp: string, s: TimedScope) {
  if (p.isAborted()) return null;
  return await cfJson(p, 'renegotiate', 'PUT', JSON.stringify({ sessionDescription: { type, sdp } }), s);
}

async function sendLocalAnswer(
  p: CfMediaRequestBase,
  s: TimedScope,
  recvOnly: boolean,
  publishedMids?: ReadonlySet<string>,
  isSuperseded?: () => boolean,
): Promise<boolean> {
  if (!p.pc.createAnswer) throw new Error('PeerConnection does not support createAnswer');
  const isDone = () => p.isAborted() || Boolean(isSuperseded?.()) || p.pc.signalingState === 'closed';
  const raw = await race(p.pc.createAnswer(), s);
  if (isDone()) return false;
  const sdp = recvOnly ? ensureRecvOnlySdp(raw.sdp ?? '', publishedMids) : (raw.sdp ?? '');
  await race(p.pc.setLocalDescription({ type: 'answer', sdp }), s);
  if (isDone()) return false;
  await putReneg(p, 'answer', sdp, s);
  return !isDone();
}

export interface CfTrackedTransceiver {
  readonly tx: MinimalRtpTransceiver;
  readonly mid: string | null;
}

export async function publishCfMediaTracks(
  p: CfMediaRequestBase & { readonly tracks: readonly SfuMediaTrackLike[] },
  transceiversOut?: CfTrackedTransceiver[],
): Promise<readonly SfuPublishedTrack[]> {
  if (p.tracks.length === 0 || p.isAborted()) return [];
  if (!p.pc.addTransceiver) throw new Error('PeerConnection does not support addTransceiver');
  const counts = new Map<string, number>();
  const names = p.tracks.map((t) => {
    const k = t.kind === 'audio' ? 'audio' : 'video';
    const n = (counts.get(k) ?? 0) + 1;
    return (counts.set(k, n), n === 1 ? `kaillera-${k}` : `kaillera-${k}-${n}`);
  });
  const created: MinimalRtpTransceiver[] = [];
  const stopSync = () => created.forEach((tx) => tx.stop?.());
  const isDone = () => p.isAborted() || Boolean(p.isSuperseded?.()) || p.pc.signalingState === 'closed';
  const stopSuperseded = () => unpublishCfMediaTracks(created, p).catch(() => {});
  const s = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime publishMediaTracks');
  try {
    for (const track of p.tracks) created.push(p.pc.addTransceiver(track, { direction: 'sendonly' }));
    const offer = await race(p.pc.createOffer(), s);
    if (isDone()) return (await stopSuperseded(), []);
    const offerSdp = tuneVideoOfferSdp(offer.sdp ?? '');
    await race(p.pc.setLocalDescription({ type: 'offer', sdp: offerSdp }), s);
    if (isDone()) return (await stopSuperseded(), []);
    const reqTracks: CfMediaTrackSpec[] = created.map((tx, i) => ({
      location: 'local',
      mid: tx.mid ?? String(i),
      trackName: names[i] ?? `kaillera-track-${i}`,
    }));
    const req = JSON.stringify({ sessionDescription: { type: 'offer', sdp: offerSdp }, tracks: reqTracks });
    const parsed = await postTracksNew(p, req, s);
    if (!parsed || isDone()) return (await stopSuperseded(), []);
    if (parsed.sessionDescription) await race(p.pc.setRemoteDescription(parsed.sessionDescription), s);
    if (isDone()) return (await stopSuperseded(), []);
    if (parsed.sessionDescription?.type === 'offer') await sendLocalAnswer(p, s, false);
    if (isDone()) return (await stopSuperseded(), []);
    if (parsed.requiresImmediateRenegotiation) {
      const renegOffer = await race(p.pc.createOffer(), s);
      if (isDone()) return (await stopSuperseded(), []);
      const renegSdp = tuneVideoOfferSdp(renegOffer.sdp ?? '');
      await race(p.pc.setLocalDescription({ type: 'offer', sdp: renegSdp }), s);
      if (isDone()) return (await stopSuperseded(), []);
      const rRaw = await putReneg(p, 'offer', renegSdp, s);
      if (isDone()) return (await stopSuperseded(), []);
      const rp = rRaw ? CfRenegotiateResponseSchema.safeParse(rRaw) : null;
      if (rp?.success && rp.data.sessionDescription) {
        await race(p.pc.setRemoteDescription(rp.data.sessionDescription), s);
        if (!isDone() && rp.data.sessionDescription.type === 'offer') await sendLocalAnswer(p, s, false);
      }
    }
    if (isDone()) return (await stopSuperseded(), []);
    for (let i = 0; i < created.length; i += 1) {
      if (p.tracks[i]?.kind === 'video') void tuneVideoSenderParameters(created[i]!.sender);
    }
    transceiversOut?.push(...created.map((tx, i) => ({ tx, mid: parsed.tracks?.[i]?.mid ?? tx.mid ?? null })));
    return created.map((tx, i) => ({
      kind: p.tracks[i]?.kind === 'audio' ? 'audio' : 'video',
      trackName: parsed.tracks?.[i]?.trackName ?? names[i] ?? `kaillera-track-${i}`,
      mid: parsed.tracks?.[i]?.mid ?? tx.mid,
      sender: {
        get track() {
          return tx.sender.track;
        },
        replaceTrack: (w) => runBoundedReplaceTrack(tx.sender, w, p.timeoutMs, p.signal, p.isAborted),
      },
    }));
  } catch (err) {
    stopSync();
    if (!abortOrTimeout(s, isDone, 'publishMediaTracks')) throw err;
    return [];
  } finally {
    s.cleanup();
  }
}

export interface SubscribeCfMediaHooks {
  readonly onBindPublisher: (pub: { readonly slot: number; readonly sessionId: string } | null) => void;
  readonly isSuperseded?: (() => boolean) | undefined;
  readonly runSdpOp?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  readonly getPublishedMids?: (() => ReadonlySet<string>) | undefined;
}

export async function subscribeCfRemoteMedia(
  p: CfMediaRequestBase,
  publisherSessionId: string,
  publisherSlot: number,
  trackNames: readonly string[],
  hooksOrBind: SubscribeCfMediaHooks | ((pub: { readonly slot: number; readonly sessionId: string } | null) => void),
): Promise<boolean> {
  const hooks: SubscribeCfMediaHooks =
    typeof hooksOrBind === 'function' ? { onBindPublisher: hooksOrBind } : hooksOrBind;
  if (trackNames.length === 0 || p.isAborted()) return false;
  if (!p.pc.createAnswer) throw new Error('PeerConnection does not support createAnswer');
  const isDone = () => p.isAborted() || Boolean(hooks.isSuperseded?.()) || p.pc.signalingState === 'closed';
  const runSdp = hooks.runSdpOp ?? (<T>(fn: () => Promise<T>) => fn());
  const s = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime subscribeRemoteMedia');
  try {
    const tracks: CfMediaTrackSpec[] = trackNames.map((trackName) => ({
      location: 'remote',
      sessionId: publisherSessionId,
      trackName,
    }));
    const parsed = await postTracksNew(p, JSON.stringify({ tracks }), s);
    if (!parsed || isDone()) return false;
    if (parsed.sessionDescription?.type !== 'offer') {
      throw new Error('Cloudflare Realtime remote media response omitted SDP offer');
    }
    const offerDesc = parsed.sessionDescription;
    return await runSdp(async () => {
      if (s.isTimedOut()) throw new Error(`Cloudflare Realtime subscribeRemoteMedia timed out after ${s.deadlineMs}ms`);
      if (isDone() || p.signal?.aborted) return false;
      hooks.onBindPublisher({ slot: publisherSlot, sessionId: publisherSessionId });
      await race(p.pc.setRemoteDescription(offerDesc), s);
      if (isDone()) return (hooks.onBindPublisher(null), false);
      const ok = !isDone() && (await sendLocalAnswer(p, s, true, hooks.getPublishedMids?.(), hooks.isSuperseded));
      if (!ok) hooks.onBindPublisher(null);
      return ok;
    });
  } catch (err) {
    hooks.onBindPublisher(null);
    if (!abortOrTimeout(s, p.isAborted, 'subscribeRemoteMedia')) throw err;
    return false;
  } finally {
    s.cleanup();
  }
}

export async function unpublishCfMediaTracks(
  txs: readonly MinimalRtpTransceiver[],
  ctx: CfMediaRequestBase | null,
): Promise<void> {
  const stopOne = (tx: MinimalRtpTransceiver) =>
    runBoundedReplaceTrack(tx.sender, null, ctx?.timeoutMs, ctx?.signal, ctx?.isAborted ?? (() => false)).finally(
      () => {
        try {
          tx.stop?.();
        } catch {
          // Ignore InvalidStateError if PeerConnection is already closed.
        }
      },
    );
  await Promise.all(txs.map(stopOne));
}

export function createCfMediaState() {
  const handlers = new Set<(event: SfuRemoteMediaEvent) => void>();
  let txs: CfTrackedTransceiver[] = [];
  let pub: { readonly slot: number; readonly sessionId: string } | null = null;
  let [pubGen, subGen, publishing] = [0, 0, false];
  let sdpLock: Promise<void> = Promise.resolve();
  const withSdpLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = sdpLock.then(fn, fn);
    sdpLock = run.then(
      () => {},
      () => {},
    );
    return run;
  };
  return {
    withSdpLock,
    reset(pc: MinimalPeerConnection | null) {
      [pubGen, subGen, publishing] = [pubGen + 1, subGen + 1, false];
      for (const entry of txs) {
        try {
          entry.tx.stop?.();
        } catch {
          // Ignore stop errors during teardown.
        }
      }
      [txs, pub] = [[], null];
      if (pc) pc.ontrack = null;
    },
    clearHandlers: () => handlers.clear(),
    onRemoteMedia: (h: (event: SfuRemoteMediaEvent) => void) => (handlers.add(h), () => void handlers.delete(h)),
    emitTrack(ev: { readonly track: SfuMediaTrackLike; readonly streams?: readonly SfuRemoteStreamLike[] }) {
      const e: SfuRemoteMediaEvent = {
        slot: pub?.slot ?? -1,
        sessionId: pub?.sessionId ?? null,
        track: ev.track,
        stream: ev.streams?.[0] ?? null,
      };
      for (const h of handlers) h(e);
    },
    async publish(ctx: CfMediaRequestBase | null, tracks: readonly SfuMediaTrackLike[]) {
      if (!ctx) throw new Error('CfRealtimeAdapter is not connected');
      if (publishing) throw new Error('CfRealtimeAdapter publishMediaTracks already in progress');
      const gen = ++pubGen;
      publishing = true;
      try {
        return await withSdpLock(() =>
          publishCfMediaTracks({ ...ctx, tracks, isSuperseded: () => gen !== pubGen }, txs),
        );
      } finally {
        if (gen === pubGen) publishing = false;
      }
    },
    unpublish: (ctx: CfMediaRequestBase | null) => {
      [pubGen, publishing] = [pubGen + 1, false];
      const list = txs.map((e) => e.tx);
      txs = [];
      return unpublishCfMediaTracks(list, ctx);
    },
    subscribe(ctx: CfMediaRequestBase | null, sid: string, slot: number, names: readonly string[]) {
      if (!ctx) return Promise.resolve(false);
      const gen = ++subGen;
      return subscribeCfRemoteMedia(ctx, sid, slot, names, {
        onBindPublisher: (p) => void (!ctx.isAborted() && gen === subGen && (pub = p)),
        isSuperseded: () => gen !== subGen,
        runSdpOp: withSdpLock,
        getPublishedMids: () => {
          const mids = new Set<string>();
          for (const entry of txs) {
            const m = entry.tx.mid ?? entry.mid;
            if (m) mids.add(m);
          }
          return mids;
        },
      });
    },
  };
}
