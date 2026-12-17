import { MAX_DELAY, MAX_PLAYERS, MIN_DELAY } from '../../shared/constants.ts';
import type { GameMode, RoomView } from '../../shared/protocol/room-schemas.ts';
import type { AttemptMode } from '../workers/worker-protocol.ts';
import { DEFAULT_AUTO_DELAY_FRAMES } from './auto-delay.ts';

/** Bit `slot` set for every seat that participates in the attempt: occupied and not sealed. */
export function seatMaskOf(view: RoomView): number {
  let mask = 0;
  if (view.state === 'playing' && view.attemptSlots !== undefined) {
    for (const slot of view.attemptSlots) {
      const seat = view.seats[slot];
      if (seat && seat.pid !== null && seat.sealedAtFrame === null && slot >= 0 && slot < MAX_PLAYERS) {
        mask |= 1 << slot;
      }
    }
    return mask;
  }
  for (const seat of view.seats) {
    if (seat.pid !== null && seat.sealedAtFrame === null && seat.slot >= 0 && seat.slot < MAX_PLAYERS) {
      mask |= 1 << seat.slot;
    }
  }
  return mask;
}

export function popcount(mask: number): number {
  let n = 0;
  for (let m = mask >>> 0; m !== 0; m &= m - 1) n += 1;
  return n;
}

/** Seats the RoomDO counts as players when validating `start-attempt` (occupied and connected). */
export function connectedPlayerCount(view: RoomView | null): number {
  if (!view) return 1;
  let n = 0;
  for (const seat of view.seats) if (seat.pid !== null && seat.connected) n += 1;
  return Math.max(1, n);
}

/** Streaming host boots locally in rollback mode; non-host guests receive the stream without booting WASM. */
export function engineModeFor(mode: GameMode): AttemptMode {
  return mode === 'lockstep' ? 'lockstep' : 'rollback';
}

/** Fixed delay for a start-attempt request: solo is 0, otherwise the user's choice clamped to [MIN, MAX] (Auto = 1). */
export function delayForStart(connectedPlayers: number, selectValue: string | undefined): number {
  if (connectedPlayers <= 1) return 0;
  const parsed = selectValue === undefined || selectValue === 'auto' ? DEFAULT_AUTO_DELAY_FRAMES : Number(selectValue);
  return Math.max(
    MIN_DELAY,
    Math.min(MAX_DELAY, Number.isFinite(parsed) ? Math.trunc(parsed) : DEFAULT_AUTO_DELAY_FRAMES),
  );
}

/**
 * Freezes the participating-slot mask of an attempt the first time the attempt is observed in a `RoomView`.
 * A booted engine is never reconfigured, so later seat churn (joins, seals, leaves) cannot change its mask.
 */
export class AttemptMaskRegistry {
  private static readonly MAX_ENTRIES = 16;
  private readonly masks = new Map<number, number>();

  observe(view: RoomView): number {
    const known = this.masks.get(view.attemptId);
    if (known !== undefined) return known;
    const mask = seatMaskOf(view);
    this.masks.set(view.attemptId, mask);
    while (this.masks.size > AttemptMaskRegistry.MAX_ENTRIES) {
      const oldest = this.masks.keys().next();
      if (oldest.done) break;
      this.masks.delete(oldest.value);
    }
    return mask;
  }

  get(attemptId: number): number | undefined {
    return this.masks.get(attemptId);
  }
}

export interface EngineBootPlan {
  readonly kind: 'boot';
  readonly attemptId: number;
  readonly localSlot: number;
  readonly activeSlotMask: number;
  readonly delayFrames: number;
  readonly mode: AttemptMode;
  readonly streamingHost?: boolean;
}

export interface EngineSpectatePlan {
  readonly kind: 'spectate';
  readonly attemptId: number;
}

export interface EngineStreamGuestPlan {
  readonly kind: 'stream-guest';
  readonly attemptId: number;
  readonly localSlot: number;
  readonly hostSlot: number;
}

export interface EngineIdlePlan {
  readonly kind: 'idle';
}

export interface PlanInput {
  readonly view: RoomView | null;
  readonly soloRequested: boolean;
  readonly localSlot: number | null;
  /** Mask frozen by `AttemptMaskRegistry` for `view.attemptId`, if any. */
  readonly frozenMask: number | undefined;
  /** True only when the caller wires an `onStreamingGuest` viewer consumer (gates D1b routing). */
  readonly streamingGuestEnabled?: boolean | undefined;
}

/**
 * Decides what to boot:
 * - `?solo=1` boots immediately as a local solo session (attemptId 0, slot 0, delay 0).
 * - Outside a playing attempt in a room lobby (`!view || view.state !== 'playing'`), returns `'idle'` so
 *   selecting / switching a ROM via "Use" keeps the lobby overlay open and never auto-starts the game.
 * - Inside a playing attempt:
 *   - In `streaming` mode with `streamingGuestEnabled: true`, ONLY `view.matchHostSlot` boots WASM (preserving
 *     all attempt controller slots in `activeSlotMask` at `delayFrames: 0`); non-host seated players return
 *     `'stream-guest'`, and clients without a seat in the frozen mask (or `matchHostSlot === null`) return `'spectate'`.
 *   - Otherwise seated clients boot rollback/lockstep with the attempt's frozen mask, and others return `'spectate'`.
 */
export function planEngineBoot(
  input: PlanInput,
): EngineBootPlan | EngineStreamGuestPlan | EngineSpectatePlan | EngineIdlePlan {
  const { view, soloRequested, localSlot, frozenMask, streamingGuestEnabled } = input;
  if (soloRequested) {
    return { kind: 'boot', attemptId: 0, localSlot: 0, activeSlotMask: 1, delayFrames: 0, mode: 'rollback' };
  }
  if (!view || view.state !== 'playing' || view.attemptId < 1) {
    return { kind: 'idle' };
  }
  const mask = frozenMask ?? seatMaskOf(view);
  if (localSlot === null || localSlot < 0 || localSlot >= MAX_PLAYERS || (mask & (1 << localSlot)) === 0) {
    return { kind: 'spectate', attemptId: view.attemptId };
  }
  if (view.mode === 'streaming' && streamingGuestEnabled === true) {
    if (view.matchHostSlot === null) {
      return { kind: 'spectate', attemptId: view.attemptId };
    }
    if (localSlot !== view.matchHostSlot) {
      return {
        kind: 'stream-guest',
        attemptId: view.attemptId,
        localSlot,
        hostSlot: view.matchHostSlot,
      };
    }
    return {
      kind: 'boot',
      attemptId: view.attemptId,
      localSlot,
      activeSlotMask: mask,
      delayFrames: 0,
      mode: 'rollback',
      streamingHost: true,
    };
  }
  return {
    kind: 'boot',
    attemptId: view.attemptId,
    localSlot,
    activeSlotMask: mask,
    delayFrames: popcount(mask) === 1 ? 0 : Math.max(MIN_DELAY, Math.min(MAX_DELAY, view.delay)),
    mode: engineModeFor(view.mode),
  };
}
