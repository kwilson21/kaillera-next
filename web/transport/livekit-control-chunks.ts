import { createTimedRequestScope } from './cf-realtime-channels.ts';
import type { SfuMediaSenderLike, SfuMediaTrackLike, SfuPublishedTrack, SfuRemoteMediaEvent } from './sfu-adapter.ts';
import type { LiveKitRoomLike } from './livekit-adapter.ts';

export interface LiveKitPublishedEntry {
  readonly track: SfuMediaTrackLike;
  readonly sender: SfuMediaSenderLike | null;
}

type LkPub = { readonly mediaStreamTrack: MediaStreamTrack; replaceTrack(n: MediaStreamTrack): Promise<object> };
export interface LiveKitSdkOverride<TEv extends string = string> {
  readonly Room: new () => {
    connect(u: string, t: string): Promise<void>;
    disconnect(): Promise<void>;
    on(e: TEv, h: (...args: never[]) => void): void;
    off(e: TEv, h: (...args: never[]) => void): void;
    localParticipant: {
      publishData(d: Uint8Array<ArrayBuffer>, o?: { reliable?: boolean; topic?: string }): Promise<void>;
      publishTrack(t: MediaStreamTrack, o?: { name?: string }): Promise<{ readonly track?: LkPub | undefined }>;
      unpublishTrack(t: MediaStreamTrack, stopOnUnpublish?: boolean): Promise<object | undefined>;
    };
  };
  readonly RoomEvent: Record<'Reconnecting' | 'Reconnected' | 'Disconnected' | 'DataReceived' | 'TrackSubscribed', TEv>;
}

export const LIVEKIT_CONTROL_CHUNK_BYTES = 32_768;
const CHUNK_HDR = 8;
const [MAGIC_0, MAGIC_1, MAGIC_2, MAX_PENDING, MAX_CHUNKS] = [0x00, 0x4b, 0x4e, 32, 64];

export interface PendingControlChunkEntry {
  readonly total: number;
  readonly parts: Map<number, Uint8Array>;
}

export function encodeLiveKitControlFrames(
  raw: Uint8Array,
  slot: number,
  msgId: number,
): readonly Uint8Array<ArrayBuffer>[] {
  if (raw.byteLength <= LIVEKIT_CONTROL_CHUNK_BYTES) {
    const f = new Uint8Array(new ArrayBuffer(raw.byteLength));
    return (f.set(raw), [f]);
  }
  const total = Math.ceil(raw.byteLength / LIVEKIT_CONTROL_CHUNK_BYTES);
  if (total > MAX_CHUNKS) return [];
  return Array.from({ length: total }, (_, i) => {
    const start = i * LIVEKIT_CONTROL_CHUNK_BYTES;
    const chunk = raw.subarray(start, start + LIVEKIT_CONTROL_CHUNK_BYTES);
    const f = new Uint8Array(new ArrayBuffer(CHUNK_HDR + chunk.byteLength));
    f.set([MAGIC_0, MAGIC_1, MAGIC_2, slot & 0x03, (msgId >> 8) & 0xff, msgId & 0xff, i & 0xff, total & 0xff]);
    return (f.set(chunk, CHUNK_HDR), f);
  });
}

export function parseLiveKitSlotFromIdentity(identity: string): number | null {
  const m = /:([0-3]):(?:host|player|streaming-guest|spectator)$/.exec(identity);
  return m ? Number(m[1]) : null;
}

export function extractLiveKitIdentityPrefix(token: string): string | null {
  const rawPayload = token.split('.')[1];
  if (!rawPayload) return null;
  try {
    const b64 = rawPayload.replaceAll('-', '+').replaceAll('_', '/');
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
    const parsed: unknown = JSON.parse(globalThis.atob(padded));
    if (typeof parsed !== 'object' || parsed === null || !('sub' in parsed) || typeof parsed.sub !== 'string') {
      return null;
    }
    const match = /^([A-Za-z0-9]{3,16}:\d+):[0-3]:(?:host|player|streaming-guest|spectator)$/.exec(parsed.sub);
    return match ? `${match[1]}:` : null;
  } catch {
    return null;
  }
}

export function reassembleLiveKitControlChunk(
  p: Map<string, PendingControlChunkEntry>,
  buf: Uint8Array,
  verifiedSlot?: number | null,
): Uint8Array | null {
  if (buf.byteLength < CHUNK_HDR || buf[0] !== MAGIC_0 || buf[1] !== MAGIC_1 || buf[2] !== MAGIC_2) return buf;
  const [claimedSlot, msgId, idx, total] = [
    (buf[3] ?? 0) & 0x03,
    ((buf[4] ?? 0) << 8) | (buf[5] ?? 0),
    buf[6] ?? 0,
    buf[7] ?? 0,
  ];
  const slot = verifiedSlot ?? claimedSlot;
  if (total === 0 || total > MAX_CHUNKS || idx >= total) return null;
  const key = `${slot}:${msgId}`;
  let entry = p.get(key);
  if (!entry) {
    if (p.size >= MAX_PENDING) p.delete(p.keys().next().value ?? '');
    p.set(key, (entry = { total, parts: new Map() }));
  }
  if (entry.total !== total) return null;
  entry.parts.set(idx, buf.slice(CHUNK_HDR));
  if (entry.parts.size < total) return null;
  p.delete(key);
  const parts = Array.from({ length: total }, (_, i) => entry.parts.get(i));
  if (parts.some((x) => !x)) return null;
  const merged = new Uint8Array(parts.reduce((acc, x) => acc + (x?.byteLength ?? 0), 0));
  for (let off = 0, i = 0; i < total; i += 1) {
    const part = parts[i];
    if (!part) continue;
    merged.set(part, off);
    off += part.byteLength;
  }
  return merged;
}

