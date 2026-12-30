import type { ControlRtcSignal, RtcSignalPayload } from '../../shared/protocol/control-schemas.ts';
import { DirectPeerAdapter } from './direct-peer-adapter.ts';
import type { DirectPathControllerOptions } from './direct-rtc-shim.ts';
import { DualPathTransport, type DualPathOptions, type FallbackReason } from './dual-path.ts';
import {
  initPeerConnectionState,
  isDirectPolicyEligible,
  isOfferInitiator,
  transitionPeerConnection,
  type PeerConnectionState,
  type PeerPolicy,
} from './peer-connection-machine.ts';

export type { DirectPathControllerOptions };

const toDualPolicy = (p: PeerPolicy) => ({
  activeSlotCount: p.activePlayers,
  localSfuOnlyPreferred: p.localSfuOnlyPreferred,
  remoteSfuOnlyPreferred: p.remoteSfuOnlyPreferred,
});
const isDirect = (p: PeerConnectionState['phase']) => p === 'direct-probing' || p === 'direct-connected';

type EventArg = Parameters<typeof transitionPeerConnection>[1];

export const DIRECT_OFFER_REPLAY_INTERVAL_MS = 500;
const MAX_CACHED_SIGNALS = 32;

/** Coordinates `PeerConnectionMachine` + `DualPathTransport` + `DirectPeerAdapter` over SFU signaling. */
export class DirectPathController {
  private readonly sfu: DirectPathControllerOptions['sfu'];
  private readonly direct: DirectPeerAdapter;
  private readonly dual: DualPathTransport;
  private readonly nowMsFn: () => number;
  private readonly onStateChangeFn: ((state: PeerConnectionState) => void) | undefined;
  private readonly unsubControl: () => void;
  private machine: PeerConnectionState;
  private closed = false;
  private outboundSignals: ControlRtcSignal[] = [];
  private seenRemoteKeys = new Set<string>();
  private lastReplayAtMs: number | null = null;
  private remoteAnswerAccepted = false;
  private lastAcceptedOfferSdp: string | null = null;
  private lastPolledSfuRttMs: number | null = null;

  constructor(opts: DirectPathControllerOptions) {
    this.sfu = opts.sfu;
    this.nowMsFn = opts.nowMs ?? (() => Date.now());
    this.onStateChangeFn = opts.onStateChange;
    this.machine = initPeerConnectionState({
      localSlot: opts.localSlot,
      remoteSlot: opts.remoteSlot,
      attemptId: opts.attemptId,
      epoch: opts.epoch ?? 0,
      policy: opts.policy,
    });
    this.direct = new DirectPeerAdapter({
      localSlot: opts.localSlot,
      remoteSlot: opts.remoteSlot,
      iceServers: opts.iceServers ?? [],
      createPeerConnection: opts.createPeerConnection,
      nowMs: this.nowMsFn,
      onSignal: (probeGen, signal) => this.handleLocalSignal(probeGen, signal),
      onChannelOpen: (probeGen) => this.handleChannelOpen(probeGen),
      onIceFailed: (probeGen) => this.handleIceFailed(probeGen),
    });
    const baseDualOpts: DualPathOptions = {
      localSlot: opts.localSlot,
      sfu: opts.sfu,
      direct: this.direct,
      policy: toDualPolicy(opts.policy),
    };
    this.dual = new DualPathTransport(
      opts.onFallback ? { ...baseDualOpts, onFallback: opts.onFallback } : baseDualOpts,
    );
    this.unsubControl = this.sfu.onControl((fromSlot, msg) => {
      if (msg.type === 'rtc-signal') this.handleIncomingRtcSignal(fromSlot, msg);
    });
  }

  getState(): PeerConnectionState {
    return this.machine;
  }

  getTransport(): DualPathTransport {
    return this.dual;
  }

  onSfuOpened(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    if (this.machine.phase === 'idle') this.apply({ type: 'SFU_ATTACH_START', nowMs });
    this.apply({ type: 'SFU_OPENED', nowMs });
  }

  onSfuLost(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    this.apply({ type: 'SFU_LOST', nowMs });
    this.teardownDirectPath(nowMs, 'direct-disconnected');
  }

  updatePolicy(policy: PeerPolicy): void {
    if (this.closed) return;
    this.apply({ type: 'POLICY_UPDATED', policy });
    this.dual.updatePolicy(toDualPolicy(policy));
    if (!isDirectPolicyEligible(policy)) this.direct.teardownProbe();
  }

