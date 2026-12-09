import type { ControlRtcSignal, RtcSignalPayload } from '../../shared/protocol/control-schemas.ts';
import { DirectPeerAdapter } from './direct-peer-adapter.ts';
import type { DirectPathControllerOptions } from './direct-rtc-shim.ts';
import { DualPathTransport, type DualPathOptions } from './dual-path.ts';
import {
  initPeerConnectionState,
  isDirectPolicyEligible,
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
    this.teardownDirectPath();
  }

  updatePolicy(policy: PeerPolicy): void {
    if (this.closed) return;
    this.apply({ type: 'POLICY_UPDATED', policy });
    this.dual.updatePolicy(toDualPolicy(policy));
    if (!isDirectPolicyEligible(policy)) this.direct.teardownProbe();
  }

  startDirectProbe(nowMs: number = this.nowMsFn()): boolean {
    if (this.closed || this.machine.phase !== 'sfu-connected') return false;
    this.apply({ type: 'START_DIRECT_PROBE', nowMs });
    if (!isDirectPolicyEligible(this.machine.policy) || this.machine.localSlot === this.machine.remoteSlot) {
      return false;
    }
    this.dual.beginDirectProbe(nowMs);
    this.direct.startProbe(this.machine.probeGeneration);
    return true;
  }

  private fallbackIfLeftDirect(wasDirect: boolean): void {
    if (wasDirect && this.machine.phase === 'sfu-connected') this.teardownDirectPath();
  }

  private syncEvaluateHealth(nowMs: number): void {
    const hadDirectOrProbe =
      this.dual.getActivePath() === 'direct-1v1' || this.dual.getActiveProbeGeneration() !== null;
    const nextPath = this.dual.evaluateHealth(nowMs, this.machine.remoteSlot);
    // An in-flight probe legitimately stays on 'sfu' with a non-null probeGeneration until open or deadline.
    if (hadDirectOrProbe && nextPath === 'sfu' && this.dual.getActiveProbeGeneration() === null) {
      this.direct.teardownProbe();
      if (isDirect(this.machine.phase)) {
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

  onNetworkChanged(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    const wasDirect = isDirect(this.machine.phase);
    this.apply({ type: 'NETWORK_CHANGED', nowMs });
    this.fallbackIfLeftDirect(wasDirect);
  }

  tick(nowMs: number = this.nowMsFn()): void {
    if (this.closed) return;
    this.direct.checkConnectionHealth(nowMs);
    const wasDirect = isDirect(this.machine.phase);
    this.apply({ type: 'TICK', nowMs });
    this.fallbackIfLeftDirect(wasDirect);
    this.syncEvaluateHealth(nowMs);
  }

  async pollRtt(nowMs: number = this.nowMsFn()): Promise<number | null> {
    if (this.closed) return null;
    const rtt = await this.direct.pollStatsRtt();
    if (!this.closed && rtt !== null) this.syncEvaluateHealth(nowMs);
    return rtt;
  }

  /** Applies refreshed ICE servers to the live direct peer connection and to future probes. */
  updateIceServers(iceServers: readonly RTCIceServer[]): void {
    if (!this.closed) this.direct.updateIceServers(iceServers);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubControl();
    this.dual.close();
  }

  private teardownDirectPath(): void {
    this.direct.teardownProbe();
    if (this.dual.getActivePath() === 'direct-1v1' || this.dual.getActiveProbeGeneration() !== null) {
      this.dual.markDirectDisconnected();
    }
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
    this.sfu.sendControl(
      {
        type: 'rtc-signal',
        attemptId,
        epoch,
        probeGeneration: probeGen,
        fromSlot: localSlot,
        targetSlot: remoteSlot,
        signal,
      },
      remoteSlot,
    );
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
    if (this.machine.phase === 'sfu-connected') this.teardownDirectPath();
  }

  private handleIceFailed(probeGen: number): void {
    if (this.closed || probeGen !== this.machine.probeGeneration) return;
    this.apply({ type: 'SIGNAL_ICE_FAILED', ...this.meta(probeGen) });
    if (this.machine.phase === 'sfu-connected') this.teardownDirectPath();
  }

  private handleIncomingRtcSignal(fromSlot: number, msg: ControlRtcSignal): void {
    if (this.closed || msg.targetSlot !== this.machine.localSlot || msg.fromSlot !== fromSlot) return;
    const m = this.machine;
    if (msg.signal.kind === 'ice') {
      if (
        isDirect(m.phase) &&
        msg.fromSlot === m.remoteSlot &&
        msg.attemptId === m.attemptId &&
        msg.epoch === m.epoch &&
        msg.probeGeneration === m.probeGeneration
      ) {
        this.direct.handleRemoteSignal(msg.probeGeneration, msg.signal);
      }
      return;
    }
    this.apply({
      type: msg.signal.kind === 'offer' ? 'SIGNAL_OFFER' : 'SIGNAL_ANSWER',
      attemptId: msg.attemptId,
      remoteSlot: msg.fromSlot,
      epoch: msg.epoch,
      probeGeneration: msg.probeGeneration,
    });
    if (this.machine.lastRejection === null) this.direct.handleRemoteSignal(msg.probeGeneration, msg.signal);
  }

  private apply(event: EventArg): void {
    const next = transitionPeerConnection(this.machine, event);
    if (next === this.machine) return;
    this.machine = next;
    this.onStateChangeFn?.(next);
  }
}
