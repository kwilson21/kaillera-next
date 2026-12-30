import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';

export const DIRECT_CONNECT_DEADLINE_MS = 4_000;
export const DIRECT_DEGRADE_DELTA_MS = 25;
export const DIRECT_CUSUM_DRIFT_MS = DIRECT_DEGRADE_DELTA_MS;
export const DIRECT_CUSUM_THRESHOLD_MS = 75;
export const DIRECT_LOSS_WEIGHT_MS = 200;
export const DIRECT_REPROBE_BASE_COOLDOWN_MS = 30_000;
export const DIRECT_REPROBE_MAX_ATTEMPTS = 3;
export const DIRECT_HEALTHY_RESET_DWELL_MS = 60_000;

export interface DualPathPolicy {
  readonly activeSlotCount: number;
  readonly localSfuOnlyPreferred: boolean;
  readonly remoteSfuOnlyPreferred: boolean;
}

export type FallbackReason =
  | 'policy-sfu-only'
  | 'multi-party-sfu'
  | 'direct-connect-timeout'
  | 'direct-rtt-degraded'
  | 'direct-disconnected'
  | 'network-change'
  | 'manual-switch';

export interface DualPathOptions {
  readonly localSlot: number;
  readonly sfu: TransportAdapter;
  readonly direct: TransportAdapter | null;
  readonly policy: DualPathPolicy;
  readonly onFallback?: (reason: FallbackReason) => void;
  readonly cusumDriftMs?: number | undefined;
  readonly cusumThresholdMs?: number | undefined;
  readonly lossWeightMs?: number | undefined;
  readonly reprobeBaseCooldownMs?: number | undefined;
  readonly reprobeMaxAttempts?: number | undefined;
  readonly healthyResetDwellMs?: number | undefined;
}

function assertPositiveFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number`);
  return value;
}

function assertNonNegativeFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be a non-negative finite number`);
  return value;
}

/**
 * Pure Policy Gate (ADR v3.1 D8/D9):
 * 1v1 direct-WebRTC fast-path is permitted ONLY when exactly 2 slots are active AND
 * BOTH peers have `sfuOnlyPreferred === false`. If either peer prefers SFU-only,
 * direct WebRTC is never attempted (zero IP leakage).
 */
export function isDirectFastPathAllowed(policy: DualPathPolicy): boolean {
  return policy.activeSlotCount === 2 && !policy.localSfuOnlyPreferred && !policy.remoteSfuOnlyPreferred;
}

/**
 * Dual-Path Transport Router wrapping primary SFU + optional 1v1 direct fast-path
 * with bounded probe deadlines and automatic fallback to SFU.
 */
export class DualPathTransport implements TransportAdapter {
  readonly localSlot: number;

  private readonly sfu: TransportAdapter;
  private readonly direct: TransportAdapter | null;
  private readonly onFallback: ((reason: FallbackReason) => void) | undefined;
  private readonly cusumDriftMs: number;
  private readonly cusumThresholdMs: number;
  private readonly lossWeightMs: number;
  private readonly reprobeBaseCooldownMs: number;
  private readonly reprobeMaxAttempts: number;
  private readonly healthyResetDwellMs: number;
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();

  private policy: DualPathPolicy;
  private activePath: TransportPath = 'sfu';
  private directProbeStartedAtMs: number | null = null;
  private nextProbeGeneration = 0;
  private activeProbeGeneration: number | null = null;
  private directReady = false;
  private directConnectedAtMs: number | null = null;
  private cusumScore = 0;
  private lastFallbackAtMs: number | null = null;
  private reprobeEligible = false;
  private reprobeAttemptsUsed = 0;
  private lastFallbackReason: FallbackReason | null = null;
  private unsubFns: Array<() => void> = [];

  constructor(opts: DualPathOptions) {
    this.localSlot = opts.localSlot;
    this.sfu = opts.sfu;
    this.direct = opts.direct;
    this.policy = opts.policy;
    this.onFallback = opts.onFallback;
    this.cusumDriftMs = assertPositiveFinite('cusumDriftMs', opts.cusumDriftMs ?? DIRECT_CUSUM_DRIFT_MS);
    this.cusumThresholdMs = assertPositiveFinite(
      'cusumThresholdMs',
      opts.cusumThresholdMs ?? DIRECT_CUSUM_THRESHOLD_MS,
    );
    this.lossWeightMs = assertNonNegativeFinite('lossWeightMs', opts.lossWeightMs ?? DIRECT_LOSS_WEIGHT_MS);
    this.reprobeBaseCooldownMs = assertPositiveFinite(
      'reprobeBaseCooldownMs',
      opts.reprobeBaseCooldownMs ?? DIRECT_REPROBE_BASE_COOLDOWN_MS,
    );
    this.reprobeMaxAttempts = Math.trunc(
      assertNonNegativeFinite('reprobeMaxAttempts', opts.reprobeMaxAttempts ?? DIRECT_REPROBE_MAX_ATTEMPTS),
    );
    this.healthyResetDwellMs = assertPositiveFinite(
      'healthyResetDwellMs',
      opts.healthyResetDwellMs ?? DIRECT_HEALTHY_RESET_DWELL_MS,
    );

    this.unsubFns.push(
      this.sfu.onInputs((fromSlot, payload) => {
        if (this.activePath === 'sfu') {
          for (const h of this.inputHandlers) h(fromSlot, payload);
        }
      }),
      // Reliable ordered control messages stay pinned to the primary SFU channel so
      // path switches never reorder in-flight control frames or resumable transfer chunks.
      this.sfu.onControl((fromSlot, msg) => {
        for (const h of this.controlHandlers) h(fromSlot, msg);
      }),
    );

    if (this.direct) {
      this.unsubFns.push(
        this.direct.onInputs((fromSlot, payload) => {
          if (this.activePath === 'direct-1v1') {
            for (const h of this.inputHandlers) h(fromSlot, payload);
          }
        }),
      );
    }
  }

