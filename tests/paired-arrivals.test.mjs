import assert from 'node:assert/strict';
import test from 'node:test';
import { wrapNativeExport } from './native-export-probe.mjs';
import { decodeInput, encodeInput } from '../web/src/input-wire.ts';
import { createPairedArrivalGate, certifyArrivalPair, validateArrivalManifest } from './paired-arrivals.mjs';

const fast = { ordered: false },
  reliable = { ordered: true };
const pad = { buttons: 1, lx: 3, ly: 0, cx: 0, cy: 0 };
const packet = (frame, history = []) =>
  encodeInput(
    frame,
    pad,
    frame - 2,
    history.map((f) => ({ ...pad, frame: f })),
  ).buffer;
function rig(
  rows = [
    [1, 2],
    [2, 3],
  ],
  slack = 0,
) {
  const gate = createPairedArrivalGate(
    { first: 1, end: 3, rows, slack, slot: 1 },
    (ch, s) => (ch === fast || ch === reliable) && s === 1,
    decodeInput,
  );
  const delivered = [],
    pending = new Set();
  gate.start(100);
  return {
    gate,
    delivered,
    send(channel, data) {
      gate.receive(channel, data, (bytes) => {
        assert.equal(data, bytes);
        delivered.push(data);
        if (bytes instanceof ArrayBuffer) {
          const header = decodeInput(data);
          for (const r of [header, ...(header.redundant ?? [])]) pending.add(r.frame);
        }
      });
    },
    async next(frame) {
      gate.afterForward(100 + frame);
      await Promise.resolve();
    },
    drain() {
      for (const f of [...pending].sort((a, b) => a - b)) gate.feed(f, false);
      pending.clear();
      gate.beforePreTick();
    },
  };
}
test('real wire bytes, ACK and grouped history survive distinct dual-channel arrivals', async () => {
  for (const skew of [false, true]) {
    const r = rig();
    const a = packet(101);
    const b = packet(102, [101]);
    await r.next(1);
    if (!skew) r.send(reliable, b);
    r.send(fast, a);
    if (skew) r.send(fast, b);
    assert.deepEqual(r.delivered, []);
    await r.next(2);
    r.drain();
    assert.deepEqual(r.delivered, [a]);
    await r.next(3);
    r.drain();
    assert.deepEqual(r.delivered, [a, b]);
    assert.deepEqual(r.gate.finish(), {
      origin: 100,
      failure: null,
      rows: [
        [1, 2],
        [2, 3],
      ],
    });
  }
});
test('a physical late packet and a future-tagged redundant copy cannot fill a deadline', async () => {
  for (const late of [true, false]) {
    const r = rig();
    if (!late) r.send(fast, packet(102, [101]));
    await r.next(1);
    await r.next(2);
    r.drain();
    assert.deepEqual(r.gate.problem(), {
      reason: late ? 'no-physical-copy' : 'future-tag-dependency',
      tag: 1,
      frontier: 2,
      targetFrontier: 2,
      physicalFrontier: late ? null : 0,
    });
    r.send(fast, packet(101));
    await r.next(3);
    assert.deepEqual(r.delivered, []);
  }
});
test('same-frontier release must actually reach native and cannot bypass ordered predecessors', async () => {
  const missing = rig();
  missing.send(fast, packet(101));
  await missing.next(1);
  await missing.next(2);
  missing.gate.beforePreTick();
  assert.equal(missing.gate.problem().reason, 'absent-native-receipt');
  const ordered = rig();
  ordered.send(reliable, packet(102));
  ordered.send(reliable, packet(101));
  await ordered.next(1);
  await ordered.next(2);
  ordered.drain();
  assert.equal(ordered.gate.problem().reason, 'blocked-delivery');
});
test('record observes authority, verifies the role and rejects a replay-phase or skipped frontier', async () => {
  const r = rig(null);
  r.send('other', 'control');
  r.send(reliable, 'ping');
  assert.deepEqual(r.delivered, ['control', 'ping']);
  r.gate.feed(101, false);
  assert.equal(r.gate.problem().reason, 'no-physical-receipt');
  const rec = rig(null);
  rec.send(fast, packet(101));
  await rec.next(1);
  rec.gate.feed(101, true);
  assert.equal(rec.gate.problem().reason, 'first-feed-during-replay');
  const skip = rig(null);
  await skip.next(2);
  assert.equal(skip.gate.problem().reason, 'forward-discontinuity');
});
test('manifest validates roles and all contiguous tags and rejects any pad payload', () => {
  const w = { first: 1, end: 3 },
    rows = [
      [1, 2],
      [2, 3],
    ];
  const m = { version: 1, host: rows, guest: rows };
  assert.equal(validateArrivalManifest(m, w), m);
  for (const corrupt of [
    { ...m, pads: [] },
    { ...m, guest: [] },
    {
      ...m,
      host: [
        [1, 2, 3],
        [2, 3],
      ],
    },
    {
      ...m,
      host: [
        [2, 3],
        [1, 2],
      ],
    },
    {
      ...m,
      host: [
        [1, -1],
        [2, 3],
      ],
    },
  ])
    assert.throws(() => validateArrivalManifest(corrupt, w));
});
test('common absolute battle origin and game-state hashes are checked per receiver and across runs', () => {
  const p = { start: [512, 11, 22], failure: null };
  const peers = { host: p, guest: p };
  const v = certifyArrivalPair(peers, null, 76);
  assert.ok(v.eligible);
  assert.ok(certifyArrivalPair(peers, v.start, 76).eligible);
  assert.equal(certifyArrivalPair(peers, { ...v.start, host: [512, 11, 23] }, 76).reason, 'different-start-state');
  assert.equal(certifyArrivalPair({ ...peers, guest: { ...p, start: null } }, null, 76).reason, 'absent-start-state');
  assert.equal(
    certifyArrivalPair({ ...peers, guest: { ...p, start: [511, 11, 22] } }, null, 76).reason,
    'peer-start-state',
  );
});

