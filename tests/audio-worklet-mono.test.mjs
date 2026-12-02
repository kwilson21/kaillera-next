import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../web/static/audio-worklet-processor.js', import.meta.url), 'utf8');

const loadProcessor = (sampleRate = 33600) => {
  let registered = null;
  class AudioWorkletProcessor {
    port = { onmessage: null };
  }
  vm.runInNewContext(source, {
    AudioWorkletProcessor,
    Float32Array,
    Math,
    registerProcessor: (name, Ctor) => {
      registered = { name, Ctor };
    },
  });
  assert.equal(registered?.name, 'lockstep-audio-processor');
  return new registered.Ctor({ processorOptions: { sampleRate } });
};

test('H20: LockstepAudioProcessor handles mono outputs without throwing and downmixes L+R', () => {
  const proc = loadProcessor(33600);
  // Feed 4 stereo frames: (16384, 0), (0, 16384), (-16384, -16384), (8192, -8192)
  proc.port.onmessage({
    data: new Int16Array([16384, 0, 0, 16384, -16384, -16384, 8192, -8192]),
  });

  // Mono output: outputs[0] has only outL (outputs[0][1] is undefined)
  const mono = new Float32Array(8);
  mono.fill(99);
  assert.equal(proc.process([], [[mono]]), true);

  // First 4 frames downmixed (L+R)/2
  assert.ok(Math.abs(mono[0] - 0.25) < 1e-4);
  assert.ok(Math.abs(mono[1] - 0.25) < 1e-4);
  assert.ok(Math.abs(mono[2] - -0.5) < 1e-4);
  assert.ok(Math.abs(mono[3] - 0.0) < 1e-4);
  // Remaining 4 frames underrun to silence
  for (let i = 4; i < 8; i++) assert.equal(mono[i], 0);
});

test('H20: LockstepAudioProcessor preserves stereo channels and handles empty outputs safely', () => {
  const proc = loadProcessor(33600);
  assert.equal(proc.process([], []), true);
  assert.equal(proc.process([], [[]]), true);

  proc.port.onmessage({ data: new Int16Array([16384, -16384]) });
  const outL = new Float32Array(4);
  const outR = new Float32Array(4);
  assert.equal(proc.process([], [[outL, outR]]), true);
  assert.ok(Math.abs(outL[0] - 0.5) < 1e-4);
  assert.ok(Math.abs(outR[0] - -0.5) < 1e-4);
  assert.equal(outL[1], 0);
  assert.equal(outR[1], 0);
});
