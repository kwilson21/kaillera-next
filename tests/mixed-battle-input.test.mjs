import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { installMixedBattleInput } from './mixed-battle-input.mjs';

function rig(seed, rampsOnly = false) {
  const window = {};
  runInNewContext(`(${installMixedBattleInput})(${JSON.stringify({ seed, rampsOnly })})`, { window, crypto });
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

test('ramp controls vary one analog axis at a time and reproduce the recorded tape', async () => {
  const a = rig(90601, true);
  const b = rig(90601, true);
  const mixed = rig(90601);
  let sawHorizontal = false;
  let sawVertical = false;
  for (let frame = 0; frame < 600; frame++) {
    const { buttons, lx, ly, cx, cy } = a.__knMixedBattleInput(frame);
    assert.equal(buttons | cx | cy, 0);
    assert.ok(!(lx && ly));
    sawHorizontal ||= lx !== 0;
    sawVertical ||= ly !== 0;
    b.__knMixedBattleInput(599 - frame);
    mixed.__knMixedBattleInput(frame);
  }
  assert.ok(sawHorizontal && sawVertical);
  const [ramp, repeat, control] = await Promise.all([a, b, mixed].map((actor) => actor.__knMixedBattleReport()));
  assert.equal(ramp.observed, 600);
  assert.equal(ramp.sha256, repeat.sha256);
  assert.notEqual(ramp.sha256, control.sha256);
});
