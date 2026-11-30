import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { installMixedBattleInput } from './mixed-battle-input.mjs';

function rig(seed) {
  const window = {};
  runInNewContext(`(${installMixedBattleInput})(${seed})`, { window, crypto });
  return window;
}

test('each role reproduces mixed controls by frame after out-of-order requests', async () => {
  const actors = [rig(75801), rig(75801), rig(75802)];
  const outputs = [];
  for (const frame of Array.from({ length: 600 }, (_, n) => n)) {
    const value = actors[0].__knMixedBattleInput(frame);
    outputs.push(value);
    for (const actor of actors.slice(1)) actor.__knMixedBattleInput(599 - frame);
  }
  assert.equal(
    outputs.some((v) => v.lx && v.lx % 64),
    true,
  );
  assert.equal(
    outputs.some((v) => v.ly !== 0),
    true,
  );
  assert.equal(
    outputs.some((v) => v.buttons !== 0),
    true,
  );
  actors[0].__knMixedBattleInput(120);
  const [first, repeated, guest] = await Promise.all(actors.map((actor) => actor.__knMixedBattleReport()));
  assert.equal(first.observed, 600);
  assert.equal(first.sha256, repeated.sha256);
  assert.notEqual(first.sha256, guest.sha256);
  const partial = rig(75801);
  partial.__knMixedBattleInput(600);
  partial.__knMixedBattleInput(42);
  assert.equal((await partial.__knMixedBattleReport()).observed, 1);
});
