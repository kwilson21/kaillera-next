import assert from 'node:assert/strict';
import test from 'node:test';
import { SabAudioRing, createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createAudioDrain, type AudioCoreView } from '../../web/workers/core-audio-drain.ts';

/** Byte pointer of the PCM buffer inside the fake heap (non-zero: the drain must apply `ptr >> 1`). */
const PCM_PTR_BYTES = 4096;
const PCM_BASE_IDX = PCM_PTR_BYTES / 2;
const GARBAGE = 0x7fff;
const HEAP_INT16S = 1 << 16;

interface FakeCore extends AudioCoreView {
  setFrames(n: number, rate?: number): void;
  swapHeap(heap: Int16Array): void;
  readonly clearCalls: () => number;
  readonly frames: () => number;
}

/** Fake Emscripten module: PCM lives at PCM_PTR_BYTES in HEAP16 and `clear` zeroes the frame count like the C hook. */
function makeFakeCore(fill: (heap: Int16Array) => void, rate = 44100): FakeCore {
  let heap: Int16Array = new Int16Array(HEAP_INT16S).fill(GARBAGE);
  fill(heap);
  let frames = 0;
  let srcRate = rate;
  let clears = 0;
  return {
    get HEAP16() {
      return heap;
    },
    _kn_host_audio_get_ptr: () => PCM_PTR_BYTES,
    _kn_host_audio_get_frames: () => frames,
    _kn_host_audio_get_rate: () => srcRate,
    _kn_host_audio_clear: () => {
      clears += 1;
      frames = 0;
    },
    setFrames(n: number, r?: number) {
      frames = n;
      if (r !== undefined) srcRate = r;
    },
    swapHeap(next: Int16Array) {
      heap = next;
    },
    clearCalls: () => clears,
    frames: () => frames,
  };
}

interface Write {
  readonly samples: Float32Array;
  readonly bufferBytes: number;
  readonly inReplay: boolean;
}

interface FakeRing {
  readonly writes: Write[];
  readonly ring: { writeInterleaved(s: Float32Array, inReplay: boolean): number };
}

/** Fake ring: copies each write (the drain hands out a view of a reused scratch buffer) and records its backing size. */
function makeFakeRing(): FakeRing {
  const writes: Write[] = [];
  return {
    writes,
    ring: {
      writeInterleaved(samples: Float32Array, inReplay: boolean): number {
        writes.push({ samples: Float32Array.from(samples), bufferBytes: samples.buffer.byteLength, inReplay });
        return Math.floor(samples.length / 2);
      },
    },
  };
}

/** L[i] = i * step, R[i] = -(i * step): a known ramp, so any mis-indexing or mixed-up channel is visible. */
function rampFill(step: number): (heap: Int16Array) => void {
  return (heap) => {
    for (let i = 0; i < 20_000; i += 1) {
      heap[PCM_BASE_IDX + i * 2] = i * step;
      heap[PCM_BASE_IDX + i * 2 + 1] = -(i * step);
    }
  };
}

test('1:1 copy at equal rates yields the exact int16 / 32768 floats, in order, L/R not swapped', () => {
  const core = makeFakeCore(rampFill(37), 48000);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(800);
  drain();

  assert.equal(writes.length, 1);
  const write = writes[0]!;
  assert.equal(write.inReplay, false, 'forward-step audio must never be flagged as replay');
  assert.equal(write.samples.length, 800 * 2);
  for (let i = 0; i < 800; i += 1) {
    assert.equal(write.samples[i * 2], (i * 37) / 32768, `L[${i}]`);
    assert.equal(write.samples[i * 2 + 1], (0 - i * 37) / 32768, `R[${i}]`);
  }
  assert.notEqual(write.samples[2], 0, 'PCM must not be silent');
});

test('rate within 0.05% of the target is treated as 1:1 (no resample)', () => {
  const core = makeFakeCore(rampFill(10), 48010);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);
  core.setFrames(100);
  drain();
  assert.equal(writes[0]!.samples.length, 200);
  assert.equal(writes[0]!.samples[2 * 50], (50 * 10) / 32768);
});

test('linear resampling 44100 -> 48000: frame count and interpolated values (hand-computed)', () => {
  // L = [0, .25, .5, .75], R = -L. ratio = 44100/48000 = 0.91875 -> dst = round(4 / 0.91875) = 4.
  const core = makeFakeCore((heap) => {
    for (let i = 0; i < 4; i += 1) {
      heap[PCM_BASE_IDX + i * 2] = i * 8192;
      heap[PCM_BASE_IDX + i * 2 + 1] = -i * 8192;
    }
  }, 44100);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(4);
  drain();

  const out = writes[0]!.samples;
  assert.equal(out.length, 4 * 2);
  const expectedL = [0, 0.25 * 0.91875, 0.25 + 0.25 * 0.8375, 0.5 + 0.25 * 0.75625];
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs((out[i * 2] ?? NaN) - (expectedL[i] ?? NaN)) < 1e-6, `L[${i}] ${out[i * 2]} vs ${expectedL[i]}`);
    assert.ok(Math.abs((out[i * 2 + 1] ?? NaN) + (expectedL[i] ?? NaN)) < 1e-6, `R[${i}] ${out[i * 2 + 1]}`);
  }
  assert.ok((out[2] ?? 0) > 0 && (out[2] ?? 0) < 0.25, 'sample 1 must lie strictly between source samples 0 and 1');
});