export function asMediaStreamTrack(track: SfuMediaTrackLike): MediaStreamTrack | null {
  return typeof MediaStreamTrack !== 'undefined' && track instanceof MediaStreamTrack ? track : null;
}

export async function withLiveKitDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  work.catch(() => {});
  const scope = createTimedRequestScope(timeoutMs, undefined, `LiveKit ${label}`);
  try {
    return await Promise.race([work, scope.abortPromise]);
  } catch (err) {
    if (scope.isTimedOut()) throw new Error(`LiveKit ${label} timed out after ${scope.deadlineMs}ms`);
    throw err;
  } finally {
    scope.cleanup();
  }
}

export function emitLiveKitSubscribedTrack(
  handlers: ReadonlySet<(ev: SfuRemoteMediaEvent) => void>,
  track: SfuMediaTrackLike,
  id: string,
): void {
  const ev: SfuRemoteMediaEvent = { slot: parseLiveKitSlotFromIdentity(id) ?? -1, sessionId: id, track, stream: null };
  for (const h of handlers) h(ev);
}

export async function unpublishLiveKitMediaList(
  room: LiveKitRoomLike | null,
  entries: readonly LiveKitPublishedEntry[],
  timeoutMs: number,
  isStale: () => boolean,
): Promise<void> {
  if (!room?.unpublishTrack || entries.length === 0) return;
  await Promise.all(
    entries.map((e) => {
      const cur = e.sender ? e.sender.track : e.track;
      return !cur || isStale() || !room.unpublishTrack
        ? Promise.resolve()
        : withLiveKitDeadline(room.unpublishTrack(cur), timeoutMs, 'unpublishTrack').catch(() => {});
    }),
  );
}

export async function publishLiveKitMediaList(
  room: LiveKitRoomLike,
  tracks: readonly SfuMediaTrackLike[],
  timeoutMs: number,
  isStale: () => boolean,
  out: LiveKitPublishedEntry[],
): Promise<readonly SfuPublishedTrack[]> {
  const counts = new Map<string, number>();
  const created: LiveKitPublishedEntry[] = [];
  const published: SfuPublishedTrack[] = [];
  const cleanupTrack = (t: SfuMediaTrackLike) => {
    t.stop();
    if (room.unpublishTrack)
      void withLiveKitDeadline(room.unpublishTrack(t), timeoutMs, 'unpublishTrack').catch(() => {});
  };
  const rollback = () => (
    created.forEach((e) => (e.sender?.track ?? e.track).stop()),
    unpublishLiveKitMediaList(room, created, timeoutMs, () => false)
  );
  const unpub = (t: SfuMediaTrackLike) => {
    if (room.unpublishTrack)
      void withLiveKitDeadline(room.unpublishTrack(t), timeoutMs, 'unpublishTrack').catch(() => {});
  };
  const wrapSender = (raw: SfuMediaSenderLike | null): SfuMediaSenderLike | null => {
    if (!raw) return null;
    let replaceGen = 0;
    return {
      get track() {
        return raw.track;
      },
      async replaceTrack(withTrack) {
        const opGen = ++replaceGen;
        if (withTrack === null) {
          if (!isStale()) await withLiveKitDeadline(raw.replaceTrack(null), timeoutMs, 'replaceTrack');
          return;
        }
        if (isStale()) return;
        let timedOut = false;
        const cleanupLate = () => {
          if (timedOut && !isStale() && opGen === replaceGen) {
            void withLiveKitDeadline(raw.replaceTrack(null), timeoutMs, 'replaceTrack').catch(() => {});
          } else if (timedOut || isStale() || opGen !== replaceGen) {
            unpub(withTrack);
          }
        };
        const p = raw.replaceTrack(withTrack).then(cleanupLate, (err) => {
          cleanupLate();
          throw err;
        });
        await withLiveKitDeadline(p, timeoutMs, 'replaceTrack').catch((err) => {
          timedOut = true;
          throw err;
        });
        if (!isStale() && opGen !== replaceGen && raw.track === withTrack) {
          await withLiveKitDeadline(raw.replaceTrack(null), timeoutMs, 'replaceTrack').catch(() => {});
        }
      },
    };
  };
  try {
    for (const track of tracks) {
      if (isStale()) return (await rollback(), []);
      const kind = track.kind === 'audio' ? 'audio' : 'video';
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      const trackName = n === 1 ? `kaillera-${kind}` : `kaillera-${kind}-${n}`;
      let timedOut = false;
      const pubPromise = room.publishTrack
        ? room.publishTrack(track, { name: trackName }).then(
            (s) => {
              if (timedOut || isStale()) cleanupTrack(s?.track ?? track);
              return s;
            },
            (err) => {
              if (timedOut || isStale()) track.stop();
              throw err;
            },
          )
        : null;
      const sender = pubPromise
        ? await withLiveKitDeadline(pubPromise, timeoutMs, 'publishTrack').catch((err) => {
            timedOut = true;
            track.stop();
            throw err;
          })
        : null;
      const wrapped = wrapSender(sender);
      created.push({ track, sender: wrapped });
      if (isStale()) return (await rollback(), []);
      published.push({ kind, trackName, mid: null, sender: wrapped });
    }
    return (out.push(...created), published);
  } catch (err) {
    await rollback();
    throw err;
  }
}
