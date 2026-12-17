import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { INPUT_SAB_BYTES, InputSabReader, InputSabWriter, createInputSab } from '../../web/input/input-sab.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const INPUT_SAB_PATH = resolve(ROOT, 'web/input/input-sab.ts');

const WORD_SEQLOCK = 0;
const WORD_HELD_BUTTONS = 1;
const WORD_LATCHED_MASK = 2;
const WORD_LX = 3;
const WORD_LY = 4;
const WORD_CX = 5;
const WORD_CY = 6;
const WORD_EPOCH = 7;
const WORD_LATCHED_C = 8;

const LATCH_HAS_CX = 0x10000;
const LATCH_HAS_CY = 0x20000;

interface InputSabModule {
  readonly INPUT_SAB_BYTES: number;
  createInputSab(): SharedArrayBuffer;
  InputSabWriter: typeof InputSabWriter;
  InputSabReader: typeof InputSabReader;
}

function verifyInputSabContract(mod: InputSabModule): void {
  assert.equal(mod.INPUT_SAB_BYTES, 36);
  const sab = mod.createInputSab();
  assert.equal(sab.byteLength, 36);
  const view = new Int32Array(sab, 0, 9);
  const writer = new mod.InputSabWriter(sab);
  const reader = new mod.InputSabReader(sab);

  // Brief tap OR-latches with held buttons until forward consume
  writer.publish({ buttons: 0x0010, lx: 40, ly: -20, cx: 0, cy: 0 });
  writer.publish({ buttons: 0x8010, lx: 40, ly: -20, cx: 0, cy: 0 });
  writer.publish({ buttons: 0x4010, lx: 40, ly: -20, cx: 0, cy: 0 });
  writer.publish({ buttons: 0x0010, lx: 40, ly: -20, cx: 0, cy: 0 });

  assert.equal(reader.readLatest().buttons, 0xc010);
  const consumed = reader.consumeForward();
  assert.equal(consumed.buttons, 0xc010);
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0);
  assert.equal(reader.consumeForward().buttons, 0x0010);

  // Sub-frame C-stick tap cleared on first consumeForward()
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: -83, cy: 95 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.notEqual(Atomics.load(view, WORD_LATCHED_C) & (LATCH_HAS_CX | LATCH_HAS_CY), 0);
  const c1 = reader.consumeForward();
  assert.equal(c1.cx, -83);
  assert.equal(c1.cy, 95);
  assert.equal(Atomics.load(view, WORD_LATCHED_C), 0);
  const c2 = reader.consumeForward();
  assert.equal(c2.cx, 0);
  assert.equal(c2.cy, 0);
}

