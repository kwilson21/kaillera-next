import { REDUNDANCY_K } from '../../shared/constants.ts';
import { NEUTRAL_INPUT, inputsEqual, type N64Input } from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedTracker } from '../netcode/confirmed-tracker.ts';
import { ackFrameForSlots, buildGapAskReply, buildGapRepairWindow, lowestRemotePeerAck } from './gap-repair.ts';
import type { AttemptMode, DriverHost } from './worker-protocol.ts';

export const ACTIVITY_OR_LOSS_FRAMES = 180;
export const TRANSIENT_STALL_MS = 100;

export class ActivityLossTracker {
  private remaining = 0;

  reset(): void {
    this.remaining = 0;
  }

  trigger(): void {
    this.remaining = ACTIVITY_OR_LOSS_FRAMES;
  }

  step(input: N64Input): boolean {
    if (!inputsEqual(input, NEUTRAL_INPUT)) {
      this.remaining = ACTIVITY_OR_LOSS_FRAMES;
    } else if (this.remaining > 0) {
      this.remaining -= 1;
    }
    return this.remaining > 0;
  }

  isActive(): boolean {
    return this.remaining > 0;
  }
}

export class ExtAnchorBurst {
  private remaining = REDUNDANCY_K;
  private lastStartFrame = -1;

  reset(): void {
    this.remaining = REDUNDANCY_K;
    this.lastStartFrame = -1;
  }

  isActive(): boolean {
    return this.remaining > 0;
  }

  next(startFrame: number): boolean {
    if (this.remaining <= 0) return false;
    if (startFrame > this.lastStartFrame) {
      this.lastStartFrame = startFrame;
      this.remaining -= 1;
    }
    return true;
  }
}

export interface DriverSendPolicyParams {
  readonly tracker: ConfirmedTracker;
  readonly mode: AttemptMode;
  readonly attemptId: number;
  readonly localSlot: number;
  readonly remoteSlots: readonly number[];
  readonly simFrame: number;
  readonly newest: number;
  readonly recent: readonly N64Input[];
  readonly retransmit: boolean;
  readonly stallElapsedMs: number;
  readonly recentActivityOrLoss: boolean;
  readonly skipGapResend: boolean;
  readonly extBurst?: ExtAnchorBurst | undefined;
}

export interface DriverOutboundInput {
  readonly attemptId: number;
  readonly slot: number;
  readonly startFrame: number;
  readonly ackFrame: number;
  readonly frames: readonly N64Input[];
  readonly ext?: boolean | undefined;
}

export function countChangedInputFields(a: N64Input, b: N64Input): number {
  let changed = 0;
  if (a.buttons !== b.buttons) changed += 1;
  if (a.lx !== b.lx) changed += 1;
  if (a.ly !== b.ly) changed += 1;
  if (a.cx !== b.cx) changed += 1;
  if (a.cy !== b.cy) changed += 1;
  return changed;
}

/**
 * Adaptive steady-state frame selection:
 * - Rollback mode: `[f0]` on idle neutral (no recent activity/loss) or 4+ field churn;
 *   `[f0, f1]` when held, <= 3 changed fields, or neutral within the recent activity/loss window.
 * - Lockstep mode: `[f0]` (1 frame).
 */
export function selectSteadyStateFrames(
  mode: AttemptMode,
  f0: N64Input,
  f1: N64Input | undefined,
  recentActivityOrLoss = false,
): readonly N64Input[] {
  if (mode !== 'rollback' || !f1) return [f0];
  if (inputsEqual(f0, NEUTRAL_INPUT) && inputsEqual(f1, NEUTRAL_INPUT) && !recentActivityOrLoss) return [f0];
  if (inputsEqual(f0, f1) || countChangedInputFields(f0, f1) <= 3) return [f0, f1];
  return [f0];
}

/**
 * Steady-state uses adaptive 1f/2f self-healing; transient rollback stalls (< 100 ms) resend <= 2 frames,
 * while longer stalls (>= 100 ms) and lockstep stalls use the ack-anchored repair window.
 */
