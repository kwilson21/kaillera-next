import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installReconnectHashAudit, readReconnectInputTiming } from './reconnect-input-timing.mjs';

test('uses the reopened player channel and measures every tick through first forward use', () => {
  const log = [
    '1\t10\tf=12\tINPUT-FIRST slot=1 f=12',
    '2\t100\tf=80\tPEER-RESET slot=1 reason=reconnect',
    '3\t101\tf=80\treconnect input sent slot=1 bytes=16',
    '4\t105\tf=80\tINPUT-FIRST slot=2 f=80',
    '5\t119\tf=80\tINPUT-FIRST slot=1 f=79',
  ].join('\n');
  const window = {
    NetplayRollback: { exportSyncLog: () => log },
    __knTickProfile: [
      { at: 91, path: 'normal' },
      { at: 103, path: 'stall' },
      { at: 117, path: 'stall' },
      { at: 125, path: 'normal' },
    ],
  };
  const run = () => vm.runInNewContext(`(${readReconnectInputTiming.toString()})()`, { window });
  const metrics = run();
  assert.equal(metrics.toFirstInputMs, 19);
  assert.equal(metrics.toFirstNormalMs, 25);
  assert.equal(metrics.stallTicks, 2);
  assert.equal(metrics.bootstrapPackets, 1);
  window.__knTickProfile.shift();
  assert.equal(run(), null);
});

test('retains only full, finalized reads strictly before the authoritative rewind target', () => {
  const hashes = Object.fromEntries(Array.from({ length: 10 }, (_, tag) => [tag, [tag + 1, 2, 3]]));
  hashes[4][1] = 0;
  const window = { __tp: { hashes }, __knHashLag: { lag: 3 } };
  vm.runInNewContext(`(${installReconnectHashAudit.toString()})()`, { window });
  window.__tp.captureReconnectRewind(8, 7);
  window.__tp.captureReconnectRewind(6, 9);
  hashes[5][0] = 0;
  assert.deepEqual(JSON.parse(JSON.stringify(window.__tp.reconnectRewinds)), [
    { from: 8, target: 7, lag: 3, finalized: { 5: [6, 2, 3] } },
  ]);
});
