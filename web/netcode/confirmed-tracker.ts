import { MAX_PLAYERS } from '../../shared/constants.ts';
import { NEUTRAL_INPUT, type N64Input } from '../../shared/protocol/wire-codec.ts';

const INPUT_RING_CAP = 512; // power of 2 (~8.5s @ 60 Hz)
const INPUT_RING_MASK = INPUT_RING_CAP - 1;

/**
 * Tracks authoritative received inputs, explicit peer acks, local confirmed frame,
 * and departed-slot sealFrame per ADR v3.1 D7 & D18.
 * Allocation-free flat circular rings per slot; zero DOM/WebRTC/RoomDO imports.
 */
export class ConfirmedTracker {
  readonly attemptId: number;
  readonly localSlot: number;
  private readonly activeMask = new Uint8Array(MAX_PLAYERS);
  private readonly activeList: number[] = [];
  private readonly ringFrames: Int32Array;
  private readonly ringInputs: Array<N64Input | undefined>;
  private readonly highestContiguous = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly peerAckFrame = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly sealFrames = new Int32Array(MAX_PLAYERS).fill(-1);
  private cachedConfirmed = -1;

  constructor(attemptId: number, localSlot: number, activeSlots: readonly number[], seedFrame = -1) {
    this.attemptId = attemptId;
    this.localSlot = localSlot;
    this.ringFrames = new Int32Array(MAX_PLAYERS * INPUT_RING_CAP).fill(-1);
    this.ringInputs = new Array<N64Input | undefined>(MAX_PLAYERS * INPUT_RING_CAP).fill(undefined);
    for (const slot of activeSlots) {
      this.activeMask[slot] = 1;
      this.activeList.push(slot);
      this.highestContiguous[slot] = seedFrame;
      this.peerAckFrame[slot] = seedFrame;
    }
    this.recomputeConfirmed();
  }

  addSlot(slot: number, seedFrame: number): void {
    if (this.activeMask[slot] === 0) {
      this.activeMask[slot] = 1;
      this.activeList.push(slot);
    }
    if ((this.highestContiguous[slot] ?? -1) < seedFrame) {
      this.highestContiguous[slot] = seedFrame;
    }
    if ((this.peerAckFrame[slot] ?? -1) < seedFrame) {
      this.peerAckFrame[slot] = seedFrame;
    }
    this.sealFrames[slot] = -1;
    this.recomputeConfirmed();
  }

  /** Record a real authored input for `(slot, frame)`. Returns true if newly stored. */
  recordInput(slot: number, frame: number, input: N64Input): boolean {
    if (frame < 0 || slot < 0 || slot >= MAX_PLAYERS) return false;
    const prevContig = this.highestContiguous[slot] ?? -1;
    if (frame <= prevContig) return false;
    const seal = this.sealFrames[slot] ?? -1;
    if (seal >= 0 && frame >= seal) return false;

    const base = slot * INPUT_RING_CAP;
    const idx = base + (frame & INPUT_RING_MASK);
    if (this.ringFrames[idx] === frame) return false;

    this.ringFrames[idx] = frame;
    this.ringInputs[idx] = input;

    let contig = prevContig;
    while (this.ringFrames[base + ((contig + 1) & INPUT_RING_MASK)] === contig + 1) {
      contig += 1;
    }
    if (contig !== prevContig) {
      this.highestContiguous[slot] = contig;
      this.recomputeConfirmed();
    }
    return true;
  }

  /** Record explicit peer ack reported in an input packet (D7). */
  recordPeerAck(fromSlot: number, ackFrame: number): void {
    const prev = this.peerAckFrame[fromSlot] ?? -1;
    if (ackFrame > prev) {
      this.peerAckFrame[fromSlot] = ackFrame;
    }
  }

  /** Highest frame `slot` has explicitly acked (seeded with the bootstrap frame); -1 when unknown. */
  getPeerAck(slot: number): number {
    return this.peerAckFrame[slot] ?? -1;
  }

