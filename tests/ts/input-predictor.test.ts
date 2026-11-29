import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureNeuralPredictor } from '../../web/src/play/input-predictor.ts';

test('loads the match’s selected model and falls back when the next match has none', () => {
  const words = 692;
  const raw = Buffer.alloc(words * 4);
  raw.writeInt32LE(-19);
  raw.writeInt32LE(37, (words - 1) * 4);

  const calls: number[] = [];
  const core = {
    HEAP32: new Int32Array(words + 1),
    _kn_neural_predictor_buffer: () => 4,
    _kn_configure_neural_predictor(words: number) {
      calls.push(words);
      return words === 692 ? 1 : 0;
    },
  };
  assert.equal(configureNeuralPredictor(core, raw.toString('base64')), true);
  assert.equal(core.HEAP32[1], -19);
  assert.equal(core.HEAP32[words], 37);
  assert.equal(configureNeuralPredictor(core, undefined), false);
  assert.equal(configureNeuralPredictor(core, '!'.repeat(3692)), false);
  assert.deepEqual(calls, [words, 0, 0]);
  assert.equal(configureNeuralPredictor({}, raw.toString('base64')), false);
});
