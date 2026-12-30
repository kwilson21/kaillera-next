import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeTabuOscillations,
  evaluateMonotonePromotion,
  findUntestedNewV2Modules,
  type PromotionSnapshot,
  type RecentCommitRecord,
} from '../../scripts/check-agentic-promotion.ts';
import { collectV2Metrics } from '../../scripts/emit-v2-metrics.ts';
import { buildImpactGraph } from '../../scripts/impact-rules.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const CLEAN_INVARIANTS = {
  mismatches: 0,
  mutantsGreen: 0,
  governanceErrors: 0,
  boundaryViolations: 0,
  locViolations: 0,
};

test('epsilon-dominance blocks VGP latency-vs-curve ping-pong regression (#809 -> #810 pattern)', () => {
  const baseline = {
    hardInvariants: CLEAN_INVARIANTS,
    metrics: { vgpLatencyMs: 8.5, vgpCurveError: 0.01, dstRuntimeMs: 2800 },
  };
  const regressed = {
    hardInvariants: CLEAN_INVARIANTS,
    metrics: { vgpLatencyMs: 4.2, vgpCurveError: 0.14, dstRuntimeMs: 2790 },
  };
  const rejected = evaluateMonotonePromotion(baseline, regressed);
  assert.equal(rejected.approved, false);
  assert.equal(rejected.regressions.length, 1);
  assert.match(rejected.regressions[0] ?? '', /vgpCurveError/);

  const improved = {
    hardInvariants: CLEAN_INVARIANTS,
    metrics: { vgpLatencyMs: 4.2, vgpCurveError: 0.012, dstRuntimeMs: 2900 },
  };
  const approved = evaluateMonotonePromotion(baseline, improved);
  assert.equal(approved.approved, true);
});

test('tabu guard flags recently reverted or burst-churned v2 files unless paired with regression tests', () => {
  const now = 1_700_000_000;
  const commits: RecentCommitRecord[] = [
    {
      sha: 'd168a53f',
      timestampSec: now - 3600,
      subject: 'fix(v2): restore floating-origin VGP stick curve',
      files: ['web/ui/virtual-gamepad/vgp-stick.ts'],
    },
    {
      sha: 'aaa11111',
      timestampSec: now - 1000,
      subject: 'fix(v2): pacing tweak 1',
      files: ['web/netcode/symmetric-ggpo.ts'],
    },
    {
      sha: 'bbb22222',
      timestampSec: now - 2000,
      subject: 'fix(v2): pacing tweak 2',
      files: ['web/netcode/symmetric-ggpo.ts'],
    },
    {
      sha: 'ccc33333',
      timestampSec: now - 3000,
      subject: 'fix(v2): pacing tweak 3',
      files: ['web/netcode/symmetric-ggpo.ts'],
    },
  ];

  const flagged = analyzeTabuOscillations(
    ['web/ui/virtual-gamepad/vgp-stick.ts', 'web/netcode/symmetric-ggpo.ts'],
    commits,
  );
  assert.equal(flagged.length, 2);

  const clearedByTest = analyzeTabuOscillations(
    [
      'web/ui/virtual-gamepad/vgp-stick.ts',
      'tests/ts/v2-vgp-core.test.ts',
      'web/netcode/symmetric-ggpo.ts',
      'tests/ts/v2-symmetric-ggpo-pacing.test.ts',
    ],
    commits,
  );
  assert.equal(clearedByTest.length, 0);

  const overridden = analyzeTabuOscillations(['web/ui/virtual-gamepad/vgp-stick.ts'], commits, {
    overrideReason: 'hotfix for input stall',
  });
  assert.equal(overridden.length, 0);
});

