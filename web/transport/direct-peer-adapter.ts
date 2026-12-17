import type { ControlMessage, RtcSignalPayload } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';
import { isValidInputOrigin } from './cf-realtime-codec.ts';
import {
  createDefaultPeerConnection,
  type DirectDataChannelLike,
  type DirectIceCandidateInit,
  type DirectPeerAdapterOptions,
  type DirectPeerConnectionLike,
  type DirectStatsEntry,
} from './direct-rtc-shim.ts';
import { isOfferInitiator } from './peer-connection-machine.ts';

export type {
  DirectDataChannelLike,
  DirectIceCandidateInit,
  DirectPeerAdapterOptions,
  DirectPeerConnectionLike,
  DirectStatsEntry,
};
export { createDefaultPeerConnection };

export const MAX_INPUT_DC_BUFFERED_BYTES = 16_384;
export const DIRECT_DISCONNECT_GRACE_MS = 1_500;

/** Unordered/unreliable 1v1 direct WebRTC `inputs` adapter (zero PC allocation until `startProbe`). */
export class DirectPeerAdapter implements TransportAdapter {
  readonly localSlot: number;
  readonly remoteSlot: number;
  private iceServers: readonly RTCIceServer[];
  private readonly createPcFn: (iceServers: readonly RTCIceServer[]) => DirectPeerConnectionLike;
  private readonly nowMsFn: () => number;
  private readonly onSignalFn: ((probeGeneration: number, signal: RtcSignalPayload) => void) | undefined;
  private readonly onChannelOpenFn: ((probeGeneration: number) => void) | undefined;
  private readonly onIceFailedFn: ((probeGeneration: number) => void) | undefined;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();

  private pc: DirectPeerConnectionLike | null = null;
  private inputsDc: DirectDataChannelLike | null = null;
  private activeGen: number | null = null;
  private opSeq = 0;
  private remoteDescSet = false;
  private pendingIce: DirectIceCandidateInit[] = [];
  private disconnectedSinceMs: number | null = null;
  private hasMeasuredRtt = false;
  private lastRttMs = 0;

  constructor(opts: DirectPeerAdapterOptions) {
    this.localSlot = opts.localSlot;
    this.remoteSlot = opts.remoteSlot;
    this.iceServers = opts.iceServers ?? [];
    this.createPcFn = opts.createPeerConnection ?? createDefaultPeerConnection;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.onSignalFn = opts.onSignal;
    this.onChannelOpenFn = opts.onChannelOpen;
    this.onIceFailedFn = opts.onIceFailed;
  }

  getActivePath(): TransportPath {
    return 'direct-1v1';
  }

  getRttMs(remoteSlot: number): number {
    return remoteSlot === this.remoteSlot ? this.lastRttMs : 0;
  }

  getMeasuredRttMs(remoteSlot: number): number | null {
    return this.hasMeasuredRtt && remoteSlot === this.remoteSlot ? this.lastRttMs : null;
  }

  startProbe(probeGeneration: number): void {
    this.teardownProbe();
    const op = ++this.opSeq;
    this.activeGen = probeGeneration;
    const pc = this.createPcFn(this.iceServers);
    this.pc = pc;
    pc.onicecandidate = (ev) => {
      if (this.opSeq !== op || !ev.candidate || ev.candidate.candidate === '') return;
      this.onSignalFn?.(probeGeneration, {
        kind: 'ice',
        candidate: ev.candidate.candidate,
        sdpMid: ev.candidate.sdpMid ?? null,
        sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
      });
    };
    const onStateChange = () => {
      if (this.opSeq === op) this.evaluateConnectionState(pc, probeGeneration, this.nowMsFn());
    };
    pc.oniceconnectionstatechange = onStateChange;
    pc.onconnectionstatechange = onStateChange;
    if (isOfferInitiator(this.localSlot, this.remoteSlot)) {
      let inputsDc: DirectDataChannelLike;
      try {
        inputsDc = pc.createDataChannel('inputs', { ordered: false, maxRetransmits: 0 });
      } catch {
        inputsDc = pc.createDataChannel('inputs', { ordered: true });
      }
      this.bindInputsChannel(inputsDc, probeGeneration, op);
      void this.runProbeOp(op, probeGeneration, async () => {
        const offer = await pc.createOffer();
        if (this.opSeq !== op) return;
        await pc.setLocalDescription(offer);
        if (this.opSeq === op && offer.sdp) this.onSignalFn?.(probeGeneration, { kind: 'offer', sdp: offer.sdp });
      });
    } else {
      pc.ondatachannel = (ev) => {
        if (this.opSeq === op && (!ev.channel.label || ev.channel.label === 'inputs')) {
          this.bindInputsChannel(ev.channel, probeGeneration, op);
        }
      };
    }
  }