test('both directions retain the same per-tag native receipt despite different physical arrivals', async () => {
  const rows = Array.from({ length: 568 }, (_, i) => [32 + i, 38 + 2 * Math.floor(i / 2)]);
  const runs = [];
  for (const skew of [0, 1]) {
    const byTime = new Map();
    for (const [tag] of rows) {
      const history = tag > 32 ? [tag - 1] : [];
      const bytes = packet(tag, history);
      const add = (channel, time) => {
        if (!byTime.has(time)) byTime.set(time, []);
        byTime.get(time).push([channel, bytes]);
      };
      add(reliable, tag + 3 + skew);
      if (!skew || tag % 7) add(fast, tag + ((tag * 7 + skew) % 4));
    }
    const local = createPairedArrivalGate({ first: 32, end: 600, rows, slack: 1, slot: 1 }, () => true, decodeInput);
    local.start(0);
    const drained = new Set();
    const delivered = (bytes) => {
      const h = decodeInput(bytes);
      for (const r of [h, ...(h.redundant ?? [])]) drained.add(r.frame);
    };
    for (let frontier = 1; frontier <= 608; frontier++) {
      local.afterForward(frontier);
      await Promise.resolve();
      for (const [ch, bytes] of byTime.get(frontier) ?? [])
        local.receive(ch, bytes, (received) => {
          assert.equal(received, bytes);
          delivered(received);
        });
      for (const tag of [...drained].sort((a, b) => a - b)) local.feed(tag, false);
      drained.clear();
      local.beforePreTick();
    }
    runs.push(local.finish());
  }
  assert.deepEqual(runs[0], runs[1]);
  assert.equal(runs[0].failure, null);
  assert.deepEqual(
    runs[0].rows,
    rows.map(([tag, f]) => [tag, f + 1]),
  );
});

test('packet order alone cannot certify feeds separated by a native pre-tick at the same frontier', async () => {
  const record = rig(null);
  await record.next(1);
  record.send(fast, packet(101));
  record.drain();
  record.send(fast, packet(102));
  record.drain();
  assert.equal(record.gate.problem().reason, 'first-feed-after-pre-tick');
  assert.equal(record.gate.problem().frontier, 1);
  const reversed = rig(null);
  await reversed.next(1);
  reversed.send(fast, packet(102));
  reversed.send(fast, packet(101));
  reversed.gate.feed(102, false);
  reversed.gate.feed(101, false);
  assert.equal(reversed.gate.problem().reason, 'nonmonotone-native-drain');
});

test('native first-feed and forward-boundary audit survives lazy exports and an outer post-tick observer', () => {
  const gate = createPairedArrivalGate(
    {
      first: 1,
      end: 3,
      rows: [
        [1, 1],
        [2, 2],
      ],
      slack: 0,
      slot: 1,
    },
    () => true,
    decodeInput,
  );
  let next = 100;
  const m = { _kn_get_replay_depth: () => 0 };
  function lazy(name, resolved) {
    m[name] = function (...args) {
      m[name] = resolved;
      return m[name](...args);
    };
  }
  lazy('_kn_pre_tick', () => 0);
  lazy('_kn_feed_input', () => 1);
  lazy('_kn_post_tick', () => ++next);
  gate.observeNative(m, wrapNativeExport);
  const post = m._kn_post_tick;
  let outerCalls = 0;
  m._kn_post_tick = function (...args) {
    outerCalls++;
    return post.apply(this, args);
  };
  gate.start(100);
  for (const tag of [101, 102]) {
    assert.equal(m._kn_post_tick(), tag);
    gate.receive(fast, packet(tag), () => m._kn_feed_input(1, tag, 0, 0, 0, 0, 0));
    assert.equal(m._kn_pre_tick(), 0);
  }
  assert.equal(outerCalls, 2);
  assert.deepEqual(gate.finish(), {
    origin: 100,
    failure: null,
    rows: [
      [1, 1],
      [2, 2],
    ],
  });
});