export function buildDriverInputPayload(p: DriverSendPolicyParams): DriverOutboundInput {
  const ackFrame = ackFrameForSlots(p.tracker, p.remoteSlots, p.simFrame);
  const f0 = p.recent[0] ?? p.tracker.getInput(p.localSlot, p.newest) ?? NEUTRAL_INPUT;
  const f1 = p.recent[1];
  const lowestAck = lowestRemotePeerAck(p.tracker, p.remoteSlots);
  const needAnchor =
    (p.retransmit && (lowestAck === null || lowestAck < REDUNDANCY_K || p.stallElapsedMs >= TRANSIENT_STALL_MS)) ||
    (p.extBurst ? (p.retransmit ? p.extBurst.isActive() : p.extBurst.next(p.newest)) : false);
  const withExt = (out: DriverOutboundInput): DriverOutboundInput => (needAnchor ? { ...out, ext: true } : out);
  if (!p.retransmit) {
    return withExt({
      attemptId: p.attemptId,
      slot: p.localSlot,
      startFrame: p.newest,
      ackFrame,
      frames: selectSteadyStateFrames(p.mode, f0, f1, p.recentActivityOrLoss),
    });
  }
  if (p.mode === 'rollback' && p.stallElapsedMs < TRANSIENT_STALL_MS) {
    const frames =
      !f1 || (inputsEqual(f0, NEUTRAL_INPUT) && inputsEqual(f1, NEUTRAL_INPUT) && !p.recentActivityOrLoss)
        ? [f0]
        : p.recent.slice(0, 2);
    return withExt({ attemptId: p.attemptId, slot: p.localSlot, startFrame: p.newest, ackFrame, frames });
  }
  const repair = !p.skipGapResend ? buildGapRepairWindow(p.tracker, p.localSlot, p.remoteSlots, p.newest) : null;
  if (repair) {
    return withExt({
      attemptId: p.attemptId,
      slot: p.localSlot,
      startFrame: repair.startFrame,
      ackFrame,
      frames: repair.frames,
    });
  }
  const repairAck = p.skipGapResend ? null : lowestAck;
  const count = repairAck === null ? p.recent.length : Math.min(REDUNDANCY_K, Math.max(2, p.newest - repairAck + 1));
  return withExt({
    attemptId: p.attemptId,
    slot: p.localSlot,
    startFrame: p.newest,
    ackFrame,
    frames: p.recent.slice(0, count),
  });
}

export function dispatchDriverLocalInput(p: DriverSendPolicyParams & { readonly host: DriverHost }): void {
  if (p.remoteSlots.length === 0) {
    if (!p.retransmit && p.recent[0]) {
      p.host.emitLocalInputRecord?.({
        attemptId: p.attemptId,
        slot: p.localSlot,
        frame: p.newest,
        input: p.recent[0],
      });
    }
    return;
  }
  p.host.sendLocalInput(buildDriverInputPayload(p));
}

export function dispatchDriverGapAskReply(p: {
  readonly tracker: ConfirmedTracker;
  readonly host: DriverHost;
  readonly attemptId: number;
  readonly localSlot: number;
  readonly remoteSlots: readonly number[];
  readonly simFrame: number;
  readonly fromSlot: number;
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly extBurst?: ExtAnchorBurst | undefined;
}): boolean {
  const ack = ackFrameForSlots(p.tracker, p.remoteSlots, p.simFrame);
  const reply = buildGapAskReply(p.tracker, p.attemptId, p.localSlot, ack, p.fromFrame, p.toFrame);
  if (!reply) return false;
  const peerAck = p.tracker.getPeerAck(p.fromSlot);
  const ext = (p.extBurst?.isActive() ?? false) || peerAck < REDUNDANCY_K || p.fromFrame < REDUNDANCY_K;
  p.host.sendLocalInput(ext ? { ...reply, targetSlot: p.fromSlot, ext: true } : { ...reply, targetSlot: p.fromSlot });
  return true;
}