  handleRemoteSignal(probeGeneration: number, signal: RtcSignalPayload): void {
    const pc = this.pc;
    const op = this.opSeq;
    if (!pc || this.activeGen !== probeGeneration) return;
    if (signal.kind === 'ice') {
      if (signal.candidate === '') return;
      const cand: DirectIceCandidateInit = {
        candidate: signal.candidate,
        sdpMid: signal.sdpMid,
        sdpMLineIndex: signal.sdpMLineIndex,
      };
      if (!this.remoteDescSet) this.pendingIce.push(cand);
      else void this.runProbeOp(op, probeGeneration, () => pc.addIceCandidate(cand));
      return;
    }
    if (signal.kind === 'offer') {
      if (isOfferInitiator(this.localSlot, this.remoteSlot)) return;
      void this.runProbeOp(op, probeGeneration, async () => {
        await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        if (this.opSeq !== op) return;
        await this.flushPendingIce(pc, op);
        if (this.opSeq !== op) return;
        const answer = await pc.createAnswer();
        if (this.opSeq !== op) return;
        await pc.setLocalDescription(answer);
        if (this.opSeq === op && answer.sdp) this.onSignalFn?.(probeGeneration, { kind: 'answer', sdp: answer.sdp });
      });
      return;
    }
    if (!isOfferInitiator(this.localSlot, this.remoteSlot)) return;
    void this.runProbeOp(op, probeGeneration, async () => {
      await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
      if (this.opSeq === op) await this.flushPendingIce(pc, op);
    });
  }

  checkConnectionHealth(nowMs: number = this.nowMsFn()): void {
    if (this.pc && this.activeGen !== null) {
      this.evaluateConnectionState(this.pc, this.activeGen, nowMs);
    }
  }

  private evaluateConnectionState(pc: DirectPeerConnectionLike, probeGeneration: number, nowMs: number): void {
    const ice = pc.iceConnectionState;
    const conn = pc.connectionState;
    if (ice === 'failed' || ice === 'closed' || conn === 'failed' || conn === 'closed') {
      this.disconnectedSinceMs = null;
      this.onIceFailedFn?.(probeGeneration);
      return;
    }
    if (ice === 'disconnected' || conn === 'disconnected') {
      this.disconnectedSinceMs ??= nowMs;
      if (nowMs - this.disconnectedSinceMs >= DIRECT_DISCONNECT_GRACE_MS) {
        this.disconnectedSinceMs = null;
        this.onIceFailedFn?.(probeGeneration);
      }
      return;
    }
    this.disconnectedSinceMs = null;
  }

