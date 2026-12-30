import { MAX_DELAY, MIN_DELAY, SOLO_DELAY } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { finalizeGameplayQualityWithRtt, type GameplayQualitySummary } from '../netcode/gameplay-quality.ts';

// Cold-start fallback matches measured rollback delay (1f up to ~150 ms RTT) so
// unmeasured attempts keep 16.66 ms headroom inside the 33.3 ms latency budget.
export const DEFAULT_AUTO_DELAY_FRAMES = 1;
export const RB_ROLLBACK_BUDGET_FRAMES = 4;
const AUTO_DELAY_FRAME_MS = 16.67;
const JITTER_MIN_SAMPLES = 8;
const JITTER_IQR_THRESHOLD_MS = 24;
const CONFORMAL_ALPHA = 0.15;
const DESKTOP_STEP_BUDGET_MS = 6.0;

const defaultMonotonicNowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/**
 * Computes fixed startup delay from a peer's startup RTT samples using a smooth, monotone
 * conformal upper-quantile estimator (strictly D18-safe: chosen once at attempt start).
 * Clean LAN and steady WAN (IQR ~ 0) add zero lag; jittery links blend continuously into the
 * bounded conformal tail with zero cliff at 24 ms. Optional `peerNormalStepMs` adds bounded
 * CPU headroom when a peer exceeds the 6 ms desktop forward-step budget (G3).
 */
export function computeJitterAwareDelayFrames(
  rttSamplesMs: readonly number[],
  mode: string,
  peerNormalStepMs?: number | undefined,
): number {
  const clean = rttSamplesMs.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (clean.length === 0) return DEFAULT_AUTO_DELAY_FRAMES;
  const n = clean.length;
  const median = clean[Math.floor((n - 1) * 0.5)]!;
  let effectiveRtt = median;
  if (n >= JITTER_MIN_SAMPLES) {
    const q1 = clean[Math.floor((n - 1) * 0.25)]!;
    const q3 = clean[Math.floor((n - 1) * 0.75)]!;
    const iqr = Math.max(0, q3 - q1);
    const conformalIdx = Math.min(n, Math.ceil((1 - CONFORMAL_ALPHA) * (n + 1))) - 1;
    const qConf = clean[conformalIdx]!;
    const boundedTail = Math.max(0, Math.min(qConf - median, iqr));
    const blend = Math.min(1, iqr / JITTER_IQR_THRESHOLD_MS);
    effectiveRtt = median + blend * boundedTail;
  }
  if (
    typeof peerNormalStepMs === 'number' &&
    Number.isFinite(peerNormalStepMs) &&
    peerNormalStepMs > DESKTOP_STEP_BUDGET_MS
  ) {
    effectiveRtt += Math.min(AUTO_DELAY_FRAME_MS * 2, (peerNormalStepMs - DESKTOP_STEP_BUDGET_MS) * 2.0);
  }
  const arrivalFrames = Math.round(effectiveRtt / (2 * AUTO_DELAY_FRAME_MS));
  const budget = mode === 'lockstep' ? 0 : RB_ROLLBACK_BUDGET_FRAMES;
  return Math.max(MIN_DELAY, Math.min(MAX_DELAY, arrivalFrames - budget));
}

/**
 * Computes optimal fixed delay from live peer RTTs:
 * - Solo (<= 1 connected player): 0 (`SOLO_DELAY`)
 * - Unknown / unmeasured RTT across active remotes: fallback `1` (`DEFAULT_AUTO_DELAY_FRAMES`)
 * - Otherwise: `clamp(round(maxPeerEffectiveRttMs / (2 * 16.67)) - budget, MIN_DELAY, MAX_DELAY)`
 *   where rollback absorbs `RB_ROLLBACK_BUDGET_FRAMES` (4f) and lockstep uses `0`.
 */
