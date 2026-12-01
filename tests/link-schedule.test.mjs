// Run: node --test tests/link-schedule.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { withoutLinkStarved } from './frozen-recovery.mjs';
import { createLinkSchedule, createSeededRandom, frameAtTime, spansInFrames } from './link-schedule.mjs';
import {
  addNetworkInitScript,
  createFastFrameWindow,
  createInputArrivalProbe,
  createInputFault,
} from './rb-page-network.mjs';

test('fast frame gaps ignore duplicate and reordered heads and stop on a channel replacement', () => {
  const probe = createFastFrameWindow();
  const original = {};
  const replacement = {};
  for (const frame of [10, 13, 11, 11, 17]) probe.record(original, new Int32Array([frame, 0]).buffer);
  assert.deepEqual(probe.summarize(original), { observedFrames: 4, missingFrames: 4, longestGapFrames: 3 });
  assert.equal(probe.summarize(replacement), null);
  probe.record(replacement, new Int32Array([18, 0]).buffer);
  assert.equal(probe.summarize(replacement), null);

  const wide = createFastFrameWindow();
  for (const frame of [10, 1210]) wide.record(original, new Int32Array([frame, 0]).buffer);
  assert.equal(wide.summarize(original), null);
});

// Delivered messages, as [time, label, data], by stepping the clock through every wake.
const run = (net, l, until) => {
  const out = [];
  for (let now = 0; ;) {
    for (const ch of l.channels) for (const data of net.take(ch, now)) out.push([now, ch.label, data]);
    const next = net.wakeAt(l, now);
    if (next === Infinity || next > until) return out;
    now = next;
  }
};

test('a seed repeats the jitter stream for the same direction', () => {
  const deliveries = (seed) => {
    const net = createLinkSchedule({ lat: 40, jitter: 15, random: createSeededRandom(seed) });
    const l = net.link();
    const input = net.channel(l, 'rollback-input');
    for (let i = 0; i < 12; i++) net.send(input, i, 1, 0, 20 * i);
    return run(net, l, 300);
  };
  assert.deepEqual(deliveries(0), deliveries(0));
  assert.notDeepEqual(deliveries(0), deliveries(1));
});

test('fast input burst loss and ordered input holds use independent counters', () => {
  const rolls = [0.2, 0.9, 0.1];
  const fault = createInputFault(
    { seed: 0, fastLossRate: 0.3, fastBurstLength: 3, orderedHoldEvery: 2, orderedHoldMs: 100 },
    () => () => rolls.shift(),
  );
  assert.deepEqual(
    Array.from({ length: 6 }, () => fault.dropFast()),
    [true, true, true, false, true, true],
  );
  assert.deepEqual(
    Array.from({ length: 5 }, () => fault.holdOrdered()),
    [0, 100, 0, 100, 0],
  );
  assert.deepEqual(fault.stats, { fastSent: 6, fastDropped: 5, maxFastRun: 3, orderedSent: 5, orderedHeld: 2 });
});

test('arrival gaps exclude control strings, other streams and the previous window', () => {
  let at = 0;
  const probe = createInputArrivalProbe(() => at);
  const arrivals = (label) => {
    const channel = new EventTarget();
    channel.label = label;
    probe.observe(channel);
    return (now, data = new ArrayBuffer(0)) => {
      at = now;
      channel.dispatchEvent(new MessageEvent('message', { data }));
    };
  };
  const first = arrivals('lockstep');
  const replacement = arrivals('lockstep');
  const state = arrivals('sync-state');
  probe.arm();
  first(1);
  state(2);
  first(3, 'ping');
  first(6);
  replacement(10);
  replacement(12);
  assert.deepEqual(probe.summarize(), { lockstep: { samples: 2, p50Ms: 2, p95Ms: 5, maxMs: 5 } });
  probe.arm();
  replacement(20);
  replacement(25);
  assert.deepEqual(probe.summarize(), { lockstep: { samples: 1, p50Ms: 5, p95Ms: 5, maxMs: 5 } });
});