test('C-INPUT-LATCH-SEQLOCK: SAB size, RangeError bounds, and null-SAB safety', () => {
  assert.equal(INPUT_SAB_BYTES, 36);
  const sab = createInputSab();
  assert.equal(sab.byteLength, 36);

  for (const smallLen of [0, 8, 32, 35]) {
    const small = new SharedArrayBuffer(smallLen);
    assert.throws(() => new InputSabWriter(small), RangeError);
    assert.throws(() => new InputSabReader(small), RangeError);
  }

  const nullWriter = new InputSabWriter(null);
  const nullReader = new InputSabReader(null);
  nullWriter.publish({ buttons: 0x8000, lx: 50, ly: -50, cx: 40, cy: -40 });
  nullWriter.clearOnBlurOrAttemptChange();
  assert.deepEqual(nullReader.readLatest(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(nullReader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
});

test('C-INPUT-LATCH-SEQLOCK: OR-latching, readLatest non-destructive vs Atomics.exchange consumeForward', () => {
  const sab = createInputSab();
  const view = new Int32Array(sab, 0, 9);
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);

  verifyInputSabContract({ INPUT_SAB_BYTES, createInputSab, InputSabWriter, InputSabReader });

  // Multiple readLatest() calls must never clear latches before consumeForward()
  writer.publish({ buttons: 0x8000, lx: 12, ly: -34, cx: 70, cy: 0 });
  writer.publish({ buttons: 0x0000, lx: 12, ly: -34, cx: 0, cy: -70 });
  writer.publish({ buttons: 0x0000, lx: 12, ly: -34, cx: 0, cy: 0 });

  assert.deepEqual(reader.readLatest(), { buttons: 0x8000, lx: 12, ly: -34, cx: 70, cy: -70 });
  assert.deepEqual(reader.readLatest(), { buttons: 0x8000, lx: 12, ly: -34, cx: 70, cy: -70 });
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0x8000);
  assert.equal(Atomics.load(view, WORD_LATCHED_C) & (LATCH_HAS_CX | LATCH_HAS_CY), LATCH_HAS_CX | LATCH_HAS_CY);

  // consumeForward() atomically clears both WORD_LATCHED_MASK and WORD_LATCHED_C
  assert.deepEqual(reader.consumeForward(), { buttons: 0x8000, lx: 12, ly: -34, cx: 70, cy: -70 });
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0);
  assert.equal(Atomics.load(view, WORD_LATCHED_C), 0);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 12, ly: -34, cx: 0, cy: 0 });

  // Held button across frames does NOT re-latch; releasing yields 0
  writer.publish({ buttons: 0x2000, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.equal(reader.consumeForward().buttons, 0x2000);
  writer.publish({ buttons: 0x2000, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0);
  writer.publish({ buttons: 0x0000, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.equal(reader.consumeForward().buttons, 0);

  // Held C-button republished across frames does NOT re-latch; releasing yields 0 immediately (no 1-frame release lag)
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 83, cy: -83 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 83, cy: -83 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 83, cy: -83 });
  assert.equal(Atomics.load(view, WORD_LATCHED_C), 0);
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
});

test('C-INPUT-LATCH-SEQLOCK: sub-frame C-stick LATCH_HAS_CX / LATCH_HAS_CY flags and held precedence', () => {
  const sab = createInputSab();
  const view = new Int32Array(sab, 0, 9);
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);

  // Only cx deflected -> only LATCH_HAS_CX bit set
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: -128, cy: 0 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  const latchedCxOnly = Atomics.load(view, WORD_LATCHED_C);
  assert.equal(latchedCxOnly & LATCH_HAS_CX, LATCH_HAS_CX);
  assert.equal(latchedCxOnly & LATCH_HAS_CY, 0);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -128, cy: 0 });

  // Only cy deflected -> only LATCH_HAS_CY bit set
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 127 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  const latchedCyOnly = Atomics.load(view, WORD_LATCHED_C);
  assert.equal(latchedCyOnly & LATCH_HAS_CX, 0);
  assert.equal(latchedCyOnly & LATCH_HAS_CY, LATCH_HAS_CY);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 127 });

  // Earlier cx tap + currently held cx -> live held cx takes precedence while latched cy still surfaces
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 55, cy: -90 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: -40, cy: 0 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -40, cy: -90 });
});

