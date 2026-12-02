/**
 * WebRTC peer helpers: RTCPeerConnection creation, ICE candidate buffering
 * and the offer/answer exchange. Both engines use them, so the same WebRTC
 * plumbing is not written twice.
 */
import { reofferDelayMs } from '../streaming/reoffer.ts';
import { clientEvent } from './client-event.ts';
import { page } from './shared-globals.ts';

/** The Socket.IO client, as far as these helpers use it. */
export interface SignalSocket {
  emit: (event: 'webrtc-signal', payload: SignalPayload) => void;
}

interface SignalPayload {
  target: string;
  candidate?: RTCIceCandidate;
  offer?: RTCSessionDescriptionInit;
  answer?: RTCSessionDescriptionInit;
  /** The attempt the signal belongs to (web/src/attempt-id.ts). The rollback engine sets it. */
  attemptId?: { page: string; attempt: number } | null;
}

/** The part of a peer that candidate buffering keeps. The engines add their own fields. */
export interface BufferingPeer {
  pc: RTCPeerConnection;
  pendingCandidates?: RTCIceCandidateInit[];
  remoteDescSet?: boolean;
}

/** A peer as `createBasePeer` starts it. */
export interface BasePeer extends BufferingPeer {
  dc: RTCDataChannel | null;
  slot: number | null;
  pendingCandidates: RTCIceCandidateInit[];
  remoteDescSet: boolean;
}

/** Called before a candidate is sent; false if the peer has been replaced or removed. */
type PeerGuard<P> = (peer: P) => boolean;

// Build the RTCConfiguration for a new peer connection. Spectators force
// iceTransportPolicy: 'relay' so their public IP isn't exposed to other
// peers via ICE candidates — all traffic runs through the TURN server.
// Players still rely on STUN-discovered host candidates for the lower-
// latency P2P path needed for input exchange.
const buildRtcConfig = (iceServers: RTCIceServer[]): RTCConfiguration => {
  const cfg: RTCConfiguration = { iceServers };
  if (page()._isSpectator === true) {
    cfg.iceTransportPolicy = 'relay';
  }
  return cfg;
};

// The public ICE response can arrive before the room-authorized response.
export const configureSpectatorRelay = (pc: RTCPeerConnection, iceServers: RTCIceServer[]): boolean => {
  const isTurnUrl = (url: string): boolean => typeof url === 'string' && /^turns?:/i.test(url);
  if (
    !Array.isArray(iceServers) ||
    !iceServers.some((server) => (Array.isArray(server?.urls) ? server.urls : [server?.urls]).some(isTurnUrl))
  ) {
    return false;
  }
  pc.setConfiguration({ ...pc.getConfiguration(), iceServers, iceTransportPolicy: 'relay' });
  return true;
};

// Drain buffered ICE candidates after setting remote description.
// Shared by lockstep and streaming WebRTC signal handlers.
export async function drainCandidates(peer: BufferingPeer): Promise<void> {
  peer.remoteDescSet = true;
  if (peer.pendingCandidates && peer.pendingCandidates.length) {
    // Swap to a temp array before iterating — candidates arriving during
    // the async addIceCandidate calls go into the fresh empty array
    // instead of being lost when we clear pendingCandidates.
    const pc = peer.pc;
    const batch = peer.pendingCandidates;
    peer.pendingCandidates = [];
    for (const c of batch) {
      try {
        await pc.addIceCandidate(c);
      } catch {}
    }
  }
}

// Create a base peer object with RTCPeerConnection and ICE candidate relay.
//   iceServers:  array of ICE server configs
//   remoteSid:   socket ID of the remote peer
//   socket:      Socket.IO client instance for emitting signals
//   peerGuard:   () => boolean, called before emitting candidates;
//                returns false if the peer has been replaced/removed
export const createBasePeer = (
  iceServers: RTCIceServer[],
  remoteSid: string,
  socket: SignalSocket,
  peerGuard?: PeerGuard<BasePeer>,
): BasePeer => {
  const peer: BasePeer = {
    pc: new RTCPeerConnection(buildRtcConfig(iceServers)),
    dc: null,
    slot: null,
    pendingCandidates: [],
    remoteDescSet: false,
  };
  peer.pc.onicecandidate = (e) => {
    if (e.candidate && (!peerGuard || peerGuard(peer))) {
      socket.emit('webrtc-signal', { target: remoteSid, candidate: e.candidate });
    }
  };
  return peer;
};

// Buffer or immediately add an ICE candidate depending on whether the
// remote description has been set yet.
export const addBufferedCandidate = async (peer: BufferingPeer, candidate: RTCIceCandidateInit): Promise<void> => {
  if (peer.remoteDescSet) {
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (e) {
      clientEvent('webrtc-fail', 'ICE candidate add failed', { error: e instanceof Error ? e.message : undefined });
    }
  } else {
    if (!peer.pendingCandidates) peer.pendingCandidates = [];
    peer.pendingCandidates.push(candidate);
  }
};