test('without a rate, a message arrives after the latency, and jitter never reorders a channel', () => {
  let r = 0;
  const randoms = [0.9, 0.1, 0.5];
  const net = createLinkSchedule({ lat: 50, jitter: 20, random: () => randoms[r++] });
  const l = net.link();
  const a = net.channel(l, 'lockstep');
  net.send(a, 'x', 1, 0, 0);
  net.send(a, 'y', 1, 0, 0);
  net.send(a, 'z', 1, 0, 1);
  assert.deepEqual(run(net, l, 1000), [
    [68, 'lockstep', 'x'],
    [68, 'lockstep', 'y'],
    [68, 'lockstep', 'z'],
  ]);
});

test('inputs on another channel of the same connection wait behind a state', () => {
  // 8 kbit/s: one byte a millisecond.
  const net = createLinkSchedule({ kbps: 8 });
  const l = net.link();
  const sync = net.channel(l, 'sync-state');
  const input = net.channel(l, 'rollback-input');
  net.send(sync, 'chunk1', 1000, 0, 0);
  net.send(sync, 'chunk2', 1000, 0, 0);
  net.send(input, 'i1', 10, 0, 5);
  assert.equal(net.unsent(input, 5), 10);
  assert.equal(net.queued(sync), 2000);
  assert.deepEqual(run(net, l, 10000), [
    [1000, 'sync-state', 'chunk1'],
    [2000, 'sync-state', 'chunk2'],
    [2010, 'rollback-input', 'i1'],
  ]);
  assert.equal(net.unsent(input, 2010), 0);
  assert.equal(net.stats.byLabel['rollback-input'].maxQueueMs, 2005);
  assert.equal(net.stats.byLabel['rollback-input'].starved, 1);
  assert.deepEqual(net.stats.byLabel['rollback-input'].starvedSpans, [{ from: 5, to: 2010 }]);
  // chunk1 is on the link by then; chunk2 and the input wait for it.
  assert.equal(net.stats.maxBacklogBytes, 1010);
});

test('connections do not share a link', () => {
  const net = createLinkSchedule({ kbps: 8 });
  const l1 = net.link();
  const l2 = net.link();
  net.send(net.channel(l1, 'sync-state'), 'big', 5000, 0, 0);
  const other = net.channel(l2, 'lockstep');
  net.send(other, 'i', 10, 0, 0);
  assert.deepEqual(run(net, l2, 10000), [[10, 'lockstep', 'i']]);
});

test('a held message holds its own channel, not the others, and takes the link only when released', () => {
  const net = createLinkSchedule({ kbps: 8 });
  const l = net.link();
  const sync = net.channel(l, 'sync-state');
  const input = net.channel(l, 'lockstep');
  net.send(sync, 'answer', 100, 1000, 0);
  net.send(sync, 'chunk', 1000, 0, 0);
  net.send(input, 'early', 10, 0, 10);
  net.send(input, 'late', 10, 0, 1050);
  assert.deepEqual(run(net, l, 10000), [
    [20, 'lockstep', 'early'],
    [1100, 'sync-state', 'answer'],
    [2100, 'sync-state', 'chunk'],
    [2110, 'lockstep', 'late'],
  ]);
});

test('a message already on the link is not overtaken', () => {
  const net = createLinkSchedule({ kbps: 8 });
  const l = net.link();
  const sync = net.channel(l, 'sync-state');
  const input = net.channel(l, 'lockstep');
  net.send(sync, 'chunk', 1000, 0, 0);
  assert.deepEqual(run(net, l, 500), []);
  net.send(input, 'i', 10, 0, 500);
  assert.deepEqual(run(net, l, 10000), [
    [1000, 'sync-state', 'chunk'],
    [1010, 'lockstep', 'i'],
  ]);
});

test('a page time maps to the frame its sync log was on', () => {
  const log = '1\t100.0\tf=10\ta\n2\t200.0\tf=20\tb\n3\t300.0\tf=30\tc\n';
  assert.equal(frameAtTime(log, 50), 10);
  assert.equal(frameAtTime(log, 250), 20);
  assert.equal(frameAtTime(log, 999), 30);
  assert.deepEqual(spansInFrames(log, [{ from: 150, to: 310 }]), [{ from: 10, to: 30 }]);
});

