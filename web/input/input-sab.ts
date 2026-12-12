import { clampAxis, type N64Input } from '../../shared/protocol/wire-codec.ts';

/**
 * D12 Local Input SharedArrayBuffer:
 * Atomic seqlock + latched button-press bitmask (`heldMask | latchedPressMask`)
 * cleared via `Atomics.exchange` on forward consume and cleared on `blur` / attempt change.
 *
 * Int32 layout (8 words = 32 bytes):
 *   0: seqlock (even = stable, odd = writer active)
 *   1: heldButtons (uint16 bitmask)
 *   2: latchedPressMask (uint16 bitmask, OR-accumulated until consumed via Atomics.exchange)
 *   3: lx (-128..127)
 *   4: ly (-128..127)
 *   5: cx (-128..127)
 *   6: cy (-128..127)
 *   7: attemptEpoch (bumped on attempt change / blur to discard stale latches)
 */
const WORD_SEQLOCK = 0;
const WORD_HELD_BUTTONS = 1;
const WORD_LATCHED_MASK = 2;
const WORD_LX = 3;
const WORD_LY = 4;
const WORD_CX = 5;
const WORD_CY = 6;
const WORD_EPOCH = 7;

export const INPUT_SAB_BYTES = 8 * Int32Array.BYTES_PER_ELEMENT;

export function createInputSab(): SharedArrayBuffer {
  return new SharedArrayBuffer(INPUT_SAB_BYTES);
}

export class InputSabWriter {
  private readonly view: Int32Array;

  constructor(sab: SharedArrayBuffer) {
    if (sab.byteLength < INPUT_SAB_BYTES) {
      throw new RangeError(`Input SAB too small (${sab.byteLength} < ${INPUT_SAB_BYTES})`);
    }
    this.view = new Int32Array(sab, 0, 8);
  }

  /** Publish current held buttons and analog sticks; any newly pressed button is atomically latched. */
  publish(input: N64Input): void {
    const prevHeld = Atomics.load(this.view, WORD_HELD_BUTTONS) & 0xffff;
    const nextHeld = input.buttons & 0xffff;
    const newlyPressed = nextHeld & ~prevHeld;

    const seq = Atomics.load(this.view, WORD_SEQLOCK);
    Atomics.store(this.view, WORD_SEQLOCK, seq + 1); // odd: write in progress
    Atomics.store(this.view, WORD_HELD_BUTTONS, nextHeld);
    Atomics.store(this.view, WORD_LX, clampAxis(input.lx));
    Atomics.store(this.view, WORD_LY, clampAxis(input.ly));
    Atomics.store(this.view, WORD_CX, clampAxis(input.cx));
    Atomics.store(this.view, WORD_CY, clampAxis(input.cy));
    Atomics.store(this.view, WORD_SEQLOCK, seq + 2); // even: write complete

    if (newlyPressed !== 0) {
      Atomics.or(this.view, WORD_LATCHED_MASK, newlyPressed);
    }
  }

  /** Clear held & latched state immediately on window blur or attempt change (D12). */
  clearOnBlurOrAttemptChange(): void {
    const seq = Atomics.load(this.view, WORD_SEQLOCK);
    Atomics.store(this.view, WORD_SEQLOCK, seq + 1);
    Atomics.store(this.view, WORD_HELD_BUTTONS, 0);
    Atomics.store(this.view, WORD_LX, 0);
    Atomics.store(this.view, WORD_LY, 0);
    Atomics.store(this.view, WORD_CX, 0);
    Atomics.store(this.view, WORD_CY, 0);
    Atomics.store(this.view, WORD_SEQLOCK, seq + 2);
    Atomics.exchange(this.view, WORD_LATCHED_MASK, 0);
    Atomics.add(this.view, WORD_EPOCH, 1);
  }
}

export class InputSabReader {
  private readonly view: Int32Array;
  private lastStable: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  private lastEpoch = 0;

