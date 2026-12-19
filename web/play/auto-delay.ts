import { MAX_DELAY, MIN_DELAY, SOLO_DELAY } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { finalizeGameplayQualityWithRtt, type GameplayQualitySummary } from '../netcode/gameplay-quality.ts';

// Cold-start fallback matches measured rollback delay (1f up to ~150 ms RTT) so
// unmeasured attempts keep 16.66 ms headroom inside the 33.3 ms latency budget.
export const DEFAULT_AUTO_DELAY_FRAMES = 1;
export const RB_ROLLBACK_BUDGET_FRAMES = 4;
const AUTO_DELAY_FRAME_MS = 16.67;

/**
 * Computes optimal fixed delay from live peer RTTs:
 * - Solo (<= 1 connected player): 0 (`SOLO_DELAY`)
 * - Unknown / unmeasured RTT across active remotes: fallback `1` (`DEFAULT_AUTO_DELAY_FRAMES`)
 * - Otherwise: `clamp(round(maxPeerRttMs / (2 * 16.67)) - budget, MIN_DELAY, MAX_DELAY)`
 *   where rollback absorbs `RB_ROLLBACK_BUDGET_FRAMES` (4f) and lockstep uses `0`.
 */
export function computeAutoDelayFrames(
  view: RoomView | null,
  localSlot: number | null,
  getPeerRttMs?: ((slot: number) => number | null | undefined) | undefined,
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

  let maxRttMs = 0;
  let hasMeasured = false;
  if (getPeerRttMs) {
    for (const slot of remoteSlots) {
      const rtt = getPeerRttMs(slot);
      if (typeof rtt === 'number' && Number.isFinite(rtt) && rtt > 0) {
        hasMeasured = true;
        if (rtt > maxRttMs) maxRttMs = rtt;
      }
    }
  }
  if (!hasMeasured) return DEFAULT_AUTO_DELAY_FRAMES;
  const arrivalFrames = Math.round(maxRttMs / (2 * AUTO_DELAY_FRAME_MS));
  const budget = view.mode === 'lockstep' ? 0 : RB_ROLLBACK_BUDGET_FRAMES;
  return Math.max(MIN_DELAY, Math.min(MAX_DELAY, arrivalFrames - budget));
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
