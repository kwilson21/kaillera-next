import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createExecutionTiming, startExecutionTrace, summarizeExecutionTrace } from './execution-timing.mjs';

function fixture(split = false) {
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
  probe.enter(16, split);
  if (split) {
    clock.ts = 500;
    clock.tts = 200;
    probe.replayLoopStart();
    clock.ts = 5000;
    clock.tts = 3500;
    probe.replayLoopFinish(3);
  }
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

test('replay loop CPU and actual steps exclude the surrounding replay tick', () => {
  const { events, window } = fixture(true);
  const summary = summarizeExecutionTrace(events, 'host', window);
  assert.equal(summary.replayTicks, 1);
  assert.equal(summary.replayThreadCpuMs, 4);
  assert.deepEqual(summary.replayLoop, { steps: 3, threadCpuMs: 3.3, remainingTickCpuMs: 0.7 });
});

test('deadline records are bounded and passed through the trace summary', () => {
  let now = 0;
  const events = [];
  const probe = runInNewContext(`(${createExecutionTiming})('host')`, {
    performance: {
      now: () => now,
      mark: (name) => events.push({ name, ts: now * 1000, tts: now * 1000, pid: 2, tid: 3 }),
      clearMarks() {},
    },
  });
  probe.arm();
  for (let i = 0; i < 8193; i++) {
    now = i * 16;
    probe.slotEnter(now, now, now, 'display');
    probe.enter(now + 16);
    now += 3;
    probe.finish('advance');
    probe.slotConsume(now, (i + 1) * 16, 0);
  }
  const window = probe.stop();
  const { deadlineSlots } = summarizeExecutionTrace(events, 'host', window);
  assert.equal(deadlineSlots.slots.length, 8192);
  assert.equal(deadlineSlots.omittedSlots, 1);
  assert.equal(deadlineSlots.incompleteSlots, 0);
  assert.equal(deadlineSlots.slots[8191].dueAt, 8191 * 16);
});

test('replay loop attribution rejects missing, duplicate or out-of-order boundaries', () => {
  const { events, window } = fixture(true);
  const open = events.find((event) => event.name.endsWith('-loop-open'));
  const close = events.find((event) => event.name.endsWith('-loop-close'));
  for (const invalid of [
    events.filter((event) => event !== open),
    events.filter((event) => event !== close),
    [...events, open],
    events.map((event) => (event === close ? { ...event, tts: 5000 } : event)),
  ]) {
    assert.equal(summarizeExecutionTrace(invalid, 'host', window), null);
  }
  assert.equal(summarizeExecutionTrace(events, 'host', { ...window, replaySteps: -1 }), null);
  assert.equal(summarizeExecutionTrace(events, 'host', { ...window, replaySteps: null }), null);
});

test('a supported trace with no replay has zero replay steps and CPU', () => {
  const { events, window } = fixture();
  const result = summarizeExecutionTrace(
    events.filter((event) => !event.name.endsWith('-replay')),
    'host',
    { ...window, replays: 0, replaySteps: 0 },
  );
  assert.deepEqual(result.replayLoop, { steps: 0, threadCpuMs: 0, remainingTickCpuMs: 0 });
});

test('lost markers, an absent thread clock and a migrated renderer never yield a CPU measurement', () => {
  const { events, window } = fixture();
  assert.equal(summarizeExecutionTrace(events.slice(1), 'host', window), null);
  for (const change of [{ tid: 4 }, { pid: 9 }, { tts: undefined }]) {
    const different = events.map((e) => (e.name.endsWith('replay') ? { ...e, ...change } : e));
    assert.equal(summarizeExecutionTrace(different, 'host', window), null);
  }
  assert.equal(
    summarizeExecutionTrace(
      events.map((e, i) => (i > 1 ? { ...e, pid: 4 } : e)),
      'host',
      window,
    ),
    null,
  );
});

test('mesh execution trace attributes each role to its own renderer thread', async () => {
  const { events, window } = fixture(true);
  const roles = ['p1', 'p2', 'p3'];
  const finish = async (pids) => {
    const client = new EventEmitter();
    client.send = async (command) => {
      if (command !== 'Tracing.end') return;
      client.emit('Tracing.dataCollected', {
        value: roles.flatMap((role, index) =>
          events.map((event) => ({ ...event, name: event.name.replace('host', role), pid: pids[index], ph: 'I' })),
        ),
      });
      client.emit('Tracing.tracingComplete', {});
    };
    client.detach = async () => {};
    const stop = await startExecutionTrace({ newBrowserCDPSession: async () => client }, roles);
    return stop(window, window, window);
  };
  const unique = await finish([2, 4, 6]);
  assert.deepEqual(
    roles.map((role) => unique[role].replayThreadCpuMs),
    [4, 4, 4],
  );
  assert.deepEqual(
    roles.map((role) => unique[role].replayLoop.steps),
    [3, 3, 3],
  );
  const shared = await finish([2, 4, 4]);
  assert.deepEqual(shared, { p1: null, p2: null, p3: null });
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
