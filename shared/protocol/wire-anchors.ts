import { MAX_PLAYERS } from '../constants.ts';

export interface SlotAttemptAnchor {
  attemptId: number;
  lastStartFrame: number;
}

export interface ResolvedAnchor {
  readonly attemptId: number;
  readonly startFrame: number;
  readonly ackFrame: number | null;
}

/** Per-receiver context for monotonic u8/u16 `startFrame` rollover and 32-bit `attemptId` anchoring. */
export interface InputDecodeContext {
  readonly anchors: ReadonlyArray<Map<number, SlotAttemptAnchor>>;
}

export function createInputDecodeContext(): InputDecodeContext {
  return { anchors: Array.from({ length: MAX_PLAYERS }, () => new Map<number, SlotAttemptAnchor>()) };
}

export function reconstructRollover(anchor: number, lowBits: number, bits: 8 | 16): number {
  const period = bits === 8 ? 0x100 : 0x10000;
  const half = period >>> 1;
  let delta = lowBits - (anchor & (period - 1));
  if (delta < -half) delta += period;
  else if (delta > half) delta -= period;
  const candidate = anchor + delta;
  return candidate >= 0 && candidate < 0x80000000 ? candidate : lowBits;
}

export function resolveAnchor(
  ctx: InputDecodeContext | undefined,
  slot: number,
  attemptTag4: number,
  lowBits: number,
  bits: 8 | 16,
  ext: ResolvedAnchor | null,
): ResolvedAnchor {
  if (ext !== null) return ext;
  const anchored = ctx?.anchors[slot]?.get(attemptTag4);
  if (!anchored) return { attemptId: attemptTag4, startFrame: lowBits, ackFrame: null };
  return {
    attemptId: anchored.attemptId,
    startFrame: reconstructRollover(anchored.lastStartFrame, lowBits, bits),
    ackFrame: null,
  };
}

export function commitAnchor(
  ctx: InputDecodeContext | undefined,
  slot: number,
  attemptTag4: number,
  attemptId: number,
  startFrame: number,
): void {
  const slotMap = ctx?.anchors[slot];
  if (!slotMap) return;
  const prev = slotMap.get(attemptTag4);
  if (prev && prev.attemptId === attemptId) {
    if (startFrame > prev.lastStartFrame) prev.lastStartFrame = startFrame;
  } else {
    slotMap.set(attemptTag4, { attemptId, lastStartFrame: startFrame });
  }
}
