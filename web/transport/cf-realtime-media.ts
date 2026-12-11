import { z } from '../../shared/zod-jitless.ts';
import {
  CfSessionDescriptionSchema,
  createTimedRequestScope,
  type MinimalPeerConnection,
  type MinimalRtpTransceiver,
} from './cf-realtime-channels.ts';
import type {
  SfuMediaSenderLike,
  SfuMediaTrackLike,
  SfuPublishedTrack,
  SfuRemoteMediaEvent,
  SfuRemoteStreamLike,
} from './sfu-adapter.ts';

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

/** Normalizes SDP so every `m=` section resolves to `a=recvonly` or `a=inactive` (`validateSpectatorRenegotiateSdp`). */
export function ensureRecvOnlySdp(sdp: string): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  return sdp
    .split(/(?=^m=)/m)
    .map((sec, i) => {
      if (i === 0) return sec.replace(/^a=(sendrecv|sendonly)[ \t]*(?:\r?\n|$)/gim, '');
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

async function sendLocalAnswer(p: CfMediaRequestBase, s: TimedScope, recvOnly: boolean): Promise<boolean> {
  if (!p.pc.createAnswer) throw new Error('PeerConnection does not support createAnswer');
  const raw = await race(p.pc.createAnswer(), s);
  if (p.isAborted()) return false;
  const sdp = recvOnly ? ensureRecvOnlySdp(raw.sdp ?? '') : (raw.sdp ?? '');
  await race(p.pc.setLocalDescription({ type: 'answer', sdp }), s);
  await putReneg(p, 'answer', sdp, s);
  return !p.isAborted();
}

export async function publishCfMediaTracks(
  p: CfMediaRequestBase & { readonly tracks: readonly SfuMediaTrackLike[] },
  transceiversOut?: MinimalRtpTransceiver[],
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
  const isDone = () => p.isAborted() || Boolean(p.isSuperseded?.());
  const stopSuperseded = () => unpublishCfMediaTracks(created, p).catch(() => {});
  const s = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime publishMediaTracks');
  try {
    for (const track of p.tracks) created.push(p.pc.addTransceiver(track, { direction: 'sendonly' }));
    const offer = await race(p.pc.createOffer(), s);
    if (isDone()) return (await stopSuperseded(), []);
    await race(p.pc.setLocalDescription(offer), s);
    if (isDone()) return (await stopSuperseded(), []);
    const reqTracks: CfMediaTrackSpec[] = created.map((tx, i) => ({
      location: 'local',
      mid: tx.mid ?? String(i),
      trackName: names[i] ?? `kaillera-track-${i}`,
    }));
    const req = JSON.stringify({ sessionDescription: { type: 'offer', sdp: offer.sdp ?? '' }, tracks: reqTracks });
    const parsed = await postTracksNew(p, req, s);
    if (!parsed || isDone()) return (await stopSuperseded(), []);
    if (parsed.sessionDescription) await race(p.pc.setRemoteDescription(parsed.sessionDescription), s);
    if (isDone()) return (await stopSuperseded(), []);
    if (parsed.sessionDescription?.type === 'offer') await sendLocalAnswer(p, s, false);
    if (isDone()) return (await stopSuperseded(), []);
    if (parsed.requiresImmediateRenegotiation) {
      const renegOffer = await race(p.pc.createOffer(), s);
      if (isDone()) return (await stopSuperseded(), []);
      await race(p.pc.setLocalDescription(renegOffer), s);
      if (isDone()) return (await stopSuperseded(), []);
      const rRaw = await putReneg(p, 'offer', renegOffer.sdp ?? '', s);
      if (isDone()) return (await stopSuperseded(), []);
      const rp = rRaw ? CfRenegotiateResponseSchema.safeParse(rRaw) : null;
      if (rp?.success && rp.data.sessionDescription) {
        await race(p.pc.setRemoteDescription(rp.data.sessionDescription), s);
        if (!isDone() && rp.data.sessionDescription.type === 'offer') await sendLocalAnswer(p, s, false);
      }
    }
    if (isDone()) return (await stopSuperseded(), []);
    transceiversOut?.push(...created);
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

export async function subscribeCfRemoteMedia(
  p: CfMediaRequestBase,
  publisherSessionId: string,
  publisherSlot: number,
  trackNames: readonly string[],
  onBindPublisher: (pub: { readonly slot: number; readonly sessionId: string } | null) => void,
): Promise<boolean> {
  if (trackNames.length === 0 || p.isAborted()) return false;
  if (!p.pc.createAnswer) throw new Error('PeerConnection does not support createAnswer');
  const s = createTimedRequestScope(p.timeoutMs, p.signal, 'Cloudflare Realtime subscribeRemoteMedia');
  try {
    const tracks: CfMediaTrackSpec[] = trackNames.map((trackName) => ({
      location: 'remote',
      sessionId: publisherSessionId,
      trackName,
    }));
    const parsed = await postTracksNew(p, JSON.stringify({ tracks }), s);
    if (!parsed) return false;
    if (parsed.sessionDescription?.type !== 'offer') {
      throw new Error('Cloudflare Realtime remote media response omitted SDP offer');
    }
    onBindPublisher({ slot: publisherSlot, sessionId: publisherSessionId });
    await race(p.pc.setRemoteDescription(parsed.sessionDescription), s);
    const ok = !p.isAborted() && (await sendLocalAnswer(p, s, true));
    if (!ok) onBindPublisher(null);
    return ok;
  } catch (err) {
    onBindPublisher(null);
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
    runBoundedReplaceTrack(tx.sender, null, ctx?.timeoutMs, ctx?.signal, ctx?.isAborted ?? (() => false)).finally(() =>
      tx.stop?.(),
    );
  await Promise.all(txs.map(stopOne));
}

export function createCfMediaState() {
  const handlers = new Set<(event: SfuRemoteMediaEvent) => void>();
  let txs: MinimalRtpTransceiver[] = [];
  let pub: { readonly slot: number; readonly sessionId: string } | null = null;
  let [pubGen, subGen, publishing] = [0, 0, false];
  return {
    reset(pc: MinimalPeerConnection | null) {
      [pubGen, subGen, publishing] = [pubGen + 1, subGen + 1, false];
      for (const tx of txs) tx.stop?.();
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
        return await publishCfMediaTracks({ ...ctx, tracks, isSuperseded: () => gen !== pubGen }, txs);
      } finally {
        if (gen === pubGen) publishing = false;
      }
    },
    unpublish: (ctx: CfMediaRequestBase | null) => {
      [pubGen, publishing] = [pubGen + 1, false];
      const list = txs;
      txs = [];
      return unpublishCfMediaTracks(list, ctx);
    },
    subscribe(ctx: CfMediaRequestBase | null, sid: string, slot: number, names: readonly string[]) {
      if (!ctx) return Promise.resolve(false);
      const gen = ++subGen;
      return subscribeCfRemoteMedia(
        ctx,
        sid,
        slot,
        names,
        (p) => void (!ctx.isAborted() && gen === subGen && (pub = p)),
      );
    },
  };
}