test('C-INPUT-LATCH-SEQLOCK: seqlock odd-contention fallback, concurrent worker stability, and epoch reset', async () => {
  const sab = createInputSab();
  const view = new Int32Array(sab, 0, 9);
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);

  // Seed lastStable
  writer.publish({ buttons: 0x0001, lx: 15, ly: -15, cx: 0, cy: 0 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0x0001, lx: 15, ly: -15, cx: 0, cy: 0 });

  // Publish new latched input, then force seqlock odd (simulating active writer contention)
  writer.publish({ buttons: 0x8001, lx: 99, ly: -99, cx: 64, cy: 0 });
  writer.publish({ buttons: 0x0001, lx: 99, ly: -99, cx: 0, cy: 0 });
  const seq = Atomics.load(view, WORD_SEQLOCK);
  Atomics.store(view, WORD_SEQLOCK, seq + 1); // odd

  assert.deepEqual(reader.readLatest(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  // Must return lastStable AND must NOT consume latches while seqlock is odd
  assert.deepEqual(reader.consumeForward(), { buttons: 0x0001, lx: 15, ly: -15, cx: 0, cy: 0 });
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0x8000);
  assert.notEqual(Atomics.load(view, WORD_LATCHED_C) & LATCH_HAS_CX, 0);

  // Complete seqlock write -> next consumeForward observes updated axes + preserved latches
  Atomics.store(view, WORD_SEQLOCK, seq + 2);
  assert.deepEqual(reader.consumeForward(), { buttons: 0x8001, lx: 99, ly: -99, cx: 64, cy: 0 });

  // clearOnBlurOrAttemptChange bumps epoch, clears held/axes/latches, and resets reader lastStable
  const epochBefore = Atomics.load(view, WORD_EPOCH);
  writer.publish({ buttons: 0x4000, lx: 77, ly: 88, cx: -60, cy: 60 });
  writer.clearOnBlurOrAttemptChange();
  assert.equal(Atomics.load(view, WORD_EPOCH), epochBefore + 1);
  assert.equal(Atomics.load(view, WORD_HELD_BUTTONS), 0);
  assert.equal(Atomics.load(view, WORD_LX), 0);
  assert.equal(Atomics.load(view, WORD_LY), 0);
  assert.equal(Atomics.load(view, WORD_CX), 0);
  assert.equal(Atomics.load(view, WORD_CY), 0);
  assert.equal(Atomics.load(view, WORD_LATCHED_MASK), 0);
  assert.equal(Atomics.load(view, WORD_LATCHED_C), 0);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

  // Concurrent Worker thread writing coherent tuples under seqlock: reader must never observe torn axes
  const workerSab = createInputSab();
  const workerReader = new InputSabReader(workerSab);
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads');
    const v = new Int32Array(workerData, 0, 9);
    for (let i = 1; i <= 4000; i += 1) {
      const val = (i % 120) + 1;
      const seq = Atomics.load(v, 0);
      Atomics.store(v, 0, seq + 1);
      Atomics.store(v, 1, val);
      Atomics.store(v, 3, val);
      Atomics.store(v, 4, -val);
      Atomics.store(v, 5, val);
      Atomics.store(v, 6, -val);
      Atomics.store(v, 0, seq + 2);
    }
    parentPort.postMessage('done');
  `;
  const worker = new Worker(workerScript, { eval: true, workerData: workerSab });
  let done = false;
  worker.on('message', () => {
    done = true;
  });
  while (!done) {
    const snap = workerReader.readLatest();
    if (snap.lx !== 0) {
      assert.equal(snap.ly, -snap.lx);
      assert.equal(snap.cx, snap.lx);
      assert.equal(snap.cy, -snap.lx);
      assert.equal(snap.buttons, snap.lx);
    }
    const fwd = workerReader.consumeForward();
    if (fwd.lx !== 0) {
      assert.equal(fwd.ly, -fwd.lx);
      assert.equal(fwd.cx, fwd.lx);
      assert.equal(fwd.cy, -fwd.lx);
      assert.equal(fwd.buttons, fwd.lx);
    }
    await new Promise<void>((resolveTimer) => globalThis.setTimeout(resolveTimer, 1));
  }
  await worker.terminate();
});

test('C-INPUT-LATCH-SEQLOCK: axis clamping [-128, 127] and uint16 button masking', () => {
  const sab = createInputSab();
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);

  writer.publish({ buttons: 0x1_ffff, lx: 255, ly: -255, cx: 128, cy: -129 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0xffff, lx: 127, ly: -128, cx: 127, cy: -128 });

  // Sub-frame clamped negative extreme (-128) survives C-stick latch sign extension
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: -999, cy: 999 });
  writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -128, cy: 127 });

  // NaN stores 0 in Int32Array; +Infinity clamps to 127; fractional axes truncate toward 0
  writer.publish({ buttons: 0, lx: Number.NaN, ly: Number.POSITIVE_INFINITY, cx: 12.7, cy: -12.7 });
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 127, cx: 12, cy: -12 });
});

test('K4 negative control: broken button or C-stick latch mutants fail RED', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kn-input-sab-mut-'));
  const orig = readFileSync(INPUT_SAB_PATH, 'utf8');
  try {
    const mutants: ReadonlyArray<readonly [string, string, string]> = [
      ['drop-button-latch', 'Atomics.or(this.view, WORD_LATCHED_MASK, newlyPressed);', '/* K4 mutant: no latch */'],
      [
        'skip-cstick-exchange-clear',
        'const latchedC = Atomics.exchange(this.view, WORD_LATCHED_C, 0);',
        'const latchedC = Atomics.load(this.view, WORD_LATCHED_C);',
      ],
    ];
    for (let i = 0; i < mutants.length; i += 1) {
      const [label, target, replacement] = mutants[i]!;
      assert.ok(orig.includes(target), `mutant target missing: ${label}`);
      const mutated = orig.replace(target, replacement);
      const outfile = join(tmpDir, `mutant-${i}.mjs`);
      await build({
        bundle: true,
        format: 'esm',
        platform: 'node',
        logLevel: 'silent',
        stdin: { contents: mutated, resolveDir: dirname(INPUT_SAB_PATH), loader: 'ts' },
        outfile,
      });
      // SAFETY: esbuild bundled our own in-memory mutated input-sab module into an isolated temp file.
      const loaded = (await import(pathToFileURL(outfile).href)) as InputSabModule;
      assert.throws(() => verifyInputSabContract(loaded), `K4 mutant ${label} unexpectedly passed`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