  getActivePath(): TransportPath {
    return this.activePath;
  }

  getActiveProbeGeneration(): number | null {
    return this.activeProbeGeneration;
  }

  getLastFallbackReason(): FallbackReason | null {
    return this.lastFallbackReason;
  }

  getCusumScore(): number {
    return this.cusumScore;
  }

  getReprobeAttempts(): number {
    return this.reprobeAttemptsUsed;
  }

  /** True when a prior transient fallback has cooled down and direct-1v1 policy permits re-probing. */
  canReprobeDirect(nowMs: number): boolean {
    if (
      !Number.isFinite(nowMs) ||
      this.activePath !== 'sfu' ||
      !this.direct ||
      this.activeProbeGeneration !== null ||
      !isDirectFastPathAllowed(this.policy)
    ) {
      return false;
    }
    if (
      !this.reprobeEligible ||
      this.lastFallbackAtMs === null ||
      this.reprobeAttemptsUsed >= this.reprobeMaxAttempts
    ) {
      return false;
    }
    const backoffMs = this.reprobeBaseCooldownMs * 2 ** Math.min(30, this.reprobeAttemptsUsed);
    return nowMs >= this.lastFallbackAtMs + backoffMs;
  }

  updatePolicy(next: DualPathPolicy): void {
    this.policy = next;
    if (!isDirectFastPathAllowed(next)) {
      if (this.activePath === 'direct-1v1' || this.activeProbeGeneration !== null) {
        const reason: FallbackReason = next.activeSlotCount !== 2 ? 'multi-party-sfu' : 'policy-sfu-only';
        this.fallbackToSfu(reason);
      } else {
        this.reprobeEligible = false;
        this.lastFallbackAtMs = null;
        this.reprobeAttemptsUsed = 0;
      }
    }
  }

  /** Attempt to start probing 1v1 direct path; returns false immediately if policy forbids direct. */
  beginDirectProbe(nowMs: number): boolean {
    if (!Number.isFinite(nowMs)) return false;
    if (!this.direct || !isDirectFastPathAllowed(this.policy)) {
      this.lastFallbackReason = this.policy.activeSlotCount !== 2 ? 'multi-party-sfu' : 'policy-sfu-only';
      return false;
    }
    if (this.reprobeEligible) this.reprobeAttemptsUsed += 1;
    this.nextProbeGeneration += 1;
    this.activeProbeGeneration = this.nextProbeGeneration;
    this.directProbeStartedAtMs = nowMs;
    this.directReady = false;
    return true;
  }

  /** Promote to direct-1v1 once ICE/DTLS opens within the active probe's bounded deadline. */
  markDirectConnected(nowMs: number, probeGeneration?: number): boolean {
    if (!Number.isFinite(nowMs)) return false;
    if (!this.direct || !isDirectFastPathAllowed(this.policy)) {
      this.fallbackToSfu('policy-sfu-only', nowMs);
      return false;
    }
    // Reject late or stale callbacks once a probe has timed out, been cancelled, or never started.
    if (this.activeProbeGeneration === null) {
      return false;
    }
    if (probeGeneration !== undefined && probeGeneration !== this.activeProbeGeneration) {
      return false;
    }
    if (this.directProbeStartedAtMs !== null && nowMs - this.directProbeStartedAtMs > DIRECT_CONNECT_DEADLINE_MS) {
      this.fallbackToSfu('direct-connect-timeout', nowMs);
      return false;
    }
    this.directReady = true;
    this.activePath = 'direct-1v1';
    this.directConnectedAtMs = nowMs;
    this.cusumScore = 0;
    return true;
  }

  markDirectDisconnected(nowMs?: number, reason: FallbackReason = 'direct-disconnected'): void {
    const hadActiveOrProbe = this.activePath === 'direct-1v1' || this.activeProbeGeneration !== null;
    this.directReady = false;
    this.activeProbeGeneration = null;
    this.directProbeStartedAtMs = null;
    if (hadActiveOrProbe) {
      this.fallbackToSfu(reason, nowMs);
    } else if (
      reason === 'network-change' ||
      reason === 'manual-switch' ||
      reason === 'policy-sfu-only' ||
      reason === 'multi-party-sfu'
    ) {
      this.reprobeEligible = false;
      this.lastFallbackAtMs = null;
    }
  }