  async pollStatsRtt(): Promise<number | null> {
    const pc = this.pc;
    const op = this.opSeq;
    if (!pc || this.activeGen === null) return null;
    try {
      const report = await pc.getStats();
      if (this.opSeq !== op) return null;
      let fallbackRtt: number | null = null;
      for (const e of report.values()) {
        if (
          e.type === 'candidate-pair' &&
          e.state === 'succeeded' &&
          typeof e.currentRoundTripTime === 'number' &&
          Number.isFinite(e.currentRoundTripTime) &&
          e.currentRoundTripTime >= 0
        ) {
          const rttMs = e.currentRoundTripTime * 1000;
          if (e.nominated === true) {
            this.hasMeasuredRtt = true;
            this.lastRttMs = rttMs;
            return rttMs;
          }
          fallbackRtt ??= rttMs;
        }
      }
      if (fallbackRtt !== null) {
        this.hasMeasuredRtt = true;
        this.lastRttMs = fallbackRtt;
      }
      return fallbackRtt;
    } catch {
      return null;
    }
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    if (targetSlot !== undefined && targetSlot !== this.remoteSlot) return;
    const dc = this.inputsDc;
    if (!dc || dc.readyState !== 'open' || dc.bufferedAmount > MAX_INPUT_DC_BUFFERED_BYTES) return;
    dc.send(payload);
  }

  sendControl(_message: ControlMessage, _targetSlot?: number): void {}

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => this.inputHandlers.delete(handler);
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => this.controlHandlers.delete(handler);
  }

  switchPath(_path: TransportPath): void {}

  teardownProbe(): void {
    this.opSeq += 1;
    this.activeGen = null;
    this.remoteDescSet = false;
    this.pendingIce = [];
    this.disconnectedSinceMs = null;
    this.hasMeasuredRtt = false;
    this.lastRttMs = 0;
    const dc = this.inputsDc;
    this.inputsDc = null;
    if (dc) {
      dc.onopen = dc.onclose = dc.onmessage = null;
      try {
        dc.close();
      } catch {
        // Ignore already-closed channel.
      }
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.onicecandidate = pc.oniceconnectionstatechange = pc.onconnectionstatechange = pc.ondatachannel = null;
      try {
        pc.close();
      } catch {
        // Ignore already-closed connection.
      }
    }
  }

  close(): void {
    this.teardownProbe();
    this.inputHandlers.clear();
    this.controlHandlers.clear();
  }

  /** Stores refreshed ICE servers for future probes and applies them in place to a live peer connection. */
  updateIceServers(iceServers: readonly RTCIceServer[]): void {
    this.iceServers = iceServers;
    try {
      this.pc?.setConfiguration?.({ iceServers: [...iceServers] });
    } catch {
      // Ignore browsers that reject an in-place configuration change; the next probe uses the stored servers.
    }
  }

  private bindInputsChannel(dc: DirectDataChannelLike, probeGeneration: number, op: number): void {
    if (this.inputsDc && this.inputsDc !== dc) {
      try {
        this.inputsDc.close();
      } catch {
        // Ignore superseded channel close error.
      }
    }
    dc.binaryType = 'arraybuffer';
    this.inputsDc = dc;
    dc.onopen = () => {
      if (this.opSeq === op) this.onChannelOpenFn?.(probeGeneration);
    };
    dc.onclose = () => {
      if (this.opSeq === op && this.inputsDc === dc) {
        this.inputsDc = null;
        this.onIceFailedFn?.(probeGeneration);
      }
    };
    dc.onmessage = (ev) => {
      if (this.opSeq !== op) return;
      const bytes =
        ev.data instanceof Uint8Array ? ev.data : ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!bytes || !isValidInputOrigin(bytes, this.remoteSlot)) return;
      for (const h of this.inputHandlers) h(this.remoteSlot, bytes);
    };
    if (dc.readyState === 'open' && this.opSeq === op) this.onChannelOpenFn?.(probeGeneration);
  }

  private async flushPendingIce(pc: DirectPeerConnectionLike, op: number): Promise<void> {
    this.remoteDescSet = true;
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const cand of queued) {
      if (this.opSeq !== op) return;
      await pc.addIceCandidate(cand);
    }
  }

  private async runProbeOp(op: number, probeGeneration: number, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch {
      if (this.opSeq === op) this.onIceFailedFn?.(probeGeneration);
    }
  }
}
