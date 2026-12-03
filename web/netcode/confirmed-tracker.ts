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
  private readonly ringFrames: Int32Array[];
  private readonly ringInputs: Array<Array<N64Input | undefined>>;
  private readonly highestContiguous = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly peerAckFrame = new Int32Array(MAX_PLAYERS).fill(-1);
  private readonly sealFrames = new Int32Array(MAX_PLAYERS).fill(-1);

  constructor(attemptId: number, localSlot: number, activeSlots: readonly number[], seedFrame = -1) {
    this.attemptId = attemptId;
    this.localSlot = localSlot;
    this.ringFrames = Array.from({ length: MAX_PLAYERS }, () => new Int32Array(INPUT_RING_CAP).fill(-1));
    this.ringInputs = Array.from({ length: MAX_PLAYERS }, () => Array.from({ length: INPUT_RING_CAP }));
    for (const slot of activeSlots) {
      this.activeMask[slot] = 1;
      this.activeList.push(slot);
      this.highestContiguous[slot] = seedFrame;
      this.peerAckFrame[slot] = seedFrame;
    }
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
  }

  /** Record a real authored input for `(slot, frame)`. Returns true if newly stored. */
  recordInput(slot: number, frame: number, input: N64Input): boolean {
    if (frame < 0 || slot < 0 || slot >= MAX_PLAYERS) return false;
    const seal = this.sealFrames[slot] ?? -1;
    if (seal >= 0 && frame >= seal) return false;

    const tags = this.ringFrames[slot]!;
    const vals = this.ringInputs[slot]!;
    const idx = frame & INPUT_RING_MASK;
    if (tags[idx] === frame) return false;

    tags[idx] = frame;
    vals[idx] = input;

    let contig = this.highestContiguous[slot] ?? -1;
    while (tags[(contig + 1) & INPUT_RING_MASK] === contig + 1) {
      contig += 1;
    }
    this.highestContiguous[slot] = contig;
    return true;
  }

  /** Record explicit peer ack reported in an input packet (D7). */
  recordPeerAck(fromSlot: number, ackFrame: number): void {
    const prev = this.peerAckFrame[fromSlot] ?? -1;
    if (ackFrame > prev) {
      this.peerAckFrame[fromSlot] = ackFrame;
    }
  }

  /** Apply RoomDO-authoritative sealFrame for a departed slot (frames >= sealFrame become neutral). */
  applySealFrame(departedSlot: number, sealFrame: number): void {
    this.sealFrames[departedSlot] = sealFrame;
    const tags = this.ringFrames[departedSlot]!;
    const vals = this.ringInputs[departedSlot]!;
    for (let i = 0; i < INPUT_RING_CAP; i += 1) {
      if ((tags[i] ?? -1) >= sealFrame) {
        tags[i] = -1;
        vals[i] = undefined;
      }
    }
    if ((this.highestContiguous[departedSlot] ?? -1) >= sealFrame) {
      this.highestContiguous[departedSlot] = sealFrame - 1;
    }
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
    const idx = frame & INPUT_RING_MASK;
    if (this.ringFrames[slot]?.[idx] !== frame) return null;
    return this.ringInputs[slot]?.[idx] ?? null;
  }

  hasRealOrSealedInput(slot: number, frame: number): boolean {
    const seal = this.sealFrames[slot] ?? -1;
    if (seal >= 0 && frame >= seal) return true;
    return this.ringFrames[slot]?.[frame & INPUT_RING_MASK] === frame;
  }

  getLocalConfirmedFrame(): number {
    let minFrame = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < this.activeList.length; i += 1) {
      const slot = this.activeList[i]!;
      const seal = this.sealFrames[slot] ?? -1;
      const contig = this.highestContiguous[slot] ?? -1;
      const effective = seal >= 0 && contig >= seal - 1 ? Number.MAX_SAFE_INTEGER : contig;
      if (effective < minFrame) minFrame = effective;
    }
    return minFrame === Number.MAX_SAFE_INTEGER ? (this.highestContiguous[this.localSlot] ?? -1) : minFrame;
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
    const seal = this.sealFrames[departedSlot] ?? -1;
    if (seal < 0) return [];
    const out: Array<readonly [number, N64Input]> = [];
    for (let f = Math.max(0, fromFrame); f < seal; f += 1) {
      const inp = this.getInput(departedSlot, f);
      if (inp) out.push([f, inp]);
    }
    return out;
  }
}
