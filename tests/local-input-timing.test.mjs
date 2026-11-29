import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalInputTiming } from './local-input-timing.mjs';

test('matches scripted edge timestamps with the first forward write at the negotiated delay', () => {
  const clock = [150, 400, 800][Symbol.iterator]();
  const probe = createLocalInputTiming(1, () => clock.next().value);
  probe.observe(10, true);
  probe.observe(11, true);
  probe.observe(12, false);
  probe.observe(20, true);
  probe.observe(21, false);
  probe.observe(40, true);
  const log = [
    '1\t195\tf=14\tREPLAY-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '2\t200\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L0@10[1,0,0]',
    '3\t202\tf=15\tNORMAL-INPUT-TR f=15 apply=10 L1@10[1,0,0]',
    '4\t210\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[0,0,0]',
    '5\t216\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '6\t222\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '7\t480\tf=24\tNORMAL-INPUT-TR f=24 apply=20 L1@20[3,0,0]',
  ].join('\n');
  assert.deepEqual(probe.summarize(log, 4), { samples: 2, unmatched: 1, p50Ms: 66, p95Ms: 80 });
});