  constructor(sab: SharedArrayBuffer) {
    if (sab.byteLength < INPUT_SAB_BYTES) {
      throw new RangeError(`Input SAB too small (${sab.byteLength} < ${INPUT_SAB_BYTES})`);
    }
    this.view = new Int32Array(sab, 0, 8);
    this.lastEpoch = Atomics.load(this.view, WORD_EPOCH);
  }

  /**
   * Lock-free seqlock consume for one forward frame:
   * returns `heldMask | latchedPressMask` and atomically clears `latchedPressMask` via `Atomics.exchange`
   * ONLY after observing a consistent even seqlock + unchanged attempt epoch.
   */
  consumeForward(): N64Input {
    let held = 0;
    let lx = 0;
    let ly = 0;
    let cx = 0;
    let cy = 0;
    let epoch = this.lastEpoch;
    let stable = false;

    for (let spins = 0; spins < 1024; spins += 1) {
      const epoch1 = Atomics.load(this.view, WORD_EPOCH);
      const seq1 = Atomics.load(this.view, WORD_SEQLOCK);
      if ((seq1 & 1) !== 0) continue;
      held = Atomics.load(this.view, WORD_HELD_BUTTONS) & 0xffff;
      lx = Atomics.load(this.view, WORD_LX);
      ly = Atomics.load(this.view, WORD_LY);
      cx = Atomics.load(this.view, WORD_CX);
      cy = Atomics.load(this.view, WORD_CY);
      const seq2 = Atomics.load(this.view, WORD_SEQLOCK);
      const epoch2 = Atomics.load(this.view, WORD_EPOCH);
      if (seq1 === seq2 && epoch1 === epoch2) {
        epoch = epoch1;
        stable = true;
        break;
      }
    }

    if (!stable) {
      const currEpoch = Atomics.load(this.view, WORD_EPOCH);
      if (currEpoch !== this.lastEpoch) {
        this.lastEpoch = currEpoch;
        this.lastStable = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
      }
      return this.lastStable;
    }

    if (epoch !== this.lastEpoch) {
      this.lastEpoch = epoch;
      this.lastStable = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
    }

    const latched = Atomics.exchange(this.view, WORD_LATCHED_MASK, 0) & 0xffff;
    const epochAfter = Atomics.load(this.view, WORD_EPOCH);
    if (epochAfter !== epoch) {
      // Blur or attempt change happened concurrently: discard pre-transition held/latched input.
      this.lastEpoch = epochAfter;
      this.lastStable = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
      return this.lastStable;
    }

    this.lastStable = { buttons: held, lx, ly, cx, cy };
    return {
      buttons: (held | latched) & 0xffff,
      lx,
      ly,
      cx,
      cy,
    };
  }

  /**
   * Non-destructive lock-free seqlock snapshot for diagnostics / freeze monitoring:
   * reads `held | latched` without clearing `latchedPressMask` so worker `consumeForward()` never misses taps.
   */
  readLatest(): N64Input {
    for (let spins = 0; spins < 1024; spins += 1) {
      const epoch1 = Atomics.load(this.view, WORD_EPOCH);
      const seq1 = Atomics.load(this.view, WORD_SEQLOCK);
      if ((seq1 & 1) !== 0) continue;
      const held = Atomics.load(this.view, WORD_HELD_BUTTONS) & 0xffff;
      const latched = Atomics.load(this.view, WORD_LATCHED_MASK) & 0xffff;
      const lx = Atomics.load(this.view, WORD_LX);
      const ly = Atomics.load(this.view, WORD_LY);
      const cx = Atomics.load(this.view, WORD_CX);
      const cy = Atomics.load(this.view, WORD_CY);
      const seq2 = Atomics.load(this.view, WORD_SEQLOCK);
      const epoch2 = Atomics.load(this.view, WORD_EPOCH);
      if (seq1 === seq2 && epoch1 === epoch2) {
        return { buttons: (held | latched) & 0xffff, lx, ly, cx, cy };
      }
    }
    return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  }
}