export function computeAutoDelayFrames(
  view: RoomView | null,
  localSlot: number | null,
  getPeerRttMs?: ((slot: number) => number | null | undefined) | undefined,
  getPeerRttSamplesMs?: ((slot: number) => readonly number[] | null | undefined) | undefined,
  modeOverride?: string | undefined,
  getPeerNormalStepMs?: ((slot: number) => number | null | undefined) | undefined,
): number {
  if (!view) return SOLO_DELAY;
  let connectedCount = 0;
  const remoteSlots: number[] = [];
  for (const seat of view.seats) {
    if (seat.pid === null || !seat.connected) continue;
    connectedCount += 1;
    if (seat.slot !== localSlot) remoteSlots.push(seat.slot);
  }
  if (connectedCount <= 1 || remoteSlots.length === 0) return SOLO_DELAY;

  const mode = modeOverride ?? view.mode;
  let maxDelay = MIN_DELAY;
  let hasMeasured = false;
  for (const slot of remoteSlots) {
    const stepMs = getPeerNormalStepMs?.(slot) ?? undefined;
    const samples = getPeerRttSamplesMs?.(slot);
    if (samples && samples.length >= JITTER_MIN_SAMPLES && samples.some((v) => Number.isFinite(v) && v > 0)) {
      hasMeasured = true;
      const d = computeJitterAwareDelayFrames(samples, mode, stepMs);
      if (d > maxDelay) maxDelay = d;
      continue;
    }
    const rtt = getPeerRttMs?.(slot);
    if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt > 0) {
      hasMeasured = true;
      const d = computeJitterAwareDelayFrames([rtt], mode, stepMs);
      if (d > maxDelay) maxDelay = d;
    }
  }
  return hasMeasured ? maxDelay : DEFAULT_AUTO_DELAY_FRAMES;
}

/** Bounded per-slot RTT sample ring for D18-safe jitter-aware startup delay estimation. */
export class PeerRttHistory {
  private readonly samplesBySlot = new Map<number, number[]>();
  private readonly lastRecordedAtMs = new Map<number, number>();
  private readonly maxSamples: number;
  private readonly minIntervalMs: number;

  constructor(maxSamples = 20, minIntervalMs = 250) {
    this.maxSamples = Number.isFinite(maxSamples) ? Math.max(1, Math.trunc(maxSamples)) : 20;
    this.minIntervalMs = Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : 250;
  }

  record(slot: number, rttMs: number | null | undefined, nowMs = defaultMonotonicNowMs()): void {
    if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs <= 0) return;
    if (!Number.isFinite(nowMs)) return;
    const last = this.lastRecordedAtMs.get(slot);
    if (last !== undefined && nowMs >= last && nowMs - last < this.minIntervalMs) return;
    this.lastRecordedAtMs.set(slot, nowMs);
    let list = this.samplesBySlot.get(slot);
    if (!list) {
      list = [];
      this.samplesBySlot.set(slot, list);
    }
    list.push(rttMs);
    if (list.length > this.maxSamples) list.shift();
  }

  getSamples(slot: number): readonly number[] {
    return this.samplesBySlot.get(slot) ?? [];
  }

  clearSlot(slot: number): void {
    this.samplesBySlot.delete(slot);
    this.lastRecordedAtMs.delete(slot);
  }

  reset(): void {
    this.samplesBySlot.clear();
    this.lastRecordedAtMs.clear();
  }
}

export interface PeerRttMeter {
  readonly getPeerRttMs: (slot: number) => number | null;
  readonly getAutoDelayFrames: (modeOverride?: string) => number;
  readonly getMaxConnectedRemoteRttMs: () => number | null;
  readonly finalizeStatsGameplayQuality: (
    summary: GameplayQualitySummary | undefined,
  ) => GameplayQualitySummary | undefined;
}