export const attachSpectatorMedia = (pc: RTCPeerConnection, stream: MediaStream) => {
  const video = stream.getVideoTracks().map((track) => pc.addTrack(track, stream));
  let audioTrack = stream.getAudioTracks()[0] ?? null;
  // Negotiate the audio lane together with video even if playback is still
  // loading. Replacing its track later does not need a second SDP offer.
  const sender = audioTrack
    ? pc.addTrack(audioTrack, stream)
    : pc.addTransceiver('audio', { direction: 'sendonly', streams: [stream] }).sender;
  return {
    pc,
    stream,
    async setAudio(track: MediaStreamTrack) {
      if (track === audioTrack) return;
      const old = audioTrack;
      audioTrack = track;
      try {
        await sender.replaceTrack(track);
      } catch (error) {
        if (audioTrack === track) audioTrack = old;
        throw error;
      }
    },
    detach() {
      if (pc.signalingState === 'closed') return;
      for (const trackSender of [...video, sender]) pc.removeTrack(trackSender);
    },
  };
};

// Create an offer, set local description, and emit via socket.
// Returns the offer for callers that need to inspect/modify it.
export const createAndSendOffer = async (
  pc: RTCPeerConnection,
  socket: SignalSocket,
  targetSid: string,
  current: () => boolean = () => true,
): Promise<RTCSessionDescriptionInit> => {
  const offer = await pc.createOffer();
  if (!current()) return offer;
  await pc.setLocalDescription(offer);
  if (current()) socket.emit('webrtc-signal', { target: targetSid, offer });
  return offer;
};

/** Repeat the same media SDP until answered; its owner cancels on teardown. */
export const startSpectatorOffer = (
  pc: RTCPeerConnection,
  socket: SignalSocket,
  targetSid: string,
  current: () => boolean,
  onError: (error: Error) => void,
  delayMs: (tries: number) => number = reofferDelayMs,
) => {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  const owns = () => !cancelled && current();

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (cancelled) {
        resolve();
        return;
      }
      wake = resolve;
      timer = setTimeout(() => {
        timer = null;
        wake = null;
        resolve();
      }, ms);
    });

  void (async () => {
    let offer: RTCSessionDescriptionInit | undefined;
    for (let tries = 0; owns(); tries++) {
      try {
        if (!offer) {
          const made = await pc.createOffer();
          if (!owns()) return;
          await pc.setLocalDescription(made);
          if (!owns()) return;
          offer = made;
        }
        if (owns() && pc.signalingState === 'have-local-offer') {
          socket.emit('webrtc-signal', { target: targetSid, offer });
        }
      } catch (err) {
        if (!owns()) return;
        onError(err instanceof Error ? err : new Error(String(err)));
      }
      if (!owns()) return;
      if (offer && pc.signalingState !== 'have-local-offer') return;
      await wait(delayMs(tries));
    }
  })();

  return {
    cancel: () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    },
  };
};

// Create an answer, set local description, and emit via socket. `attemptId`,
// when given, is the attempt of the offer it answers, sent with it.
export const createAndSendAnswer = async (
  pc: RTCPeerConnection,
  socket: SignalSocket,
  targetSid: string,
  attemptId?: SignalPayload['attemptId'],
  stillCurrent?: () => boolean,
): Promise<void> => {
  const answer = await pc.createAnswer();
  if (stillCurrent && !stillCurrent()) return;
  await pc.setLocalDescription(answer);
  if (stillCurrent && !stillCurrent()) return;
  socket.emit('webrtc-signal', attemptId ? { target: targetSid, answer, attemptId } : { target: targetSid, answer });
};

// Detach handlers from an existing RTCPeerConnection, close it, and
// create a fresh one with ICE candidate relay on the same peer object.
// Used by lockstep reconnect flows that need to replace the PC while
// preserving the peer's slot, input state, etc.
export const resetPeerConnection = <P extends BufferingPeer>(
  peer: P,
  iceServers: RTCIceServer[],
  remoteSid: string,
  socket: SignalSocket,
  peerGuard?: PeerGuard<P>,
): void => {
  if (peer.pc) {
    peer.pc.onconnectionstatechange = null;
    peer.pc.ondatachannel = null;
    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    try {
      peer.pc.close();
    } catch {}
  }
  peer.pc = new RTCPeerConnection(buildRtcConfig(iceServers));
  peer.pendingCandidates = [];
  peer.remoteDescSet = false;
  peer.pc.onicecandidate = (e) => {
    if (e.candidate && (!peerGuard || peerGuard(peer))) {
      socket.emit('webrtc-signal', { target: remoteSid, candidate: e.candidate });
    }
  };
};
