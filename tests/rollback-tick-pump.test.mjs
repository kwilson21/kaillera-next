import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { tickDue } from '../web/src/rollback-tick-pacing.ts';

const source = readFileSync(new URL('../web/static/netplay-rollback.js', import.meta.url), 'utf8');
const pumpStart = source.indexOf('    if (_coreFatalError) return; // abort during startLockstep setup');
const pumpEnd = source.indexOf('    _resetCanvasCadence();', pumpStart);
assert.ok(pumpStart >= 0 && pumpEnd > pumpStart, 'locate the production tick pump');
const pumpSource = source.slice(pumpStart, pumpEnd);

function setUp() {
  const frames = [];
  let timer;
  let display;
  let now = 0;
  let replay = 0;
  const env = {
    _coreFatalError: false,
    _phase: 1,
    PHASE_RUNNING: 1,
    _externalTickPaused: false,
    _tickNextAt: 0,
    _tickInterval: null,
    _tickRaf: null,
    _frameNum: 0,
    _tickReplayOnly: false,
    _tickDroppedSlots: 0,
    TICK_TARGET_MS: 1000 / 60,
    TICK_PUMP_INTERVAL_MS: 6,
    TICK_REPLAY_PUMP_BUDGET_MS: 12,
    TICK_MAX_BACKLOG_SLOTS: 12,
    window: { KNCore: { rollbackTickDue: tickDue } },
    document: { hidden: false },
    performance: { now: () => now },
    setInterval: (cb) => {
      timer = cb;
      return 1;
    },
    APISandbox: {
      nativeRAF: (cb) => {
        display = cb;
        return 2;
      },
    },
    _syncLog: () => {},
    tick: () => {
      env._tickReplayOnly = replay > 0;
      if (replay > 0) {
        now += replay;
        replay = 0;
        return;
      }
      frames.push(now);
      env._frameNum++;
      now += 4;
    },
  };
  runInNewContext(`(() => {${pumpSource}})()`, env);
  const wake = (at, animation = false) => {
    assert.ok(at >= now, 'the fake clock must advance');
    now = at;
    (animation ? display : timer)?.(at);
  };
  return {
    frames,
    wake,
    replayFor: (ms) => (replay = ms),
    hide: () => (env.document.hidden = true),
  };
}

test('a late callback does not burst or bunch forward frames', () => {
  const { frames, wake } = setUp();
  wake(52);
  assert.deepEqual(frames, [52]);
  wake(58, true);
  wake(64);
  assert.deepEqual(frames, [52, 64]);
});

test('a replay and a forward frame share a slot without bursting', () => {
  const { frames, wake, replayFor } = setUp();
  replayFor(9);
  wake(42);
  assert.deepEqual(frames, [51]);
  wake(57);
  assert.deepEqual(frames, [51]);
  wake(63);
  assert.deepEqual(frames, [51, 63]);
});

test('display callbacks fill slots between 30 Hz timer wakes', () => {
  const { frames, wake } = setUp();
  for (let frame = 1; frame <= 60; frame++) {
    wake((frame * 1000) / 60, frame % 2 !== 0);
  }
  assert.deepEqual(
    frames,
    Array.from({ length: 60 }, (_, index) => ((index + 1) * 1000) / 60),
  );
});

test('a hidden page leaves dispatch to the timer', () => {
  const { frames, wake, hide } = setUp();
  hide();
  wake(17, true);
  assert.deepEqual(frames, []);
  wake(19);
  assert.deepEqual(frames, [19]);
});
