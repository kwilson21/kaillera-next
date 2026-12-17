import { INPUT_WIRE_VERSION, MAX_PLAYERS, REDUNDANCY_K } from '../../shared/constants.ts';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';

type ControlGapAsk = Extract<ControlMessage, { type: 'gap-ask' }>;
import {
  NEUTRAL_INPUT,
  createInputDecodeContext,
  decodeInputPacket,
  encodeInputPacket,
  inputsEqual,
  peekInputSlot,
  type InputDecodeContext,
  type InputPacket,
  type N64Input,
} from '../../shared/protocol/wire-codec.ts';
import type { ConfirmedTracker } from './confirmed-tracker.ts';

export const ROLLBACK_RETRANSMIT_MS = 50;
export const ROLLBACK_OOO_NACK_COOLDOWN_MS = 90;
export const ROLLBACK_GAP_ASK_CADENCE_MS = 90;
export const ROLLBACK_GAP_REPLY_DEDUP_MS = 40;
export const ROLLBACK_ACTIVITY_OR_LOSS_FRAMES = 180;
export const ROLLBACK_TRANSIENT_STALL_MS = 100;

export function countChangedInputFields(a: N64Input, b: N64Input): number {
  let changed = 0;
  if (a.buttons !== b.buttons) changed += 1;
  if (a.lx !== b.lx) changed += 1;
  if (a.ly !== b.ly) changed += 1;
  if (a.cx !== b.cx) changed += 1;
  if (a.cy !== b.cy) changed += 1;
  return changed;
}

// Single-path unordered Wire v3 with adaptive K=1/2 beats v1 dual-input (44-71% BW savings,
// doubles packet rate) and button Edge-FEC (loses to loss-window redundancy while hurting BW),
// delivering 80.1-84.8% total bandwidth reduction across idle, typical, churn, and 3% loss.
export function selectSteadyStateInputFrames(f0: N64Input, f1?: N64Input, recentActivityOrLoss = false): N64Input[] {
  if (!f1) return [f0];
  if (inputsEqual(f0, NEUTRAL_INPUT) && inputsEqual(f1, NEUTRAL_INPUT) && !recentActivityOrLoss) return [f0];
  if (inputsEqual(f0, f1) || countChangedInputFields(f0, f1) <= 3) return [f0, f1];
  return [f0];
}

export function resetInputDecodeContext(ctx: InputDecodeContext): void {
  for (const map of ctx.anchors) map.clear();
}

export function decodeValidatedRemoteInput(
  payload: Uint8Array,
  fromSlot: number,
  attemptId: number,
  ctx: InputDecodeContext,
): InputPacket | null {
  const claimedSlot = peekInputSlot(payload);
  if (claimedSlot !== null && claimedSlot !== fromSlot) return null;
  const decoded = decodeInputPacket(payload, ctx, { expectedAttemptId: attemptId });
  if (!decoded.ok) return null;
  const pkt = decoded.packet;
  return pkt.attemptId === attemptId && pkt.slot === fromSlot ? pkt : null;
}

export function collectMissingGapAsks(
  tracker: ConfirmedTracker,
  activeSlots: readonly number[],
  localSlot: number,
  attemptId: number,
  currentFrame: number,
  delay: number,
): ControlGapAsk[] {
  const asks: ControlGapAsk[] = [];
  for (const slot of activeSlots) {
    if (slot === localSlot || tracker.getSealFrame(slot) >= 0) continue;
    const missingFrom = tracker.getHighestContiguous(slot) + 1;
    if (missingFrom <= currentFrame) {
      asks.push({
        type: 'gap-ask',
        attemptId,
        targetSlot: slot,
        fromFrame: missingFrom,
        toFrame: Math.min(missingFrom + REDUNDANCY_K - 1, currentFrame + delay),
      });
    }
  }
  return asks;
}

export function encodeSteadyInputPacket(
  attemptId: number,
  slot: number,
  startFrame: number,
  ackFrame: number,
  input: N64Input,
  prevInput?: N64Input,
  recentActivityOrLoss = false,
  ext = false,
): Uint8Array<ArrayBuffer> {
  return encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId,
      slot,
      startFrame,
      ackFrame,
      frames: selectSteadyStateInputFrames(input, prevInput, recentActivityOrLoss),
    },
    ext ? { ext: true } : undefined,
  );
}

