import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../netcode/transport-iface.ts';

export const DIRECT_CONNECT_DEADLINE_MS = 4_000;
export const DIRECT_DEGRADE_DELTA_MS = 25;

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
  | 'manual-switch';

export interface DualPathOptions {
  readonly localSlot: number;
  readonly sfu: TransportAdapter;
  readonly direct: TransportAdapter | null;
  readonly policy: DualPathPolicy;
  readonly onFallback?: (reason: FallbackReason) => void;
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
  private readonly inputHandlers = new Set<(fromSlot: number, payload: Uint8Array) => void>();
  private readonly controlHandlers = new Set<(fromSlot: number, message: ControlMessage) => void>();

  private policy: DualPathPolicy;
  private activePath: TransportPath = 'sfu';
  private directProbeStartedAtMs: number | null = null;
  private nextProbeGeneration = 0;
  private activeProbeGeneration: number | null = null;
  private directReady = false;
  private lastFallbackReason: FallbackReason | null = null;
  private unsubFns: Array<() => void> = [];

  constructor(opts: DualPathOptions) {
    this.localSlot = opts.localSlot;
    this.sfu = opts.sfu;
    this.direct = opts.direct;
    this.policy = opts.policy;
    this.onFallback = opts.onFallback;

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

  updatePolicy(next: DualPathPolicy): void {
    this.policy = next;
    if (!isDirectFastPathAllowed(next) && (this.activePath === 'direct-1v1' || this.activeProbeGeneration !== null)) {
      const reason: FallbackReason = next.activeSlotCount !== 2 ? 'multi-party-sfu' : 'policy-sfu-only';
      this.fallbackToSfu(reason);
    }
  }

  /** Attempt to start probing 1v1 direct path; returns false immediately if policy forbids direct. */
  beginDirectProbe(nowMs: number): boolean {
    if (!this.direct || !isDirectFastPathAllowed(this.policy)) {
      this.lastFallbackReason = this.policy.activeSlotCount !== 2 ? 'multi-party-sfu' : 'policy-sfu-only';
      return false;
    }
    this.nextProbeGeneration += 1;
    this.activeProbeGeneration = this.nextProbeGeneration;
    this.directProbeStartedAtMs = nowMs;
    this.directReady = false;
    return true;
  }

  /** Promote to direct-1v1 once ICE/DTLS opens within the active probe's bounded deadline. */
  markDirectConnected(nowMs: number, probeGeneration?: number): boolean {
    if (!this.direct || !isDirectFastPathAllowed(this.policy)) {
      this.fallbackToSfu('policy-sfu-only');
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
      this.fallbackToSfu('direct-connect-timeout');
      return false;
    }
    this.directReady = true;
    this.activePath = 'direct-1v1';
    return true;
  }

  markDirectDisconnected(): void {
    this.directReady = false;
    this.activeProbeGeneration = null;
    this.directProbeStartedAtMs = null;
    if (this.activePath === 'direct-1v1') {
      this.fallbackToSfu('direct-disconnected');
    }
  }

  /** Periodic health check enforcing bounded connect deadline and RTT degradation fallback. */
  evaluateHealth(nowMs: number, remoteSlot: number): TransportPath {
    if (
      this.directProbeStartedAtMs !== null &&
      !this.directReady &&
      nowMs - this.directProbeStartedAtMs > DIRECT_CONNECT_DEADLINE_MS
    ) {
      this.fallbackToSfu('direct-connect-timeout');
      return this.activePath;
    }

    if (this.activePath === 'direct-1v1' && this.direct) {
      const directRtt = this.direct.getRttMs(remoteSlot);
      const sfuRtt = this.sfu.getRttMs(remoteSlot);
      if (directRtt > sfuRtt + DIRECT_DEGRADE_DELTA_MS) {
        this.fallbackToSfu('direct-rtt-degraded');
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

  private fallbackToSfu(reason: FallbackReason): void {
    this.activePath = 'sfu';
    this.lastFallbackReason = reason;
    this.directProbeStartedAtMs = null;
    this.activeProbeGeneration = null;
    this.directReady = false;
    this.onFallback?.(reason);
  }
}
