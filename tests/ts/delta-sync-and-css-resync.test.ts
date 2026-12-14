import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../web/static/netplay-rollback.js', import.meta.url), 'utf8');
const sliceBetween = (start: string, end: string) => {
  const i = source.indexOf(start);
  assert.ok(i >= 0, `missing start: ${start}`);
  const j = source.indexOf(end, i + start.length);
  assert.ok(j > i, `missing end: ${end}`);
  return source.slice(i, j);
};
const extractFn = (name: string) => {
  const start = source.indexOf(`  const ${name} = `);
  assert.ok(start >= 0, `missing fn: ${name}`);
  return source.slice(start, source.indexOf('\n  };\n', start) + 5);
};

interface SentPayload {
  sid: string;
  isFull: boolean;
  baseId: number;
  nextBaseId: number;
  bytes: number[];
}

function deltaHostHarness() {
  const sent: SentPayload[] = [];
  const logs: string[] = [];
  const ackSnippet = sliceBetween(
    "        if (_playerSlot === 0 && e.data.startsWith('sync-base-ack:')) {",
    '        // State sync: host received request from guest (sent on lockstep DC)',
  );
  const context = vm.createContext({
    Uint8Array,
    Map,
    Set,
    Promise,
    Number,
    performance: { now: () => 1000 },
  });
  vm.runInContext(
    `
    const _playerSlot = 0;
    const _peers = { g1: { slot: 1 }, legacy: { slot: 2 } };
    const _guestSyncBases = new Map();
    const _syncSendChains = {};
    const _syncChainMovedAt = {};
    const _followUpWatches = new Map();
    let _nextSyncBaseId = 1;
    let _syncWorkerFailed = true;
    const _syncTargetCurrent = (t) => _peers[t.sid] === t.peer;
    const _onEscalationTransfer = () => {};
    const _recovery = { current: () => true, event: () => {} };
    const _recoveryTransfers = { release: () => {} };
    const _syncLog = (msg) => logs.push(msg);
    const compressState = async (bytes) => bytes;
    const _sendSyncChunksTo = async (t, payload) => {
      sent.push({
        sid: t.sid,
        isFull: payload.isFull,
        baseId: payload.baseId,
        nextBaseId: payload.nextBaseId,
        bytes: [...payload.compressed],
      });
      return 'sent';
    };
    ${extractFn('sendSyncChunks')}
    const pushTo = (sid, bytes) =>
      sendSyncChunks(new Uint8Array(bytes), 100, [{ sid, peer: _peers[sid] }], false, {}, [], undefined, null);
    const receiveAck = (remoteSid, text) => {
      const peer = _peers[remoteSid];
      const e = { data: text };
      (() => {
        ${ackSnippet}
      })();
    };
    `,
    Object.assign(context, { sent, logs }),
  );
  const pushTo: (sid: string, bytes: number[]) => Promise<string[]> = vm.runInContext('pushTo', context);
  const receiveAck: (sid: string, text: string) => void = vm.runInContext('receiveAck', context);
  return { sent, logs, pushTo, receiveAck };
}

test('unacknowledged back-to-back pushes stay full; deltas send only after guest sync-base-ack', async () => {
  const h = deltaHostHarness();
  // Push #1 and #2 before guest ACKs anything -> BOTH must be full (never delta before base is applied)
  await h.pushTo('g1', [10, 20, 30, 40]);
  await h.pushTo('g1', [11, 20, 35, 40]);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(
    h.sent.map((p) => ({ isFull: p.isFull, baseId: p.baseId, nextBaseId: p.nextBaseId })),
    [
      { isFull: true, baseId: 0, nextBaseId: 1 },
      { isFull: true, baseId: 0, nextBaseId: 2 },
    ],
  );

  // Stale ACK for superseded baseId=1 must be ignored; next push stays full until latest baseId is ACKed
  h.receiveAck('g1', 'sync-base-ack:1');
  await h.pushTo('g1', [11, 21, 35, 40]);
  assert.equal(h.sent[2]?.isFull, true);
  assert.equal(h.sent[2]?.baseId, 0);
  assert.equal(h.sent[2]?.nextBaseId, 3);

  // Guest confirms baseId=3 -> Push #4 sends XOR delta referencing baseId=3
  h.receiveAck('g1', 'sync-base-ack:3');
  await h.pushTo('g1', [11, 21, 35 ^ 7, 40 ^ 3]);
  assert.equal(h.sent[3]?.isFull, false);
  assert.equal(h.sent[3]?.baseId, 3);
  assert.equal(h.sent[3]?.nextBaseId, 4);
  assert.deepEqual([...(h.sent[3]?.bytes ?? [])], [0, 0, 7, 3]);

  // Push #5 arrives before guest ACKs baseId=4 -> must fall back to FULL so no delta races against base 3/4
  await h.pushTo('g1', [99, 88, 77, 66]);
  assert.equal(h.sent[4]?.isFull, true);
  assert.equal(h.sent[4]?.baseId, 0);
  assert.equal(h.sent[4]?.nextBaseId, 5);
});

