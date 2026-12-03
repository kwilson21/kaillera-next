import assert from 'node:assert/strict';
import test from 'node:test';
import { runDstMatch } from './dst-harness.ts';

/**
 * K4 Seeded Negative-Control Mutant Verification:
 * Proves the DST harness actually turns RED when real netcode invariants break.
 */
test('K4 mutant #1: omitting applied_tag_frame seed on admission MUST fail DST red', () => {
  const res = runDstMatch(10004, 'late_join', { frames: 300, mutantSkipTagSeed: true });
  assert.equal(res.ok, false, 'Expected mutantSkipTagSeed to fail DST');
  assert.match(res.reason ?? '', /applied_tag_frame/);
});

test('K4 mutant #2: diverging sealFrame between surviving peers MUST fail DST red', () => {
  let caughtMismatch = false;
  for (let s = 10007; s < 10040; s += 1) {
    const res = runDstMatch(s, 'departed_slot_seal', { frames: 300, mutantCorruptSealFrame: true });
    if (!res.ok) {
      caughtMismatch = true;
      break;
    }
  }
  assert.equal(caughtMismatch, true, 'Expected corrupted sealFrame mutant to trigger divergence failure');
});