export function encodeGapAskReplyPacket(
  tracker: ConfirmedTracker,
  attemptId: number,
  localSlot: number,
  ackFrame: number,
  fromFrame: number,
  toFrame: number,
  ext = false,
): Uint8Array<ArrayBuffer> | null {
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < 0 || toFrame < fromFrame) {
    return null;
  }
  const end = Math.min(toFrame, fromFrame + REDUNDANCY_K - 1);
  const frames: N64Input[] = [];
  let newest = -1;
  for (let f = end; f >= fromFrame; f -= 1) {
    const inp = tracker.getInput(localSlot, f);
    if (!inp) {
      if (newest >= 0) break;
      continue;
    }
    if (newest < 0) newest = f;
    frames.push(inp);
  }
  if (newest < 0 || frames.length === 0) return null;
  return encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId,
      slot: localSlot,
      startFrame: newest,
      ackFrame,
      frames,
    },
    ext ? { ext: true } : undefined,
  );
}

export function encodeStallRetransmitPacket(
  tracker: ConfirmedTracker,
  attemptId: number,
  localSlot: number,
  activeSlots: readonly number[],
  newestFrame: number,
  ackFrame: number,
  ext = false,
): Uint8Array<ArrayBuffer> {
  const opts = ext ? { ext: true } : undefined;
  let lowestAck = Number.MAX_SAFE_INTEGER;
  for (const s of activeSlots) {
    if (s === localSlot || tracker.getSealFrame(s) >= 0) continue;
    lowestAck = Math.min(lowestAck, tracker.getPeerAck(s));
  }
  if (lowestAck !== Number.MAX_SAFE_INTEGER) {
    const first = lowestAck + 1;
    if (first >= 0 && first < newestFrame - (REDUNDANCY_K - 1)) {
      const end = first + REDUNDANCY_K - 1;
      const repair: N64Input[] = [];
      let complete = true;
      for (let f = end; f >= first; f -= 1) {
        const inp = tracker.getInput(localSlot, f);
        if (!inp) {
          complete = false;
          break;
        }
        repair.push(inp);
      }
      if (complete && repair.length > 0) {
        return encodeInputPacket(
          {
            version: INPUT_WIRE_VERSION,
            attemptId,
            slot: localSlot,
            startFrame: end,
            ackFrame,
            frames: repair,
          },
          opts,
        );
      }
    }
  }
  const maxFallback =
    lowestAck !== Number.MAX_SAFE_INTEGER
      ? Math.min(REDUNDANCY_K, Math.max(2, newestFrame - lowestAck + 1))
      : REDUNDANCY_K;
  const frames: N64Input[] = [];
  for (let i = 0; i < maxFallback && newestFrame - i >= 0; i += 1) {
    frames.push(tracker.getInput(localSlot, newestFrame - i) ?? NEUTRAL_INPUT);
  }
  return encodeInputPacket(
    {
      version: INPUT_WIRE_VERSION,
      attemptId,
      slot: localSlot,
      startFrame: newestFrame,
      ackFrame,
      frames,
    },
    opts,
  );
}