  /** Enforce the bounded probe connect deadline without scoring RTT/CUSUM. */
  checkConnectDeadline(nowMs: number): TransportPath {
    if (
      Number.isFinite(nowMs) &&
      this.directProbeStartedAtMs !== null &&
      !this.directReady &&
      nowMs - this.directProbeStartedAtMs > DIRECT_CONNECT_DEADLINE_MS
    ) {
      this.fallbackToSfu('direct-connect-timeout', nowMs);
    }
    return this.activePath;
  }

  /** Periodic health check enforcing bounded connect deadline and Page CUSUM degradation hysteresis. */
  evaluateHealth(nowMs: number, remoteSlot: number, lossDelta = 0): TransportPath {
    if (!Number.isFinite(nowMs)) return this.activePath;
    if (
      this.directProbeStartedAtMs !== null &&
      !this.directReady &&
      nowMs - this.directProbeStartedAtMs > DIRECT_CONNECT_DEADLINE_MS
    ) {
      this.fallbackToSfu('direct-connect-timeout', nowMs);
      return this.activePath;
    }

    if (this.activePath === 'direct-1v1' && this.direct) {
      const directRtt = this.direct.getRttMs(remoteSlot);
      const sfuRtt = this.sfu.getRttMs(remoteSlot);
      if (Number.isFinite(directRtt) && Number.isFinite(sfuRtt)) {
        const safeLoss = Number.isFinite(lossDelta) ? Math.max(0, lossDelta) : 0;
        const excess = directRtt - sfuRtt + safeLoss * this.lossWeightMs;
        this.cusumScore = Math.max(0, this.cusumScore + excess - this.cusumDriftMs);
        if (this.cusumScore >= this.cusumThresholdMs) {
          this.fallbackToSfu('direct-rtt-degraded', nowMs);
          return this.activePath;
        }
      }
      if (
        this.cusumScore === 0 &&
        this.directConnectedAtMs !== null &&
        nowMs - this.directConnectedAtMs >= this.healthyResetDwellMs
      ) {
        this.reprobeAttemptsUsed = 0;
        this.reprobeEligible = false;
        this.lastFallbackAtMs = null;
      }
    }
    return this.activePath;
  }

  getRttMs(remoteSlot: number): number {
    if (this.activePath === 'direct-1v1' && this.direct) {
      return this.direct.getRttMs(remoteSlot);
    }
    return this.sfu.getRttMs(remoteSlot);
  }

  getMeasuredRttMs(remoteSlot: number): number | null {
    if (this.activePath === 'direct-1v1' && this.direct) {
      return this.direct.getMeasuredRttMs ? this.direct.getMeasuredRttMs(remoteSlot) : this.direct.getRttMs(remoteSlot);
    }
    return this.sfu.getMeasuredRttMs ? this.sfu.getMeasuredRttMs(remoteSlot) : this.sfu.getRttMs(remoteSlot);
  }

  sendInputs(payload: Uint8Array, targetSlot?: number): void {
    if (this.activePath === 'direct-1v1' && this.direct) {
      this.direct.sendInputs(payload, targetSlot);
      return;
    }
    this.sfu.sendInputs(payload, targetSlot);
  }

  sendControl(message: ControlMessage, targetSlot?: number): void {
    // Pin reliable ordered control traffic to the single SFU path to preserve strict ordering.
    this.sfu.sendControl(message, targetSlot);
  }

  onInputs(handler: (fromSlot: number, payload: Uint8Array) => void): () => void {
    this.inputHandlers.add(handler);
    return () => {
      this.inputHandlers.delete(handler);
    };
  }

  onControl(handler: (fromSlot: number, message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => {
      this.controlHandlers.delete(handler);
    };
  }

  switchPath(path: TransportPath): void {
    if (path === 'direct-1v1') {
      if (this.direct && this.directReady && isDirectFastPathAllowed(this.policy)) {
        this.activePath = 'direct-1v1';
      }
      return;
    }
    this.fallbackToSfu('manual-switch');
  }

  close(): void {
    for (const unsub of this.unsubFns) unsub();
    this.unsubFns = [];
    this.sfu.close();
    this.direct?.close();
  }

  private fallbackToSfu(reason: FallbackReason, nowMs?: number): void {
    this.activePath = 'sfu';
    this.lastFallbackReason = reason;
    this.directProbeStartedAtMs = null;
    this.activeProbeGeneration = null;
    this.directReady = false;
    this.directConnectedAtMs = null;
    this.cusumScore = 0;
    const isNetworkFailure =
      reason === 'direct-connect-timeout' || reason === 'direct-rtt-degraded' || reason === 'direct-disconnected';
    if (isNetworkFailure) {
      if (nowMs !== undefined && Number.isFinite(nowMs)) {
        this.lastFallbackAtMs = nowMs;
        this.reprobeEligible = true;
      } else {
        this.reprobeEligible = false;
        this.lastFallbackAtMs = null;
      }
    } else {
      this.reprobeEligible = false;
      this.lastFallbackAtMs = null;
      this.reprobeAttemptsUsed = 0;
    }
    this.onFallback?.(reason);
  }
}
