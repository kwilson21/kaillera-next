/**
 * IN-PAGE LOOPBACK SFU STAND-IN (browser ES module, served to the gate pages).
 *
 * This is NOT a real SFU and its numbers are NOT G6/G12 evidence. It exists so the gate runners (and their K4 seeded
 * mutants) can be exercised end to end on machines with no route to a LiveKit server or Cloudflare Realtime. It is
 * only used when the runner is started with `KN_G6_SFU=loopback` / `KN_G12_SFU=loopback`; otherwise the runners
 * fail closed when the real LiveKit server is unreachable.
 *
 * What is real: every hop is a genuine Chromium `RTCPeerConnection` (ICE + DTLS + SCTP / SRTP) over the loopback
 * interface, with real `bufferedAmount`, real message-size limits and, for media, a real decode + re-encode in the
 * middle node, i.e. the same client -> server -> client topology as an SFU. What is fake: the middle node is a
 * second `RTCPeerConnection` in the same page, not a media server, so it adds no network latency.
 */

const NO_ICE = { iceServers: [] };
const OPEN_TIMEOUT_MS = 10_000;

function once(target, type) {
  return new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));
}

/** Resolves when `dc` is open. No timer of its own: `createPcPair`'s single deadline bounds it. */
function waitOpen(dc) {
  return dc.readyState === 'open' ? Promise.resolve() : once(dc, 'open');
}

/**
 * Connects two same-page peers with the given DataChannels (`[{ label, init }]`) and returns both ends:
 * `a[label]` on peer A (creator), `b[label]` on peer B. `configure(pcA, pcB)` runs before negotiation
 * (e.g. to add media tracks). Resolves once every channel is open on both sides.
 *
 * Negotiation, channel discovery and channel open share ONE wall-clock deadline (`OPEN_TIMEOUT_MS`). If it expires,
 * or any step throws, both PeerConnections are closed before the error propagates, so a failed ICE/DTLS setup
 * rejects instead of hanging and leaves nothing behind (AGENTS.md:24).
 */
export async function createPcPair(channelSpecs, configure) {
  const pcA = new RTCPeerConnection(NO_ICE);
  const pcB = new RTCPeerConnection(NO_ICE);
  const a = {};
  const b = {};
  const close = () => {
    for (const dc of [...Object.values(a), ...Object.values(b)]) dc.close();
    pcA.close();
    pcB.close();
  };
  try {
    pcA.onicecandidate = (e) => {
      if (e.candidate) pcB.addIceCandidate(e.candidate).catch(() => {});
    };
    pcB.onicecandidate = (e) => {
      if (e.candidate) pcA.addIceCandidate(e.candidate).catch(() => {});
    };

    let remaining = channelSpecs.length;
    const bChannelsReady = new Promise((resolve) => {
      if (remaining === 0) resolve();
      pcB.ondatachannel = (e) => {
        e.channel.binaryType = 'arraybuffer';
        b[e.channel.label] = e.channel;
        remaining -= 1;
        if (remaining === 0) resolve();
      };
    });
    for (const spec of channelSpecs) {
      const dc = pcA.createDataChannel(spec.label, spec.init);
      dc.binaryType = 'arraybuffer';
      a[spec.label] = dc;
    }
    if (configure) configure(pcA, pcB);

    await withTimeout(
      (async () => {
        const offer = await pcA.createOffer();
        await pcA.setLocalDescription(offer);
        await pcB.setRemoteDescription(offer);
        const answer = await pcB.createAnswer();
        await pcB.setLocalDescription(answer);
        await pcA.setRemoteDescription(answer);
        await bChannelsReady;
        await Promise.all([...Object.values(a), ...Object.values(b)].map(waitOpen));
      })(),
      OPEN_TIMEOUT_MS,
      'loopback PeerConnection pair (negotiation, DataChannel discovery and open)',
    );
  } catch (err) {
    close();
    throw err;
  }
  return { pcA, pcB, a, b, close };
}

export const LOOPBACK_CHANNELS = [
  { label: 'lossy', init: { ordered: false, maxRetransmits: 0 } },
  { label: 'reliable', init: { ordered: true } },
];

/** Fan-out node: one real PeerConnection pair per client; a client's packet is forwarded to every OTHER client. */
export class LoopbackSfuHub {
  constructor(maxPacketBytes) {
    this.maxPacketBytes = maxPacketBytes;
    this.members = new Map();
    this.nextId = 1;
    this.forwarded = 0;
    this.droppedOversize = 0;
  }

  async join() {
    const id = this.nextId++;
    const pair = await createPcPair(LOOPBACK_CHANNELS);
    for (const label of Object.keys(pair.b)) {
      pair.b[label].onmessage = (ev) => this.forward(id, label, ev.data);
    }
    this.members.set(id, pair);
    return { id, channels: pair.a };
  }

  forward(fromId, label, data) {
    if (data.byteLength > this.maxPacketBytes) {
      this.droppedOversize += 1; // like a real SFU packet cap: the oversize packet does not survive
      return;
    }
    for (const [id, pair] of this.members) {
      if (id === fromId) continue;
      const dc = pair.b[label];
      if (dc.readyState === 'open') {
        dc.send(data);
        this.forwarded += 1;
      }
    }
  }

