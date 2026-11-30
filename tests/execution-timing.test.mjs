import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createExecutionTiming, summarizeExecutionTrace } from './execution-timing.mjs';

function fixture() {
  const events = [];
  const clock = { ts: 0, tts: 0 };
  const probe = runInNewContext(`(${createExecutionTiming})('host')`, {
    performance: {
      now: () => clock.ts / 1000,
      mark: (name) => events.push({ name, ...clock, pid: 2, tid: 3 }),
      clearMarks: () => {},
    },
  });
  probe.enter(1);
  probe.arm();
  probe.enter(16);
  clock.ts = 7000;
  clock.tts = 4000;
  probe.finish('replay-burst');
  probe.enter(16);
  clock.ts = 14000;
  probe.finish('advance');
  probe.enter(32);
  clock.ts = 35000;
  probe.finish('advance');
  const window = probe.stop();
  probe.enter(48);
  return { events, window };
}

test('elapsed time includes descheduling, each forward frame owns one deadline', () => {
  const { events, window } = fixture();
  assert.deepEqual(summarizeExecutionTrace(events, 'host', window), {
    normalFrames: 2,
    forwardGapP99Ms: 21,
    missedFrameDeadlines: 1,
    replayTicks: 1,
    replayThreadCpuMs: 4,
    replayElapsedMs: 7,
  });
  assert.equal(summarizeExecutionTrace(events, 'guest', window), null);
});

test('lost markers, an absent thread clock and a migrated renderer never yield a CPU measurement', () => {
  const { events, window } = fixture();
  assert.equal(summarizeExecutionTrace(events.slice(1), 'host', window), null);
  for (const change of [{ tid: 4 }, { pid: 9 }, { tts: undefined }]) {
    const different = events.map((e) => (e.name.endsWith('replay') ? { ...e, ...change } : e));
    assert.equal(summarizeExecutionTrace(different, 'host', window), null);
  }
});

test('mesh checkpoint capture includes the full synchronous read and separates setup from battle', () => {
  const events = [];
  let ts = 0;
  let tts = 0;
  const probe = runInNewContext(`(${createExecutionTiming})('p3', true)`, {
    performance: {
      now: () => ts / 1000,
      mark: (name) => events.push({ name, ts, tts, pid: 2, tid: 3 }),
      clearMarks() {},
    },
  });
  const read = () => {
    tts += 100;
    ts += 500;
    return { bytes: new Uint8Array(8), hidden: new Uint32Array(1), hle: new Uint8Array(4), fifo: new Uint32Array(1) };
  };
  probe.capture(0, read);
  probe.arm();
  probe.enter(16);
  probe.capture(128, read);
  probe.finish('advance');
  probe.enter(32);
  ts += 1000;
  probe.finish('advance');
  const window = probe.stop();
  probe.capture(256, read);
  const expected = { attempts: 1, snapshotBytes: 20, threadCpuMs: 0.1, elapsedMs: 0.5 };
  assert.deepEqual(summarizeExecutionTrace(events, 'p3', window).checkpointCapture, {
    setup: expected,
    battle: expected,
  });
  assert.equal(
    summarizeExecutionTrace(
      events.filter((e) => !e.name.endsWith('battle-captured')),
      'p3',
      window,
    ),
    null,
  );
});
