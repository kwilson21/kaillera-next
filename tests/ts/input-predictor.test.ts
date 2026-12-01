import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configureNeuralPredictor, type PredictorCore } from '../../web/src/play/input-predictor.ts';

function encodeWeights(words: Int32Array): string {
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

test('uploads valid 692-word weights into WASM heap and enables predictor', () => {
  const heap = new Int32Array(2048);
  let configuredWords = -1;
  const core: PredictorCore = {
    HEAP32: heap,
    _kn_neural_predictor_buffer: () => 256 * 4,
    _kn_configure_neural_predictor: (words: number) => {
      configuredWords = words;
      return words === 692 ? 1 : 0;
    },
  };
  const weights = new Int32Array(692);
  weights[0] = 42;
  weights[691] = -1337;

  assert.equal(configureNeuralPredictor(core, encodeWeights(weights)), true);
  assert.equal(configuredWords, 692);
  assert.equal(heap[256], 42);
  assert.equal(heap[256 + 691], -1337);
});

test('disables predictor cleanly when model is undefined or invalid', () => {
  const calls: number[] = [];
  const core: PredictorCore = {
    HEAP32: new Int32Array(2048),
    _kn_neural_predictor_buffer: () => 64 * 4,
    _kn_configure_neural_predictor: (words: number) => {
      calls.push(words);
      return 0;
    },
  };

  assert.equal(configureNeuralPredictor(core, undefined), false);
  assert.equal(configureNeuralPredictor(core, 'not-valid-base64'), false);
  assert.deepEqual(calls, [0, 0]);
});