/** Encapsulates Wire v3 steady-state adaptive 1f/2f send, stall repair, NACK dedup, and decode context. */
export class RollbackWireTransport {
  readonly decodeCtx: InputDecodeContext = createInputDecodeContext();
  private readonly oooNack = new RollbackOooNackTracker();
  private readonly lastAskMs = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);
  private readonly lastAskTick = new Int32Array(MAX_PLAYERS).fill(-100);
  private readonly lastAskFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastReplyAt = new Float64Array(MAX_PLAYERS).fill(Number.NEGATIVE_INFINITY);
  private readonly lastReplyTick = new Int32Array(MAX_PLAYERS).fill(-100);
  private readonly lastReplyFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastReplyTo = new Int32Array(MAX_PLAYERS).fill(-1);
  private lastSendMs = Number.NEGATIVE_INFINITY;
  private stallStartMs: number | null = null;
  private stalledTotalTicks = 0;
  private stalledTicksSinceSend = 0;
  private tickCount = 0;
  private activityOrLossFrames = 0;
  private extBurstRemaining = REDUNDANCY_K;
  private extLastStartFrame = -1;

  resetExtBurst(): void {
    this.extBurstRemaining = REDUNDANCY_K;
    this.extLastStartFrame = -1;
  }

  hasExtBurst(): boolean {
    return this.extBurstRemaining > 0;
  }

  private nextExtFlag(startFrame: number): boolean {
    if (this.extBurstRemaining <= 0) return false;
    if (startFrame > this.extLastStartFrame) {
      this.extLastStartFrame = startFrame;
      this.extBurstRemaining -= 1;
    }
    return true;
  }

  resetDecodeContext(): void {
    resetInputDecodeContext(this.decodeCtx);
    this.resetExtBurst();
    this.oooNack.reset();
    this.lastAskMs.fill(Number.NEGATIVE_INFINITY);
    this.lastAskTick.fill(-100);
    this.lastAskFrom.fill(-1);
    this.lastReplyAt.fill(Number.NEGATIVE_INFINITY);
    this.lastReplyTick.fill(-100);
    this.lastReplyFrom.fill(-1);
    this.lastReplyTo.fill(-1);
    this.stallStartMs = null;
    this.stalledTotalTicks = 0;
    this.stalledTicksSinceSend = 0;
    this.activityOrLossFrames = 0;
  }

  noteActivityOrLoss(): void {
    this.activityOrLossFrames = ROLLBACK_ACTIVITY_OR_LOSS_FRAMES;
  }

  sendSteadyInput(
    sendInputs: (payload: Uint8Array) => void,
    attemptId: number,
    localSlot: number,
    inputFrame: number,
    ackFrame: number,
    input: N64Input,
    nowMs: number,
    prevInput?: N64Input,
  ): void {
    this.tickCount += 1;
    this.lastSendMs = nowMs;
    this.stallStartMs = null;
    this.stalledTotalTicks = 0;
    this.stalledTicksSinceSend = 0;
    if (!inputsEqual(input, NEUTRAL_INPUT)) {
      this.activityOrLossFrames = ROLLBACK_ACTIVITY_OR_LOSS_FRAMES;
    } else if (this.activityOrLossFrames > 0) {
      this.activityOrLossFrames -= 1;
    }
    const active = this.activityOrLossFrames > 0;
    const ext = this.nextExtFlag(inputFrame);
    sendInputs(encodeSteadyInputPacket(attemptId, localSlot, inputFrame, ackFrame, input, prevInput, active, ext));
  }

  handleStall(
    sendInputs: (payload: Uint8Array) => void,
    sendControl: (msg: ControlGapAsk, targetSlot?: number) => void,
    tracker: ConfirmedTracker,
    activeSlots: readonly number[],
    localSlot: number,
    attemptId: number,
    currentFrame: number,
    delay: number,
    lastSentInputFrame: number,
    nowMs: number,
  ): void {
    this.tickCount += 1;
    if (this.stallStartMs === null) this.stallStartMs = nowMs;
    this.stalledTotalTicks += 1;
    for (const ask of collectMissingGapAsks(tracker, activeSlots, localSlot, attemptId, currentFrame, delay)) {
      const slot = ask.targetSlot;
      const prevMs = this.lastAskMs[slot] ?? Number.NEGATIVE_INFINITY;
      const prevTick = this.lastAskTick[slot] ?? -100;
      const prevFrom = this.lastAskFrom[slot] ?? -1;
      if (prevFrom === ask.fromFrame && nowMs - prevMs < ROLLBACK_GAP_ASK_CADENCE_MS && this.tickCount - prevTick < 6) {
        continue;
      }
      this.lastAskMs[slot] = nowMs;
      this.lastAskTick[slot] = this.tickCount;
      this.lastAskFrom[slot] = ask.fromFrame;
      this.activityOrLossFrames = ROLLBACK_ACTIVITY_OR_LOSS_FRAMES;
      sendControl(ask, slot);
    }
    if (lastSentInputFrame < 0 || activeSlots.length <= 1) return;
    this.stalledTicksSinceSend += 1;
    if (nowMs - this.lastSendMs < ROLLBACK_RETRANSMIT_MS && this.stalledTicksSinceSend < 4) return;
    this.lastSendMs = nowMs;
    this.stalledTicksSinceSend = 0;
    const stallElapsedMs = Math.max(0, nowMs - this.stallStartMs);
    let lowestAck = Number.MAX_SAFE_INTEGER;
    for (const s of activeSlots) {
      if (s !== localSlot && tracker.getSealFrame(s) < 0) lowestAck = Math.min(lowestAck, tracker.getPeerAck(s));
    }
    const needAnchor = this.hasExtBurst() || lowestAck < REDUNDANCY_K;
    if (stallElapsedMs < ROLLBACK_TRANSIENT_STALL_MS && this.stalledTotalTicks < 6) {
      const f0 = tracker.getInput(localSlot, lastSentInputFrame) ?? NEUTRAL_INPUT;
      const f1 = lastSentInputFrame > 0 ? tracker.getInput(localSlot, lastSentInputFrame - 1) : null;
      const frames =
        !f1 || (inputsEqual(f0, NEUTRAL_INPUT) && inputsEqual(f1, NEUTRAL_INPUT) && this.activityOrLossFrames === 0)
          ? [f0]
          : [f0, f1];
      sendInputs(
        encodeInputPacket(
          {
            version: INPUT_WIRE_VERSION,
            attemptId,
            slot: localSlot,
            startFrame: lastSentInputFrame,
            ackFrame: tracker.getLocalConfirmedFrame(),
            frames,
          },
          needAnchor ? { ext: true } : undefined,
        ),
      );
      return;
    }
    sendInputs(
      encodeStallRetransmitPacket(
        tracker,
        attemptId,
        localSlot,
        activeSlots,
        lastSentInputFrame,
        tracker.getLocalConfirmedFrame(),
        true,
      ),
    );
  }

  collectOooNack(
    tracker: ConfirmedTracker,
    attemptId: number,
    slot: number,
    maxAcceptedFrame: number,
    nowMs: number = Date.now(),
  ): ControlGapAsk | null {
    if (slot >= 0 && slot < MAX_PLAYERS) {
      const prevMs = this.lastAskMs[slot] ?? Number.NEGATIVE_INFINITY;
      const prevTick = this.lastAskTick[slot] ?? -100;
      if (nowMs - prevMs < ROLLBACK_OOO_NACK_COOLDOWN_MS && this.tickCount - prevTick < 6) {
        return null;
      }
    }
    const ask = this.oooNack.collect(tracker, attemptId, slot, maxAcceptedFrame);
    if (ask && slot >= 0 && slot < MAX_PLAYERS) {
      this.lastAskMs[slot] = nowMs;
      this.lastAskTick[slot] = this.tickCount;
      this.lastAskFrom[slot] = ask.fromFrame;
      this.activityOrLossFrames = ROLLBACK_ACTIVITY_OR_LOSS_FRAMES;
    }
    return ask;
  }

  shouldReplyToGapAsk(fromSlot: number, fromFrame: number, toFrame: number, nowMs: number = Date.now()): boolean {
    if (fromSlot < 0 || fromSlot >= MAX_PLAYERS) return true;
    const prevMs = this.lastReplyAt[fromSlot] ?? Number.NEGATIVE_INFINITY;
    const prevTick = this.lastReplyTick[fromSlot] ?? -100;
    if (
      this.lastReplyFrom[fromSlot] === fromFrame &&
      this.lastReplyTo[fromSlot] === toFrame &&
      nowMs - prevMs < ROLLBACK_GAP_REPLY_DEDUP_MS &&
      this.tickCount - prevTick < 3
    ) {
      return false;
    }
    this.lastReplyAt[fromSlot] = nowMs;
    this.lastReplyTick[fromSlot] = this.tickCount;
    this.lastReplyFrom[fromSlot] = fromFrame;
    this.lastReplyTo[fromSlot] = toFrame;
    this.activityOrLossFrames = ROLLBACK_ACTIVITY_OR_LOSS_FRAMES;
    return true;
  }
}