test('a phantom of a page whose inputs were starved on the link is not a proven frozen page', () => {
  const recovery = { declaredBy: 'guest', from: 177, to: 214, stoppedPage: 'host', stoppedMs: 5204, proven: true };
  assert.deepEqual(withoutLinkStarved([recovery], { host: [{ from: 150, to: 190 }], guest: [] }), [
    { ...recovery, proven: false, linkStarved: true },
  ]);
  // The other page's starved inputs, or a span long before, change nothing.
  assert.deepEqual(withoutLinkStarved([recovery], { host: [{ from: 10, to: 40 }], guest: [{ from: 150, to: 190 }] }), [
    recovery,
  ]);
});

test('unordered inputs overtake delayed packets and retain send order on tied arrivals', () => {
  const jitter = [0.9, 0.2, 0.2];
  const net = createLinkSchedule({ lat: 5, jitter: 50, random: () => jitter.shift() });
  const link = net.link();
  const fast = net.channel(link, 'rollback-input', false);
  for (const n of [1, 2, 3]) net.send(fast, n, 8, 0, 0);
  assert.equal(net.wakeAt(link, 0), 15);
  assert.deepEqual(net.take(fast, 100), [2, 3, 1]);
  assert.equal(net.stats.byLabel['rollback-input'].reordered, 2);
  assert.equal(net.queued(fast), 0);
});

test('a fast packet held before serialization does not hold later unordered input', () => {
  const net = createLinkSchedule({ kbps: 8 });
  const link = net.link();
  const fast = net.channel(link, 'rollback-input', false);
  net.send(fast, 1, 8, 40, 0);
  net.send(fast, 2, 8, 0, 1);
  assert.equal(net.unsent(fast, 5), 16);
  assert.deepEqual(run(net, link, 100), [
    [9, 'rollback-input', 2],
    [48, 'rollback-input', 1],
  ]);
});

test('a shared sender serializes messages to different opponents; per-connection caps remain independent', async () => {
  async function deliveryTimes(sharedUplink) {
    let now = 0;
    const wakes = new Map();
    const sent = [];
    class Channel extends EventTarget {
      readyState = 'open';
      label = 'lockstep';
      get bufferedAmount() {
        return 0;
      }
      get onmessage() {
        return null;
      }
      set onmessage(_) {}
      send() {
        sent.push(now);
      }
    }
    class Connection extends EventTarget {
      createDataChannel() {
        return new Channel();
      }
    }
    const page = {
      Worker: class {},
      RTCDataChannel: Channel,
      RTCPeerConnection: Connection,
      performance: { now: () => now },
      setTimeout: (fn, delay) => {
        wakes.set(fn, now + delay);
        return fn;
      },
      clearTimeout: (fn) => wakes.delete(fn),
    };
    const ctx = { addInitScript: ({ content }) => runInNewContext(content, { ...page, window: page }) };
    await addNetworkInitScript(ctx, { kbps: 8, lat: 0, jitter: 0, seed: 11, sharedUplink });
    if (sharedUplink) {
      assert.equal(page.__knLink.sharedUplink().kbps, 0);
      page.__knLink.armSharedUplink();
      assert.equal(page.__knLink.sharedUplink().kbps, 8);
    }
    for (let i = 0; i < 2; i++) new page.RTCPeerConnection().createDataChannel().send('x'.repeat(100));
    for (let i = 0; wakes.size; i++) {
      assert.ok(i < 10, 'the two messages must drain');
      const [fn, at] = [...wakes].sort((a, b) => a[1] - b[1])[0];
      wakes.delete(fn);
      now = at;
      fn();
    }
    if (sharedUplink) {
      assert.equal(page.__knLink.sharedUplink().connections, 2);
      assert.equal(page.__knLink.sharedUplink().unmapped, 0);
    }
    return sent;
  }
  assert.deepEqual(await deliveryTimes(false), [100, 100]);
  assert.deepEqual(await deliveryTimes(true), [100, 200]);
});