test('older guest that never sends sync-base-ack always receives full states', async () => {
  const h = deltaHostHarness();
  await h.pushTo('legacy', [1, 2, 3, 4]);
  await h.pushTo('legacy', [1, 2, 3, 5]);
  await h.pushTo('legacy', [1, 2, 3, 6]);
  assert.equal(h.sent.length, 3);
  for (const [i, payload] of h.sent.entries()) {
    assert.equal(payload.isFull, true, `push ${i + 1} to older tab must be full`);
    assert.equal(payload.baseId, 0);
  }
});

test('CSS transition correction retains _matchHadConfirmedDesync and retries until delivered', async () => {
  const dispatchSrc = sliceBetween('  const _dispatchScheduledSyncs =', '  // A direct request');
  const results: Array<string[] | null> = [null, ['guest'], []];
  const reasons: Array<string | undefined> = [];
  const forgotten: number[] = [];
  const context = vm.createContext({
    Promise,
    Set,
    Map,
    results,
    reasons,
    forgotten,
  });
  vm.runInContext(
    `
    const _playerSlot = 0, _pushingSyncState = false, _frameNum = 2500, _syncQueueEpoch = 1;
    const SYNC_COORD_TIMEOUT_MS = 3000;
    const _syncQueueGen = {}, _peerPhantom = {}, _followUpWatches = new Map(), _directAnswerNewest = new Map();
    const _guestSyncBases = new Map();
    const socket = null, _syncLog = () => {}, _armScheduledSyncClock = () => {};
    const _peers = { guest: { slot: 1, syncDc: { readyState: 'open' } } };
    const window = {
      KNCore: { syncFollowUp: { followUpIsUnneeded: () => false } },
      KNDesync: { forgetFrom: (f) => forgotten.push(f) },
    };
    let now = 1000, _matchHadConfirmedDesync = true;
    const performance = { now: () => now };
    let _scheduledSyncRequests = [
      { targetSid: 'guest', targetFrame: 2500, deadlineAt: 4000, reason: 'css-transition-resync' },
    ];
    const pushSyncState = (_sid, _proactive, options) => {
      reasons.push(options.reason);
      return Promise.resolve(results.shift());
    };
    ${dispatchSrc}
    const step = async () => {
      _dispatchScheduledSyncs(() => true);
      await Promise.resolve();
      await Promise.resolve();
      return {
        desyncFlag: _matchHadConfirmedDesync,
        queued: _scheduledSyncRequests.map((r) => ({ sid: r.targetSid, reason: r.reason, followUp: r.followUp })),
      };
    };
    `,
    context,
  );
  const step: () => Promise<{
    desyncFlag: boolean;
    queued: Array<{ sid: string; reason?: string; followUp?: number }>;
  }> = vm.runInContext('step', context);

  // Attempt 1 refused during replay (returns null) -> flag stays true, entry re-queued with css reason
  const afterRefused = await step();
  assert.equal(afterRefused.desyncFlag, true);
  assert.equal(afterRefused.queued.length, 1);
  assert.equal(afterRefused.queued[0]?.reason, 'css-transition-resync');
  assert.equal(afterRefused.queued[0]?.followUp, 1);

  // Attempt 2 invalidated before handoff (returns ['guest']) -> flag stays true, entry re-queued
  const afterSkipped = await step();
  assert.equal(afterSkipped.desyncFlag, true);
  assert.equal(afterSkipped.queued.length, 1);
  assert.equal(afterSkipped.queued[0]?.reason, 'css-transition-resync');
  assert.equal(afterSkipped.queued[0]?.followUp, 2);
  assert.equal(forgotten.length, 0);

  // Attempt 3 succeeds (returns []) -> flag clears and KNDesync.forgetFrom runs
  const afterSuccess = await step();
  assert.equal(afterSuccess.desyncFlag, false);
  assert.equal(afterSuccess.queued.length, 0);
  assert.deepEqual(forgotten, [2500]);
  assert.deepEqual(reasons, ['css-transition-resync', 'css-transition-resync', 'css-transition-resync']);
});