  startDirectProbe(nowMs: number = this.nowMsFn(), probeGeneration?: number): boolean {
    const isResponderUpgrade =
      this.machine.phase === 'direct-probing' &&
      !isOfferInitiator(this.machine.localSlot, this.machine.remoteSlot) &&
      !this.machine.remoteOfferAccepted &&
      probeGeneration !== undefined &&
      probeGeneration > this.machine.probeGeneration;
    if (this.closed || (this.machine.phase !== 'sfu-connected' && !isResponderUpgrade)) return false;
    if (isResponderUpgrade) this.direct.teardownProbe();
    this.resetSignalCache();
    this.apply({ type: 'START_DIRECT_PROBE', nowMs, probeGeneration });
    if (!isDirectPolicyEligible(this.machine.policy) || this.machine.localSlot === this.machine.remoteSlot) {
      return false;
    }
    this.dual.beginDirectProbe(nowMs);
    this.direct.startProbe(this.machine.probeGeneration);
    return true;
  }

  /** Delivers an early SFU `rtc-signal` captured by the coordinator before this controller was mounted. */
  handleSignal(fromSlot: number, msg: ControlRtcSignal): void {
    this.handleIncomingRtcSignal(fromSlot, msg);
  }

  private fallbackIfLeftDirect(wasDirect: boolean, nowMs: number): void {
    if (!wasDirect || this.machine.phase !== 'sfu-connected') return;
    const trigger = this.machine.lastFallbackTrigger;
    const reason: FallbackReason =
      trigger === 'direct-probe-timeout'
        ? 'direct-connect-timeout'
        : trigger === 'network-change'
          ? 'network-change'
          : trigger === 'third-player-join'
            ? 'multi-party-sfu'
            : trigger === 'sfu-only-preferred' || trigger === 'policy-not-2p'
              ? 'policy-sfu-only'
              : 'direct-disconnected';
    this.teardownDirectPath(nowMs, reason);
  }

  private syncCheckDeadline(nowMs: number): void {
    const hadProbe = this.dual.getActiveProbeGeneration() !== null;
    this.dual.checkConnectDeadline(nowMs);
    if (hadProbe && this.dual.getActiveProbeGeneration() === null && this.dual.getActivePath() === 'sfu') {
      this.direct.teardownProbe();
      this.apply({ type: 'TICK', nowMs });
    }
  }

  private syncEvaluateHealth(nowMs: number): void {
    const hadDirectOrProbe =
      this.dual.getActivePath() === 'direct-1v1' || this.dual.getActiveProbeGeneration() !== null;
    const nextPath = this.dual.evaluateHealth(nowMs, this.machine.remoteSlot);
    // An in-flight probe legitimately stays on 'sfu' with a non-null probeGeneration until open or deadline.
    if (hadDirectOrProbe && nextPath === 'sfu' && this.dual.getActiveProbeGeneration() === null) {
      this.direct.teardownProbe();
      if (isDirect(this.machine.phase)) {
        if (this.dual.getLastFallbackReason() === 'direct-rtt-degraded') {
          this.apply({ type: 'DIRECT_RTT_DEGRADED', nowMs });
        } else {
          const next: PeerConnectionState = {
            ...this.machine,
            phase: 'sfu-connected',
            activePath: 'sfu',
            offerSent: false,
            remoteOfferAccepted: false,
            deadlineAtMs: null,
            nextRetryAtMs: null,
          };
          this.machine = next;
          this.onStateChangeFn?.(next);
        }
      }
    }
  }

  onNetworkChanged(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    const wasDirect = isDirect(this.machine.phase);
    this.apply({ type: 'NETWORK_CHANGED', nowMs });
    if (wasDirect) this.fallbackIfLeftDirect(wasDirect, nowMs);
    else this.dual.markDirectDisconnected(nowMs, 'network-change');
  }