  leave(id) {
    this.members.get(id)?.close();
    this.members.delete(id);
  }
}

const HUBS = new Map();

function hubFor(roomName, maxPacketBytes) {
  let hub = HUBS.get(roomName);
  if (!hub) {
    hub = new LoopbackSfuHub(maxPacketBytes);
    HUBS.set(roomName, hub);
  }
  return hub;
}

export function getLoopbackHubStats() {
  return [...HUBS.entries()].map(([room, hub]) => ({
    room,
    forwarded: hub.forwarded,
    droppedOversize: hub.droppedOversize,
  }));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** `LiveKitRoomLike` (web/transport/livekit-adapter.ts) over the loopback hub: topic-framed packets, reliable/lossy. */
class LoopbackLiveKitRoom {
  constructor(maxPacketBytes) {
    this.maxPacketBytes = maxPacketBytes;
    this.hub = null;
    this.member = null;
    this.handlers = new Set();
  }

  async connect(url, token) {
    if (!url.startsWith('loopback://')) throw new Error(`LoopbackLiveKitRoom needs a loopback:// URL, got "${url}"`);
    if (!token) throw new Error('LoopbackLiveKitRoom requires a token');
    this.hub = hubFor(url.slice('loopback://'.length), this.maxPacketBytes);
    this.member = await this.hub.join();
    for (const label of ['lossy', 'reliable']) {
      this.member.channels[label].onmessage = (ev) => this.receive(new Uint8Array(ev.data));
    }
  }

  receive(frame) {
    const topicLen = frame[0] ?? 0;
    const topic = textDecoder.decode(frame.subarray(1, 1 + topicLen));
    const payload = frame.slice(1 + topicLen);
    for (const handler of this.handlers) handler(payload, topic);
  }

  async publishData(payload, options) {
    if (!this.member) throw new Error('LoopbackLiveKitRoom is not connected');
    const topic = textEncoder.encode(options.topic ?? '');
    const frame = new Uint8Array(1 + topic.byteLength + payload.byteLength);
    frame[0] = topic.byteLength;
    frame.set(topic, 1);
    frame.set(payload, 1 + topic.byteLength);
    const dc = this.member.channels[options.reliable ? 'reliable' : 'lossy'];
    if (dc.readyState === 'open') dc.send(frame);
  }

  onDataReceived(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onReconnecting() {
    return () => {};
  }

  onReconnected() {
    return () => {};
  }

  onDisconnected() {
    return () => {};
  }

  async disconnect() {
    if (this.hub && this.member) this.hub.leave(this.member.id);
    this.member = null;
  }
}

/** `loadLiveKit` option for `LiveKitAdapter`: the production adapter, but its room is the loopback hub. */
export function loopbackLiveKitLoader(maxPacketBytes) {
  return async () => ({ createRoom: () => new LoopbackLiveKitRoom(maxPacketBytes) });
}

/** Small page-side helpers shared by the G6 and G12 pages (they already import this module). */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Nearest-rank percentile, rounded to 3 decimals (page side; the Node-side twin is `percentile` in lib-gate-common). */
export const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(3));
};

export function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Loopback media relay for G12: host track -> relay PeerConnection -> second PeerConnection -> guest track.
 * The relay receives the host's MediaStreamTrack and re-publishes it (decode + re-encode inside Chromium) to the
 * guest, i.e. the same media topology as an SFU hop. Returns the guest-side `MediaStreamTrack`.
 */
export async function createLoopbackMediaRelay(hostTrack) {
  let inbound = null;
  let outbound = null;
  try {
    let onRelayTrack;
    const relayTrackArrived = new Promise((resolve) => {
      onRelayTrack = resolve;
    });
    inbound = await createPcPair([], (pcHost, pcRelayIn) => {
      pcHost.addTrack(hostTrack, new MediaStream([hostTrack]));
      pcRelayIn.ontrack = (ev) => onRelayTrack(ev.track);
    });
    const relayedTrack = await withTimeout(relayTrackArrived, OPEN_TIMEOUT_MS, 'loopback relay inbound track');

    let onGuestTrack;
    const guestTrackArrived = new Promise((resolve) => {
      onGuestTrack = resolve;
    });
    outbound = await createPcPair([], (pcRelayOut, pcGuest) => {
      pcRelayOut.addTrack(relayedTrack, new MediaStream([relayedTrack]));
      pcGuest.ontrack = (ev) => onGuestTrack(ev.track);
    });
    const guestTrack = await withTimeout(guestTrackArrived, OPEN_TIMEOUT_MS, 'loopback relay outbound track');
    const relayInbound = inbound;
    const relayOutbound = outbound;
    return {
      guestTrack,
      close() {
        relayInbound.close();
        relayOutbound.close();
      },
    };
  } catch (err) {
    inbound?.close();
    outbound?.close();
    throw err;
  }
}
