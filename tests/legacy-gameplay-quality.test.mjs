import assert from 'node:assert/strict';
import test from 'node:test';
import { createGameplayQuality } from '../web/src/page/gameplay-quality.ts';
import { observe, startWindow } from './legacy-gameplay-quality.mjs';

test('older releases retain their full measured window through several diagnostic ring rotations', () => {
  const ring = [{ at: 0 }];
  const meter = createGameplayQuality(0);
  const observer = observe(() => ring, 0);
  for (let i = 1; i <= 60; i++) {
    const tick = { at: i * 16, path: i % 3 ? 'normal' : 'stall', step: 4 };
    ring.push(tick);
    if (ring.length > 8) ring.shift();
    meter.record(tick, tick.at);
    if (i % 6 === 0) observer.sample();
  }
  assert.deepEqual(observer.finish(970, 60), meter.summary(970, 60));
});

test('an overwritten cursor or replaced ring leaves the window inconclusive', () => {
  let ring = [{ at: 1 }];
  const discarded = observe(() => ring, 1);
  ring.splice(0, 1, { at: 10, path: 'normal', step: 2 });
  assert.equal(discarded.finish(20, 40), null);
  const replaced = observe(() => ring, 20);
  ring = [...ring];
  assert.equal(replaced.finish(30, 40), null);
  assert.equal(
    observe(() => [], 0),
    null,
  );
});

test('current mesh and two-player windows start on the requested clock', () => {
  const starts = [];
  const expected = { version: 1, durationMs: 5000 };
  const engine = { startGameplayQualityWindow: (at) => starts.push(at), getGameplayQuality: () => expected };
  const finish = startWindow(engine, () => assert.fail('current engine owns its meter'), 200);
  assert.deepEqual(starts, [200]);
  assert.equal(finish(5200), expected);
});

test('historical windows use the player HUD RTT and reject a missing tick cursor', () => {
  const engine = { getHudCounters: () => ({ pingMs: 72 }) };
  const ring = [{ at: 15 }];
  const finish = startWindow(engine, () => ring, 20);
  ring.push({ at: 30, path: 'normal', step: 2 });
  assert.equal(finish(100).applicationRttMs, 72);
  assert.equal(startWindow(engine, () => [], 100)(200), null);
});