/** Deterministic per-slot out-of-order NACK tracker for `RollbackSession`. */
export class RollbackOooNackTracker {
  private readonly lastFrom = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly lastStart = new Int32Array(MAX_PLAYERS).fill(-1);

  reset(): void {
    this.lastFrom.fill(-1);
    this.lastStart.fill(-1);
  }

  collect(tracker: ConfirmedTracker, attemptId: number, slot: number, maxAcceptedFrame: number): ControlGapAsk | null {
    if (maxAcceptedFrame < 0 || slot < 0 || slot >= MAX_PLAYERS || tracker.getSealFrame(slot) >= 0) return null;
    const fromFrame = tracker.getHighestContiguous(slot) + 1;
    if (maxAcceptedFrame <= fromFrame) return null;
    const toFrame = Math.min(fromFrame + REDUNDANCY_K - 1, maxAcceptedFrame - 1);
    if (toFrame < fromFrame) return null;
    if (fromFrame === this.lastFrom[slot] && maxAcceptedFrame < (this.lastStart[slot] ?? -1) + 3) {
      return null;
    }
    this.lastFrom[slot] = fromFrame;
    this.lastStart[slot] = maxAcceptedFrame;
    return { type: 'gap-ask', attemptId, targetSlot: slot, fromFrame, toFrame };
  }
}