/** Tracks connected peer RTT samples with seat-identity invalidation so slot reuse never leaks stale history. */
export function createPeerRttMeter(
  source: {
    readonly isConnected?: () => boolean;
    readonly getMeasuredRttMs?: (slot: number) => number | null;
    readonly getRttMs?: (slot: number) => number | null;
  },
  getView: () => RoomView | null,
  getLocalSlot: () => number | null,
  nowMs: () => number = defaultMonotonicNowMs,
  getPeerNormalStepMs?: (slot: number) => number | null | undefined,
): PeerRttMeter {
  const history = new PeerRttHistory();
  const seatIdentities = new Map<number, string>();

  const reconcileSeats = (view: RoomView | null): void => {
    if (!view) {
      if (seatIdentities.size > 0) seatIdentities.clear();
      history.reset();
      return;
    }
    const seen = new Set<number>();
    for (const seat of view.seats) {
      seen.add(seat.slot);
      if (seat.pid === null || !seat.connected) {
        seatIdentities.delete(seat.slot);
        history.clearSlot(seat.slot);
        continue;
      }
      const key = `${seat.pid}:${seat.seatGeneration}`;
      const prev = seatIdentities.get(seat.slot);
      if (prev !== undefined && prev !== key) history.clearSlot(seat.slot);
      seatIdentities.set(seat.slot, key);
    }
    for (const slot of seatIdentities.keys()) {
      if (!seen.has(slot)) {
        seatIdentities.delete(slot);
        history.clearSlot(slot);
      }
    }
  };

  const getPeerRttMs = (slot: number): number | null => {
    const rtt = readConnectedPeerRttMs(source, slot);
    history.record(slot, rtt, nowMs());
    return rtt;
  };

  return {
    getPeerRttMs,
    getAutoDelayFrames: (modeOverride) => {
      const view = getView();
      const localSlot = getLocalSlot();
      reconcileSeats(view);
      const sampled = new Map<number, number | null>();
      if (view) {
        for (const seat of view.seats) {
          if (seat.pid !== null && seat.connected && seat.slot !== localSlot) {
            sampled.set(seat.slot, getPeerRttMs(seat.slot));
          }
        }
      }
      return computeAutoDelayFrames(
        view,
        localSlot,
        (slot) => sampled.get(slot),
        (slot) => history.getSamples(slot),
        modeOverride,
        getPeerNormalStepMs,
      );
    },
    getMaxConnectedRemoteRttMs: () => {
      const view = getView();
      reconcileSeats(view);
      return maxConnectedRemotePeerRttMs(view, getLocalSlot(), getPeerRttMs);
    },
    finalizeStatsGameplayQuality: (summary) => {
      const view = getView();
      reconcileSeats(view);
      return finalizeStatsGameplayQuality(summary, view, getLocalSlot(), getPeerRttMs);
    },
  };
}

/** Reads the best available peer RTT in ms (measured > transport fallback), or null when disconnected. */
export function readConnectedPeerRttMs(
  source: {
    readonly isConnected?: () => boolean;
    readonly getMeasuredRttMs?: (slot: number) => number | null;
    readonly getRttMs?: (slot: number) => number | null;
  },
  slot: number,
): number | null {
  return source.isConnected && !source.isConnected()
    ? null
    : typeof source.getMeasuredRttMs === 'function'
      ? source.getMeasuredRttMs(slot)
      : typeof source.getRttMs === 'function'
        ? source.getRttMs(slot)
        : null;
}

/** Returns the maximum finite RTT (>= 0 ms) across connected remote seats, or null when unavailable. */
export function maxConnectedRemotePeerRttMs(
  view: RoomView | null,
  localSlot: number | null,
  getPeerRttMs: (slot: number) => number | null | undefined,
): number | null {
  if (!view) return null;
  let maxRtt: number | null = null;
  for (const seat of view.seats) {
    if (seat.pid === null || !seat.connected || seat.slot === localSlot) continue;
    const rtt = getPeerRttMs(seat.slot);
    if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 && (maxRtt === null || rtt > maxRtt)) {
      maxRtt = rtt;
    }
  }
  return maxRtt;
}

/** Finalizes a worker-emitted GQI summary using the best connected remote peer RTT, or returns undefined. */
export function finalizeStatsGameplayQuality(
  summary: GameplayQualitySummary | undefined,
  view: RoomView | null,
  localSlot: number | null,
  getPeerRttMs: (slot: number) => number | null | undefined,
): GameplayQualitySummary | undefined {
  if (!summary) return undefined;
  return finalizeGameplayQualityWithRtt(summary, maxConnectedRemotePeerRttMs(view, localSlot, getPeerRttMs));
}

/** Formats the `#delay-effective` readout string consistently across host-settings and live-emulator. */
export function formatEffectiveDelayText(
  delayAuto: boolean,
  autoDelayFrames: number,
  fixedDelayFrames: number,
  mode: string,
): string {
  if (mode === 'streaming') return '';
  return delayAuto ? `Auto (${autoDelayFrames})` : `Fixed (${fixedDelayFrames})`;
}
