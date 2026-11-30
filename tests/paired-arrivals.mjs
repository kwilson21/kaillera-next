// Only tags within the common 600-input authored tape are eligible. The
// lead-in lets both live peers enter battle before the first gated packet.
export const arrivalWindow = { first: 32, end: 600 };

export function validateArrivalManifest(value, window = arrivalWindow) {
  if (!value || Object.keys(value).sort().join() !== 'guest,host,version' || value.version !== 1)
    throw new Error('Expected a two-peer arrival manifest');
  for (const role of ['host', 'guest']) {
    const rows = value[role];
    if (!Array.isArray(rows) || rows.length !== window.end - window.first) throw new Error('Missing arrival receipt');
    for (const [i, row] of rows.entries()) {
      if (
        !Array.isArray(row) ||
        row.length !== 2 ||
        row[0] !== i + window.first ||
        !Number.isSafeInteger(row[1]) ||
        row[1] < 0 ||
        row[1] > window.end + 64
      )
        throw new Error('Invalid tag/frontier receipt');
    }
  }
  return value;
}

// The receiver sees real RTC packets on both live player channels. A packet
// retains its original ACK, bytes, and delivery callback. Redundant history
// can keep a whole packet queued even when its header is already due.
export function createPairedArrivalGate({ first, end, rows, slack, slot }, peerOwns, decode) {
  const due = new Map(rows?.map(([tag, frontier]) => [tag, frontier + slack]));
  const deadlines = new Map();
  for (const [tag, frontier] of due) {
    if (!deadlines.has(frontier)) deadlines.set(frontier, []);
    deadlines.get(frontier).push(tag);
  }
  let origin = null;
  let frontier = 0;
  let failure = null;
  const physical = new Map();
  let lastNative = null;
  let lastPreFrontier = null;
  const released = new Set();
  const feeds = new Map();
  const queues = new Map();
  let pending = 0;
  const lastDue = Math.max(-1, ...deadlines.keys());
  const selected = (tag) => tag >= first && tag < end;
  const fail = (reason, tag = null) => {
    failure ??= {
      reason,
      tag,
      frontier,
      targetFrontier: due.get(tag) ?? null,
      physicalFrontier: physical.get(tag) ?? null,
    };
    queues.clear();
    pending = 0;
  };
  const pass = (item) => {
    for (const tag of item.tags) if (selected(tag)) released.add(tag);
    item.deliver(item.data);
  };
  const flush = () => {
    for (const [channel, queue] of queues) {
      for (let i = 0; i < queue.length;) {
        const item = queue[i];
        if (!peerOwns(channel, slot) || channel.readyState === 'closed') {
          fail('channel-changed');
          return;
        }
        if (item.due > frontier) {
          if (channel.ordered) break;
          i++;
        } else {
          queue.splice(i, 1);
          pending--;
          pass(item);
        }
      }
    }
  };
  return {
    observeNative(module, wrapNativeExport) {
      const gate = this;
      wrapNativeExport(module, '_kn_feed_input', (call, args) => {
        const result = call(...args);
        if (args[0] === slot) gate.feed(args[1], module._kn_get_replay_depth() > 0);
        return result;
      });
      wrapNativeExport(module, '_kn_pre_tick', (call, args) => {
        gate.beforePreTick();
        return call(...args);
      });
      wrapNativeExport(module, '_kn_post_tick', (call, args) => {
        const forward = module._kn_get_replay_depth() === 0;
        const next = call(...args);
        if (forward) gate.afterForward(next);
        return next;
      });
    },
    start(frame) {
      if (origin === null) origin = frame;
      else if (origin !== frame) fail('battle-origin-changed');
    },
    receive(channel, data, deliver) {
      if (origin === null || !(data instanceof ArrayBuffer) || !peerOwns(channel, slot)) return deliver(data);
      const header = decode(data);
      const tags = [header.frame, ...(header.redundant ?? []).map((r) => r.frame)].map((f) => f - origin);
      for (const tag of tags) if (selected(tag) && !physical.has(tag)) physical.set(tag, frontier);
      if (failure) return;
      // A header beyond the controlled interval is also future information
      // until the last controlled deadline has passed.
      const packetDue = rows ? Math.max(...tags.map((tag) => (tag >= end ? lastDue + 1 : (due.get(tag) ?? -1)))) : -1;
      const item = { data, deliver, tags, due: packetDue };
      if (packetDue <= frontier && (!channel.ordered || !queues.get(channel)?.length)) return pass(item);
      if (!queues.has(channel)) queues.set(channel, []);
      queues.get(channel).push(item);
      if (++pending > 256) {
        fail('packet-queue-limit');
        flush();
      }
    },
    feed(frame, inReplay) {
      if (origin === null || failure) return;
      const tag = frame - origin;
      if (!selected(tag) || feeds.has(tag)) return;
      if (lastPreFrontier === frontier) fail('first-feed-after-pre-tick', tag);
      else if (lastNative?.frontier === frontier && tag < lastNative.tag) fail('nonmonotone-native-drain', tag);
      else if (!released.has(tag)) fail('no-physical-receipt', tag);
      else if (inReplay) fail('first-feed-during-replay', tag);
      else if (rows && due.get(tag) !== frontier) fail('native-frontier-mismatch', tag);
      feeds.set(tag, frontier);
      lastNative = { tag, frontier };
    },
    afterForward(frame) {
      if (origin === null) return;
      const next = frame - origin;
      if (next !== frontier + 1) fail('forward-discontinuity');
      frontier = next;
      // Run outside the engine tick. If it already advanced again in this
      // task, the native deadline audit rejects the missed delivery.
      if (pending) queueMicrotask(flush);
    },
    beforePreTick() {
      if (failure || origin === null) return;
      lastPreFrontier = frontier;
      if (!rows) return;
      for (const tag of deadlines.get(frontier) ?? []) {
        if (feeds.has(tag)) continue;
        let reason = 'absent-native-receipt';
        if (!physical.has(tag)) reason = 'no-physical-copy';
        else if (!released.has(tag)) {
          const future = [...queues.values()].some((q) =>
            q.some((item) => item.tags.includes(tag) && item.due > frontier),
          );
          reason = future ? 'future-tag-dependency' : 'blocked-delivery';
        }
        fail(reason, tag);
        break;
      }
    },
    problem() {
      return failure;
    },
    finish() {
      if (feeds.size !== end - first) fail('incomplete-native-receipts');
      return { origin, failure, rows: [...feeds].sort((a, b) => a[0] - b[0]) };
    },
  };
}

export function certifyArrivalPair(peers, expected, seed) {
  const result = { version: 1, seed, host: peers.host.start, guest: peers.guest.start };
  for (const role of ['host', 'guest']) {
    const p = peers[role];
    if (!p.start || p.start.length !== 3 || !p.start.every(Number.isSafeInteger) || p.start.some((v) => v <= 0))
      return { eligible: false, role, reason: 'absent-start-state', startStateEligible: false };
  }
  if (JSON.stringify(result.host) !== JSON.stringify(result.guest))
    return { eligible: false, reason: 'peer-start-state', startStateEligible: false };
  if (
    expected &&
    (expected.seed !== seed ||
      expected.version !== 1 ||
      ['host', 'guest'].some((r) => JSON.stringify(expected[r]) !== JSON.stringify(result[r])))
  )
    return { eligible: false, reason: 'different-start-state', startStateEligible: false };
  for (const role of ['host', 'guest']) {
    const failure = peers[role].failure;
    if (failure) return { eligible: false, start: result, startStateEligible: true, role, ...failure };
  }
  return { eligible: true, start: result, startStateEligible: true };
}