test('resampling a one-frame (735 sample) ramp at 44100 -> 48000 yields 800 frames that follow the ramp', () => {
  const step = 40;
  const core = makeFakeCore(rampFill(step), 44100);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(735);
  drain();

  const out = writes[0]!.samples;
  assert.equal(out.length, 800 * 2, '735 frames @44100 -> 800 frames @48000');
  const ratio = 44100 / 48000;
  for (let i = 0; i < 800; i += 1) {
    // Linear interpolation reproduces a linear ramp exactly; past the last source sample it holds the last value.
    const pos = Math.min(i * ratio, 734);
    assert.ok(Math.abs((out[i * 2] ?? NaN) - (pos * step) / 32768) < 1e-6, `L[${i}]`);
    assert.ok(Math.abs((out[i * 2 + 1] ?? NaN) + (pos * step) / 32768) < 1e-6, `R[${i}]`);
  }
  // Monotonic ramp in -> monotonic (non-decreasing) left channel out.
  for (let i = 1; i < 800; i += 1) assert.ok((out[i * 2] ?? 0) >= (out[(i - 1) * 2] ?? 0));
});

test('downsampling 48000 -> 44100 produces the matching frame count', () => {
  const core = makeFakeCore(rampFill(5), 48000);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 44100);
  core.setFrames(800);
  drain();
  assert.equal(writes[0]!.samples.length, 735 * 2);
});

test('clear is called once per non-empty drain and resets the core frame counter', () => {
  const core = makeFakeCore(rampFill(1), 48000);
  const { ring } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);
  core.setFrames(64);
  drain();
  assert.equal(core.clearCalls(), 1);
  assert.equal(core.frames(), 0);
  drain(); // frames == 0 now
  assert.equal(core.clearCalls(), 1, 'a second drain with no new frames must not clear again');
});

test('nothing is written (and nothing cleared) when the core produced 0 frames', () => {
  const core = makeFakeCore(rampFill(1), 48000);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);
  core.setFrames(0);
  drain();
  core.setFrames(-3);
  drain();
  assert.equal(writes.length, 0);
  assert.equal(core.clearCalls(), 0);
});

test('a core without the audio exports is a silent no-op', () => {
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain({ HEAP16: new Int16Array(16) }, ring, 48000);
  drain();
  assert.equal(writes.length, 0);
});

test('scratch grows only when a drain needs more than 2048 stereo frames, never leaks stale samples, never shrinks', () => {
  const core = makeFakeCore(rampFill(3), 48000);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(100);
  drain();
  core.setFrames(2048); // exactly the initial scratch capacity (4096 floats): no growth
  drain();
  const initialBytes = writes[0]!.bufferBytes;
  assert.equal(initialBytes, 4096 * Float32Array.BYTES_PER_ELEMENT);
  assert.equal(writes[1]!.bufferBytes, initialBytes);

  core.setFrames(5000); // needs 10000 floats: must grow
  drain();
  const grown = writes[2]!;
  assert.ok(grown.bufferBytes >= 10_000 * Float32Array.BYTES_PER_ELEMENT, `grew to ${grown.bufferBytes} bytes`);
  assert.equal(grown.samples.length, 10_000);
  for (let i = 0; i < 5000; i += 1) {
    assert.equal(grown.samples[i * 2], (i * 3) / 32768, `grown L[${i}]`);
    assert.equal(grown.samples[i * 2 + 1], (0 - i * 3) / 32768, `grown R[${i}]`);
  }

  core.setFrames(10); // a short drain after growth writes exactly 10 frames of fresh data, same big buffer
  drain();
  const small = writes[3]!;
  assert.equal(small.samples.length, 20);
  assert.equal(small.bufferBytes, grown.bufferBytes);
  assert.equal(small.samples[18], (9 * 3) / 32768);
  assert.equal(small.samples[19], (0 - 9 * 3) / 32768);
});

test('HEAP16 is re-read on every drain (the view is replaced when WASM memory grows)', () => {
  const core = makeFakeCore(rampFill(2), 48000);
  const { ring, writes } = makeFakeRing();
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(4);
  drain();
  const regrown = new Int16Array(HEAP_INT16S * 2).fill(GARBAGE);
  for (let i = 0; i < 4; i += 1) {
    regrown[PCM_BASE_IDX + i * 2] = 1000 + i;
    regrown[PCM_BASE_IDX + i * 2 + 1] = -(1000 + i);
  }
  core.swapHeap(regrown);
  core.setFrames(4);
  drain();

  assert.equal(writes[0]!.samples[2], 2 / 32768);
  assert.equal(writes[1]!.samples[2], 1001 / 32768);
  assert.equal(writes[1]!.samples[3], -1001 / 32768);
});

test('end to end through the real SabAudioRing: known ramp in, exact floats out, 0 underruns/overruns', () => {
  const core = makeFakeCore(rampFill(50), 48000);
  const ring = new SabAudioRing(createAudioRingSab(1024));
  const drain = createAudioDrain(core, ring, 48000);

  core.setFrames(200);
  drain();

  assert.equal(ring.getStats().bufferedFrames, 200);
  const left = new Float32Array(200);
  const right = new Float32Array(200);
  assert.equal(ring.readPlanar(left, right), 200);
  let peak = 0;
  for (let i = 0; i < 200; i += 1) {
    assert.equal(left[i], (i * 50) / 32768, `ring L[${i}]`);
    assert.equal(right[i], (0 - i * 50) / 32768, `ring R[${i}]`);
    peak = Math.max(peak, Math.abs(left[i] ?? 0));
  }
  assert.ok(peak > 0.25, `ramp must be audible, peak=${peak}`);
  const stats = ring.getStats();
  assert.equal(stats.underruns, 0);
  assert.equal(stats.overruns, 0);
});