  tick(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    this.direct.checkConnectionHealth(nowMs);
    if (
      this.machine.phase === 'direct-probing' &&
      this.machine.offerSent &&
      !this.remoteAnswerAccepted &&
      this.outboundSignals.length > 0 &&
      (this.machine.deadlineAtMs === null || nowMs < this.machine.deadlineAtMs) &&
      (this.lastReplayAtMs === null || nowMs - this.lastReplayAtMs >= DIRECT_OFFER_REPLAY_INTERVAL_MS)
    ) {
      this.lastReplayAtMs = nowMs;
      for (const msg of this.outboundSignals) {
        this.sfu.sendControl(msg, this.machine.remoteSlot);
      }
    }
    const wasDirect = isDirect(this.machine.phase);
    this.apply({ type: 'TICK', nowMs });
    this.fallbackIfLeftDirect(wasDirect, nowMs);
    this.syncCheckDeadline(nowMs);
    const currentSfuRtt = this.sfu.getRttMs(this.machine.remoteSlot);
    if (
      this.dual.getActivePath() === 'direct-1v1' &&
      this.direct.getMeasuredRttMs(this.machine.remoteSlot) !== null &&
      this.lastPolledSfuRttMs !== null &&
      currentSfuRtt !== this.lastPolledSfuRttMs
    ) {
      this.lastPolledSfuRttMs = currentSfuRtt;
      this.syncEvaluateHealth(nowMs);
    }
    if (
      isOfferInitiator(this.machine.localSlot, this.machine.remoteSlot) &&
      this.machine.phase === 'sfu-connected' &&
      this.dual.canReprobeDirect(nowMs)
    ) {
      this.startDirectProbe(nowMs);
    }
  }

  async pollRtt(nowMs: number = this.nowMsFn()): Promise<number | null> {
    if (this.closed) return null;
    const rtt = await this.direct.pollStatsRtt();
    if (!this.closed && rtt !== null) {
      this.lastPolledSfuRttMs = this.sfu.getRttMs(this.machine.remoteSlot);
      this.syncEvaluateHealth(nowMs);
    }
    return rtt;
  }

  /** Applies refreshed ICE servers to the live direct peer connection and to future probes. */
  updateIceServers(iceServers: readonly RTCIceServer[]): void {
    if (!this.closed) this.direct.updateIceServers(iceServers);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.resetSignalCache();
    this.unsubControl();
    this.dual.close();
  }

  private teardownDirectPath(nowMs: number, reason: FallbackReason = 'direct-disconnected'): void {
    this.resetSignalCache();
    this.direct.teardownProbe();
    if (this.dual.getActivePath() === 'direct-1v1' || this.dual.getActiveProbeGeneration() !== null) {
      this.dual.markDirectDisconnected(nowMs, reason);
    }
  }

  private resetSignalCache(): void {
    this.outboundSignals = [];
    this.seenRemoteKeys.clear();
    this.lastReplayAtMs = null;
    this.remoteAnswerAccepted = false;
    this.lastAcceptedOfferSdp = null;
    this.lastPolledSfuRttMs = null;
  }

  private pushOutboundSignal(msg: ControlRtcSignal): void {
    if (this.outboundSignals.length >= MAX_CACHED_SIGNALS) {
      const iceIdx = this.outboundSignals.findIndex((s) => s.signal.kind === 'ice');
      if (iceIdx >= 0) this.outboundSignals.splice(iceIdx, 1);
      else if (msg.signal.kind === 'ice') return;
      else this.outboundSignals.shift();
    }
    this.outboundSignals.push(msg);
  }

  private meta(probeGeneration: number) {
    return {
      attemptId: this.machine.attemptId,
      remoteSlot: this.machine.remoteSlot,
      epoch: this.machine.epoch,
      probeGeneration,
    };
  }

  private handleLocalSignal(probeGen: number, signal: RtcSignalPayload): void {
    if (this.closed || probeGen !== this.machine.probeGeneration || this.machine.phase !== 'direct-probing') return;
    if (signal.kind === 'offer') {
      this.apply({ type: 'LOCAL_OFFER_SENT', ...this.meta(probeGen) });
      if (this.machine.lastRejection !== null) return;
    }
    const { attemptId, epoch, localSlot, remoteSlot } = this.machine;
    const msg: ControlRtcSignal = {
      type: 'rtc-signal',
      attemptId,
      epoch,
      probeGeneration: probeGen,
      fromSlot: localSlot,
      targetSlot: remoteSlot,
      signal,
    };
    this.pushOutboundSignal(msg);
    if (signal.kind === 'offer') this.lastReplayAtMs = this.nowMsFn();
    this.sfu.sendControl(msg, remoteSlot);
  }

  private handleChannelOpen(probeGen: number): void {
    if (this.closed || probeGen !== this.machine.probeGeneration) return;
    const nowMs = this.nowMsFn();
    this.apply({ type: 'DIRECT_CHANNEL_OPEN', ...this.meta(probeGen), nowMs });
    if (this.machine.phase === 'direct-connected') {
      if (!this.dual.markDirectConnected(nowMs, this.dual.getActiveProbeGeneration() ?? undefined))
        this.direct.teardownProbe();
      return;
    }
    if (this.machine.phase === 'sfu-connected') this.teardownDirectPath(nowMs, 'direct-connect-timeout');
  }

