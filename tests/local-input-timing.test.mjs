import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalInputTiming } from './local-input-timing.mjs';

test('matches scripted edge timestamps with the first forward write at the negotiated delay', () => {
  const clock = [150, 400, 800][Symbol.iterator]();
  const probe = createLocalInputTiming(1, () => clock.next().value);
  probe.observe(10, 1);
  probe.observe(11, 1);
  probe.observe(12, 0);
  probe.observe(20, 1);
  probe.observe(21, 0);
  probe.observe(40, 1);
  const log = [
    '1\t195\tf=14\tREPLAY-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '2\t200\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L0@10[1,0,0]',
    '3\t202\tf=15\tNORMAL-INPUT-TR f=15 apply=10 L1@10[1,0,0]',
    '4\t210\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[0,0,0]',
    '5\t216\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '6\t222\tf=14\tNORMAL-INPUT-TR f=14 apply=10 L1@10[1,0,0]',
    '7\t480\tf=24\tNORMAL-INPUT-TR f=24 apply=20 L1@20[3,0,0]',
  ].join('\n');
  assert.deepEqual(probe.summarize(log, 4), { samples: 2, unmatched: 1, censored: 0, p50Ms: 66, p95Ms: 80 });
});

test('counts unobserved writes before the snapshot separately from edges due at or after it', () => {
  const probe = createLocalInputTiming(0, () => 100);
  for (const key of [10, 20, 21, 23]) {
    probe.observe(key, false);
    probe.observe(key, true);
  }
  const log = [
    '1\t160\tf=12\tNORMAL-INPUT-TR f=12 apply=10 L0@10[1,0,0]',
    '2\t200\tf=23\tNORMAL-INPUT-TR f=23 apply=21 L0@21[1,0,0]',
  ].join('\n');
  assert.deepEqual(probe.summarize(log, 2, 23), { samples: 1, unmatched: 1, censored: 2, p50Ms: 60, p95Ms: 60 });
});

test('counts a newly pressed button while another is held and requires all simultaneous press bits', () => {
  const clock = [10, 20, 40][Symbol.iterator]();
  const probe = createLocalInputTiming(0, () => clock.next().value);
  probe.observe(3, 2);
  probe.observe(4, 6);
  probe.observe(5, 2);
  probe.observe(6, 2);
  probe.observe(7, 194);
  const log = [
    '1\t20\tf=4\tNORMAL-INPUT-TR f=4 apply=3 L0@3[2,0,0]',
    '2\t45\tf=5\tNORMAL-INPUT-TR f=5 apply=4 L0@4[2,0,0]',
    '3\t50\tf=5\tNORMAL-INPUT-TR f=5 apply=4 L0@4[6,0,0]',
    '4\t75\tf=8\tNORMAL-INPUT-TR f=8 apply=7 L0@7[66,0,0]',
  ];
  assert.deepEqual(probe.summarize(log.join('\n'), 1), { samples: 2, unmatched: 1, censored: 0, p50Ms: 10, p95Ms: 30 });
  log.push('5\t80\tf=8\tNORMAL-INPUT-TR f=8 apply=7 L0@7[194,0,0]');
  assert.deepEqual(probe.summarize(log.join('\n'), 1), { samples: 3, unmatched: 0, censored: 0, p50Ms: 30, p95Ms: 40 });
});