  /** Apply RoomDO-authoritative sealFrame for a departed slot (frames >= sealFrame become neutral). */
  applySealFrame(departedSlot: number, sealFrame: number): void {
    this.sealFrames[departedSlot] = sealFrame;
    const base = departedSlot * INPUT_RING_CAP;
    for (let i = 0; i < INPUT_RING_CAP; i += 1) {
      const idx = base + i;
      if ((this.ringFrames[idx] ?? -1) >= sealFrame) {
        this.ringFrames[idx] = -1;
        this.ringInputs[idx] = undefined;
      }
    }
    if ((this.highestContiguous[departedSlot] ?? -1) >= sealFrame) {
      this.highestContiguous[departedSlot] = sealFrame - 1;
    }
    this.recomputeConfirmed();
  }

  getSealFrame(slot: number): number {
    return this.sealFrames[slot] ?? -1;
  }

  getHighestContiguous(slot: number): number {
    return this.highestContiguous[slot] ?? -1;
  }

  getInput(slot: number, frame: number): N64Input | null {
    const seal = this.sealFrames[slot] ?? -1;
    if (seal >= 0 && frame >= seal) return NEUTRAL_INPUT;
    const idx = slot * INPUT_RING_CAP + (frame & INPUT_RING_MASK);
    if (this.ringFrames[idx] !== frame) return null;
    return this.ringInputs[idx] ?? null;
  }

  hasRealOrSealedInput(slot: number, frame: number): boolean {
    const seal = this.sealFrames[slot] ?? -1;
    if (seal >= 0 && frame >= seal) return true;
    return this.ringFrames[slot * INPUT_RING_CAP + (frame & INPUT_RING_MASK)] === frame;
  }

  getLocalConfirmedFrame(): number {
    return this.cachedConfirmed;
  }

  private recomputeConfirmed(): void {
    let minFrame = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < this.activeList.length; i += 1) {
      const slot = this.activeList[i]!;
      const seal = this.sealFrames[slot] ?? -1;
      const contig = this.highestContiguous[slot] ?? -1;
      const effective = seal >= 0 && contig >= seal - 1 ? Number.MAX_SAFE_INTEGER : contig;
      if (effective < minFrame) minFrame = effective;
    }
    this.cachedConfirmed =
      minFrame === Number.MAX_SAFE_INTEGER ? (this.highestContiguous[this.localSlot] ?? -1) : minFrame;
  }

  getGloballyAckedFrame(): number {
    let minAck = this.getLocalConfirmedFrame();
    for (let i = 0; i < this.activeList.length; i += 1) {
      const slot = this.activeList[i]!;
      if (slot === this.localSlot) continue;
      if ((this.sealFrames[slot] ?? -1) >= 0) continue;
      const ack = this.peerAckFrame[slot] ?? -1;
      if (ack < minAck) minAck = ack;
    }
    return minAck;
  }

  exportPreSealTail(departedSlot: number, fromFrame: number): Array<readonly [number, N64Input]> {
    if (departedSlot < 0 || departedSlot >= MAX_PLAYERS) return [];
    const seal = this.sealFrames[departedSlot] ?? -1;
    if (seal < 0) return [];
    const start = Math.max(0, fromFrame);
    const out: Array<readonly [number, N64Input]> = [];
    const base = departedSlot * INPUT_RING_CAP;
    for (let i = 0; i < INPUT_RING_CAP; i += 1) {
      const f = this.ringFrames[base + i] ?? -1;
      const inp = f >= start && f < seal ? this.ringInputs[base + i] : undefined;
      if (inp) out.push([f, inp]);
    }
    out.sort((a, b) => a[0] - b[0]);
    return out;
  }

  /** Resets input ring and seeds `[snapshotFrame .. snapshotFrame + delayFrames - 1]` baseline while preserving seals. */
  resetResyncBaseline(snapshotFrame: number, delayFrames: number): void {
    const base = snapshotFrame + delayFrames - 1;
    const saved: Array<readonly [number, number, N64Input]> = [];
    for (const slot of this.activeList)
      if ((this.sealFrames[slot] ?? -1) > base + 1)
        for (const [f, inp] of this.exportPreSealTail(slot, base + 1)) saved.push([slot, f, inp]);
    this.ringFrames.fill(-1);
    this.ringInputs.fill(undefined);
    for (const slot of this.activeList) {
      const seal = this.sealFrames[slot] ?? -1;
      const clamped = seal >= 0 ? Math.min(base, seal - 1) : base;
      this.highestContiguous[slot] = clamped;
      this.peerAckFrame[slot] = clamped;
    }
    for (const [slot, f, inp] of saved) this.recordInput(slot, f, inp);
    this.recomputeConfirmed();
  }
}
