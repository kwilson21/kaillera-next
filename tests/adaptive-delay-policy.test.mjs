import assert from 'node:assert/strict';
import test from 'node:test';
import { recommendDelayAtStart } from './adaptive-delay-policy.mjs';

const jitter = [115, 119, 120, 124, 130, 133, 138, 141, 145, 149, 150, 155, 165, 171, 177, 182, 188, 203, 217, 252];
const lowSpread = Array.from({ length: 20 }, (_, i) => 120 + i);
const highLatency = jitter.map((ms) => ms + 80);
const choose = (autoFrames, peerSamples, protectedStart = false) =>
  recommendDelayAtStart({ autoFrames, peerSamples, protectedStart }).proposedFrames;

test('wide startup jitter can save two frames, including when another link is healthy', () => {
  assert.equal(choose(8, [jitter, lowSpread]), 6);
  assert.equal(choose(6, [jitter]), 4);
  assert.equal(choose(9, [jitter]), 9);
  assert.equal(choose(5, [jitter]), 5);
});

test('high latency, a narrow spread and incomplete data retain Auto', () => {
  assert.equal(choose(7, [jitter, highLatency]), 7);
  assert.equal(choose(7, [lowSpread]), 7);
  assert.equal(choose(7, [jitter.slice(1)]), 7);
  assert.equal(choose(7, [jitter, []]), 7);
  assert.equal(choose(7, [[NaN, ...jitter.slice(1)]]), 7);
});

test('a protected start retains the resolved choice', () => {
  assert.equal(choose(8, [jitter], true), 8);
});