test('collectV2Metrics emits deterministic clean invariants matching the committed baseline', () => {
  const current = collectV2Metrics(ROOT);
  assert.equal(current.hardInvariants.mismatches, 0);
  assert.equal(current.hardInvariants.mutantsGreen, 0);
  assert.equal(current.hardInvariants.boundaryViolations, 0);
  assert.equal(current.hardInvariants.locViolations, 0);
  assert.ok((current.metrics.bandwidthSavingsPct ?? 0) >= 70);
  assert.ok((current.metrics.vgpCurveError ?? 1) < 0.02);

  const baseline: PromotionSnapshot = JSON.parse(readFileSync(resolve(ROOT, 'tests/v2-metrics-baseline.json'), 'utf8'));
  const promo = evaluateMonotonePromotion(baseline, current);
  assert.equal(promo.approved, true, `baseline comparison failed: ${promo.regressions.join('; ')}`);
});

test('zero-orphan gate flags untested new V2 modules and ignores type-only files', () => {
  const graph = buildImpactGraph({ rootDir: ROOT });
  const violations = findUntestedNewV2Modules(
    ['web/netcode/untested-orphan.ts', 'web/transport/dual-path.ts', 'web/netcode/foo-types.ts'],
    graph,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.file, 'web/netcode/untested-orphan.ts');
});

test('tabu guard uses ImpactGraph reachability to recognize paired regression tests', () => {
  const now = 1_700_000_000;
  const target = 'web/play/auto-delay.ts';
  const commits: RecentCommitRecord[] = [
    { sha: 'a1', timestampSec: now - 1000, subject: 'fix(v2): delay 1', files: [target] },
    { sha: 'a2', timestampSec: now - 2000, subject: 'fix(v2): delay 2', files: [target] },
    { sha: 'a3', timestampSec: now - 3000, subject: 'fix(v2): delay 3', files: [target] },
  ];
  const graph = buildImpactGraph({ rootDir: ROOT });

  const unrelated = analyzeTabuOscillations([target, 'tests/ts/v2-mfas-staging.test.ts'], commits, { graph });
  assert.equal(unrelated.length, 1);
  assert.equal(unrelated[0]?.file, target);

  const paired = analyzeTabuOscillations([target, 'tests/ts/v2-control-loops.test.ts'], commits, { graph });
  assert.equal(paired.length, 0);
});

test('evaluateMonotonePromotion fails closed on missing candidate metrics, NaN values, and non-test filenames', () => {
  const baseline: PromotionSnapshot = {
    hardInvariants: CLEAN_INVARIANTS,
    metrics: { vgpCurveError: 0.0, bandwidthSavingsPct: 85 },
  };
  const missingCand: PromotionSnapshot = {
    hardInvariants: CLEAN_INVARIANTS,
    metrics: { bandwidthSavingsPct: 85 },
  };
  const missingRes = evaluateMonotonePromotion(baseline, missingCand);
  assert.equal(missingRes.approved, false);
  assert.match(missingRes.regressions[0] ?? '', /vgpCurveError/);

  const nanRes = evaluateMonotonePromotion(baseline, {
    hardInvariants: { ...CLEAN_INVARIANTS, governanceErrors: Number.NaN },
    metrics: { vgpCurveError: Number.NaN, bandwidthSavingsPct: 85 },
  });
  assert.equal(nanRes.approved, false);
  assert.ok(nanRes.hardFailures.length >= 2);

  // Non-test helper under tests/ must NOT satisfy Tabu regression test pairing.
  const now = 1_700_000_000;
  const commits: RecentCommitRecord[] = [
    { sha: 'r1', timestampSec: now - 100, subject: 'revert: old worker change', files: ['web/workers/foo.ts'] },
  ];
  assert.equal(analyzeTabuOscillations(['web/workers/foo.ts', 'tests/worker/helper.ts'], commits).length, 1);
  assert.equal(analyzeTabuOscillations(['web/workers/foo.ts', 'tests/worker/foo-bar.ts'], commits).length, 1);

  // Also ensure emit-v2-metrics.ts stays paired with its governance assertions in this suite.
  const metrics = collectV2Metrics(ROOT);
  assert.equal(metrics.hardInvariants.governanceErrors, 0);
});
