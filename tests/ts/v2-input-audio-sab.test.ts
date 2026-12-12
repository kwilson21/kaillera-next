import assert from 'node:assert/strict';
import test from 'node:test';
import { SabAudioRing, createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { INPUT_SAB_BYTES, InputSabReader, InputSabWriter, createInputSab } from '../../web/input/input-sab.ts';

test('D12 Input SAB latches brief button taps until forward consume and clears on blur/attempt change', () => {
  assert.equal(INPUT_SAB_BYTES, 36);
  const sab = createInputSab();
  assert.equal(sab.byteLength, 36);
  const writer = new InputSabWriter(sab);
  const reader = new InputSabReader(sab);

  // Brief tap of A (0x8000) pressed and released BEFORE worker consumes frame
  writer.publish({ buttons: 0x8000, lx: 60, ly: -40, cx: 0, cy: 0 });
  writer.publish({ buttons: 0x0000, lx: 60, ly: -40, cx: 0, cy: 0 });

  // First forward consume must STILL observe latched A press (after non-destructive readLatest)
  assert.deepEqual(reader.readLatest(), { buttons: 0x8000, lx: 60, ly: -40, cx: 0, cy: 0 });
  const f1 = reader.consumeForward();
  assert.equal(f1.buttons, 0x8000);
  assert.equal(f1.lx, 60);
  assert.equal(f1.ly, -40);

  // Next forward consume has latch cleared by Atomics.exchange
  const f2 = reader.consumeForward();
  assert.equal(f2.buttons, 0x0000);

  // Blur / attempt change wipes both held and latched masks immediately
  writer.publish({ buttons: 0x4000, lx: 127, ly: -128, cx: 0, cy: 0 });
  writer.clearOnBlurOrAttemptChange();
  const f3 = reader.consumeForward();
  assert.deepEqual(f3, { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
});

test('D12 Input SAB latches sub-frame cx/cy C-stick taps until forward consume and clears WORD_LATCHED_C on blur', () => {
  const sab = createInputSab();
  const sabView = new Int32Array(sab, 0, 9);
  const [writer, reader] = [new InputSabWriter(sab), new InputSabReader(sab)];
  const pub = (cx: number, cy: number): void => writer.publish({ buttons: 0, lx: 0, ly: 0, cx, cy });
  pub(80, 0);
  pub(0, 0);
  assert.equal(reader.readLatest().cx, 80);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 80, cy: 0 });
  assert.equal(reader.consumeForward().cx, 0);
  pub(-83, 0);
  pub(0, -83);
  pub(0, 0);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -83, cy: -83 });
  pub(80, 83);
  pub(-83, 0);
  assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -83, cy: 83 });
  const epochBefore = Atomics.load(sabView, 7);
  pub(80, -80);
  pub(0, 0);
  assert.notEqual(Atomics.load(sabView, 8), 0);
  writer.clearOnBlurOrAttemptChange();
  assert.equal(Atomics.load(sabView, 8), 0);
  assert.equal(Atomics.load(sabView, 7), epochBefore + 1);
  assert.equal(reader.consumeForward().cx, 0);
});

test('D12 SAB Audio Ring suppresses writes during replay, flushes cleanly, and hits 0 underruns/overruns', () => {
  const sab = createAudioRingSab(4096);
  const ring = new SabAudioRing(sab);

  const stereoChunk = new Float32Array(256 * 2);
  for (let i = 0; i < stereoChunk.length; i += 2) {
    stereoChunk[i] = 0.25;
    stereoChunk[i + 1] = -0.25;
  }

  // Pre-buffer 4 chunks
  for (let i = 0; i < 4; i += 1) {
    assert.equal(ring.writeInterleaved(stereoChunk, false), 256);
  }

  // Replay writes MUST be suppressed (0 written, no overrun, no corruption)
  assert.equal(ring.writeInterleaved(stereoChunk, true), 0);
  assert.equal(ring.getStats().bufferedFrames, 1024);

  // Steady-state producer + consumer with interspersed replay frames: zero underruns, zero overruns
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  for (let tick = 0; tick < 600; tick += 1) {
    ring.writeInterleaved(stereoChunk, true); // simulated headless replay step
    ring.writeInterleaved(stereoChunk, false); // forward step
    ring.readPlanar(left, right);
    ring.readPlanar(left, right);
    assert.equal(left[0], 0.25);
    assert.equal(right[0], -0.25);
  }

  const stats = ring.getStats();
  assert.equal(stats.underruns, 0);
  assert.equal(stats.overruns, 0);

  // Flush on attempt change clears buffer and increments epoch
  ring.flush();
  assert.equal(ring.getStats().bufferedFrames, 0);
  assert.equal(ring.getStats().flushEpoch, 1);
});
