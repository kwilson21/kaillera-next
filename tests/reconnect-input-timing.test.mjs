import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readReconnectInputTiming } from './reconnect-input-timing.mjs';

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