  private handleIceFailed(probeGen: number): void {
    if (this.closed || probeGen !== this.machine.probeGeneration) return;
    this.apply({ type: 'SIGNAL_ICE_FAILED', ...this.meta(probeGen) });
    if (this.machine.phase === 'sfu-connected') this.teardownDirectPath(this.nowMsFn(), 'direct-disconnected');
  }

  private handleIncomingRtcSignal(fromSlot: number, msg: ControlRtcSignal): void {
    if (this.closed || msg.targetSlot !== this.machine.localSlot || msg.fromSlot !== fromSlot) return;
    const m = this.machine;
    const dedupeKey = `${msg.attemptId}:${msg.epoch}:${msg.probeGeneration}:${msg.signal.kind}:${
      msg.signal.kind === 'ice'
        ? `${msg.signal.sdpMid ?? ''}:${msg.signal.sdpMLineIndex ?? ''}:${msg.signal.candidate}`
        : 'sdp'
    }`;
    if (msg.signal.kind === 'ice') {
      if (
        isDirect(m.phase) &&
        msg.fromSlot === m.remoteSlot &&
        msg.attemptId === m.attemptId &&
        msg.epoch === m.epoch &&
        msg.probeGeneration === m.probeGeneration
      ) {
        if (this.seenRemoteKeys.has(dedupeKey)) return;
        this.seenRemoteKeys.add(dedupeKey);
        this.direct.handleRemoteSignal(msg.probeGeneration, msg.signal);
      }
      return;
    }
    if (
      msg.signal.kind === 'offer' &&
      m.phase === 'direct-probing' &&
      m.remoteOfferAccepted &&
      msg.fromSlot === m.remoteSlot &&
      msg.attemptId === m.attemptId &&
      msg.epoch === m.epoch &&
      msg.probeGeneration === m.probeGeneration
    ) {
      if (msg.signal.sdp === this.lastAcceptedOfferSdp) {
        for (const out of this.outboundSignals) this.sfu.sendControl(out, m.remoteSlot);
        return;
      }
      // Initiator rebuilt its PC cleanly (e.g. post-timeout retry) with a fresh SDP: allocate a fresh responder PC.
      this.outboundSignals = [];
      this.seenRemoteKeys.clear();
      this.lastAcceptedOfferSdp = msg.signal.sdp;
      this.direct.startProbe(m.probeGeneration);
      this.direct.handleRemoteSignal(msg.probeGeneration, msg.signal);
      return;
    }
    if (
      msg.signal.kind === 'answer' &&
      this.remoteAnswerAccepted &&
      msg.fromSlot === m.remoteSlot &&
      msg.attemptId === m.attemptId &&
      msg.epoch === m.epoch &&
      msg.probeGeneration === m.probeGeneration
    ) {
      return;
    }
    if (
      msg.signal.kind === 'offer' &&
      (m.phase === 'sfu-connected' || (m.phase === 'direct-probing' && !m.remoteOfferAccepted)) &&
      !isOfferInitiator(m.localSlot, m.remoteSlot) &&
      isDirectPolicyEligible(m.policy) &&
      msg.fromSlot === m.remoteSlot &&
      msg.attemptId === m.attemptId &&
      msg.epoch === m.epoch &&
      msg.probeGeneration > m.probeGeneration
    ) {
      this.startDirectProbe(this.nowMsFn(), msg.probeGeneration);
    }
    this.apply({
      type: msg.signal.kind === 'offer' ? 'SIGNAL_OFFER' : 'SIGNAL_ANSWER',
      attemptId: msg.attemptId,
      remoteSlot: msg.fromSlot,
      epoch: msg.epoch,
      probeGeneration: msg.probeGeneration,
    });
    if (this.machine.lastRejection === null) {
      if (msg.signal.kind === 'offer') this.lastAcceptedOfferSdp = msg.signal.sdp;
      if (msg.signal.kind === 'answer') {
        this.remoteAnswerAccepted = true;
        this.outboundSignals = [];
      }
      this.direct.handleRemoteSignal(msg.probeGeneration, msg.signal);
    }
  }

  private apply(event: EventArg): void {
    const next = transitionPeerConnection(this.machine, event);
    if (next === this.machine) return;
    this.machine = next;
    this.onStateChangeFn?.(next);
  }
}
