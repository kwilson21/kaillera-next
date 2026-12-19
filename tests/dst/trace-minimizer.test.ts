import assert from 'node:assert/strict';
import test from 'node:test';
import { minimizeFailingTrace } from './trace-minimizer.ts';

interface TraceStep {
  readonly kind: 'hold' | 'nudge' | 'spike' | 'ooo' | 'seal' | 'skip_tag';
  readonly value: number;
}

const keyOf = (s: TraceStep): string => `${s.kind}:${s.value}`;

test('trace minimizer shrinks boundary and multi-event traces with fewer oracle calls than plain ddmin', () => {
  // 1. Pair of boundary events separated by 124 idle frames
  const pairTrace: TraceStep[] = Array.from({ length: 128 }, () => ({ kind: 'hold', value: 0 }));
  pairTrace[1] = { kind: 'nudge', value: 1 };
  pairTrace[126] = { kind: 'nudge', value: -1 };
  const pairOracle = (t: readonly TraceStep[]): boolean => {
    const a = t.findIndex((s) => s.kind === 'nudge' && s.value === 1);
    return a >= 0 && t.slice(a + 1).some((s) => s.kind === 'nudge' && s.value === -1);
  };

  const plainPair = minimizeFailingTrace(pairTrace, pairOracle, keyOf, {
    skipEqualChunks: false,
    cacheTestedTraces: false,
  });
  const optPair = minimizeFailingTrace(pairTrace, pairOracle, keyOf);
  assert.equal(optPair.minimized.length, 2);
  assert.equal(plainPair.minimized.length, 2);
  assert.equal(pairOracle(optPair.minimized), true);
  assert.ok(
    optPair.oracleCalls < plainPair.oracleCalls,
    `Expected fewer calls than plain ddmin (${optPair.oracleCalls} vs ${plainPair.oracleCalls})`,
  );

  // 2. Min-gap trace requiring >= 31 idle frames between events (where equal-chunk pruning shines)
  const gapTrace: TraceStep[] = Array.from({ length: 128 }, () => ({ kind: 'hold', value: 0 }));
  gapTrace[10] = { kind: 'nudge', value: 1 };
  gapTrace[120] = { kind: 'nudge', value: -1 };
  const gapOracle = (t: readonly TraceStep[]): boolean => {
    const a = t.findIndex((s) => s.kind === 'nudge' && s.value === 1);
    const b = a >= 0 ? t.findIndex((s, i) => i > a && s.kind === 'nudge' && s.value === -1) : -1;
    return b - a >= 32;
  };

  const plainGap = minimizeFailingTrace(gapTrace, gapOracle, keyOf, {
    skipEqualChunks: false,
    cacheTestedTraces: false,
  });
  const optGap = minimizeFailingTrace(gapTrace, gapOracle, keyOf);
  assert.equal(optGap.minimized.length, 33);
  assert.equal(plainGap.minimized.length, 33);
  assert.equal(gapOracle(optGap.minimized), true);
  assert.ok(optGap.skippedEqualChunks > 0, 'Expected equal-chunk pruning to skip duplicate idle chunks');
  assert.ok(
    optGap.oracleCalls < plainGap.oracleCalls * 0.4,
    `Expected >60% fewer calls on min-gap trace (${optGap.oracleCalls} vs ${plainGap.oracleCalls})`,
  );
});

test('trace minimizer preserves soundness on non-monotonic prefix-sensitive oracle and handles edge cases', () => {
  // Exact prefix [a, b] fails even though [a, b, c] fails too — must shrink to [a, b], never skip prefix!
  const nonMono: TraceStep[] = [
    { kind: 'ooo', value: 1 },
    { kind: 'ooo', value: 2 },
    { kind: 'hold', value: 0 },
    { kind: 'ooo', value: 3 },
  ];
  const prefixOracle = (t: readonly TraceStep[]): boolean =>
    t.length >= 2 && t[0]?.kind === 'ooo' && t[0].value === 1 && t[1]?.kind === 'ooo' && t[1].value === 2;
  const res = minimizeFailingTrace(nonMono, prefixOracle, keyOf);
  assert.equal(res.minimized.length, 2);
  assert.equal(prefixOracle(res.minimized), true);

  // Single-element trace returns itself without extra calls
  const single = minimizeFailingTrace([{ kind: 'skip_tag', value: 1 }], (t) => t.length === 1, keyOf);
  assert.equal(single.minimized.length, 1);
  assert.equal(single.oracleCalls, 1);

  // Passing initial trace throws explicitly
  assert.throws(() => minimizeFailingTrace([{ kind: 'hold', value: 0 }], () => false, keyOf), /initially failing/);

  // Call cap stops cleanly while returning a verified failing trace
  const capped = minimizeFailingTrace(
    Array.from({ length: 64 }, (): TraceStep => ({ kind: 'hold', value: 0 })),
    (t) => t.length >= 16,
    keyOf,
    { maxOracleCalls: 3 },
  );
  assert.equal(capped.hitCallCap, true);
  assert.equal(capped.oracleCalls, 3);
  assert.ok(capped.minimized.length >= 16);

  // maxOracleCalls === 1 stops immediately after checking the initial trace
  const capOne = minimizeFailingTrace(
    [
      { kind: 'hold', value: 0 },
      { kind: 'ooo', value: 1 },
    ],
    () => true,
    keyOf,
    {
      maxOracleCalls: 1,
    },
  );
  assert.equal(capOne.hitCallCap, true);
  assert.equal(capOne.oracleCalls, 1);
  assert.equal(capOne.minimized.length, 2);

  // Invalid maxOracleCalls values fail closed
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => minimizeFailingTrace([{ kind: 'hold', value: 0 }], () => true, keyOf, { maxOracleCalls: bad }),
      RangeError,
    );
  }

  // Empty failing trace returns [] without extra calls
  const empty = minimizeFailingTrace<TraceStep>([], (t) => t.length === 0, keyOf);
  assert.deepEqual(empty.minimized, []);
  assert.equal(empty.oracleCalls, 1);

  // Length-prefixed cache keys distinguish embedded NUL bytes: dropping [0..2] caches ['a','b\0c']=false,
  // and dropping [2..4] checks ['a\0b','c']=true (would collide under a bare `\0` delimiter).
  const nulTrace = ['a\0b', 'c', 'a', 'b\0c'];
  const nulOracle = (t: readonly string[]): boolean =>
    t.length === nulTrace.length || (t.length === 2 && t[0] === 'a\0b' && t[1] === 'c');
  const nulRes = minimizeFailingTrace(nulTrace, nulOracle, (s) => s, {
    skipEqualChunks: false,
    cacheTestedTraces: true,
  });
  assert.deepEqual(nulRes.minimized, ['a\0b', 'c']);

  // Exact-trace cache prevents re-evaluating duplicate candidates (dropping [0] vs [1] both yield ['x', 'y', 'z'])
  const cacheTrace = ['x', 'x', 'y', 'z'];
  const cacheCalls: string[] = [];
  const cacheRes = minimizeFailingTrace(
    cacheTrace,
    (t) => {
      cacheCalls.push(t.join(','));
      return t.length === cacheTrace.length || (t.length === 2 && t[0] === 'x' && t[1] === 'y');
    },
    (s) => s,
    { skipEqualChunks: false, cacheTestedTraces: true },
  );
  assert.ok(cacheRes.skippedCachedTraces > 0, `Expected skippedCachedTraces > 0, got ${cacheRes.skippedCachedTraces}`);
  assert.equal(cacheCalls.filter((c) => c === 'x,y,z').length, 1);

  // 1-minimality check: removing any single element from minimized trace stops failing
  const minOracle = (t: readonly TraceStep[]): boolean =>
    t.some((s) => s.kind === 'nudge' && s.value === 1) && t.some((s) => s.kind === 'nudge' && s.value === -1);
  const fullTrace: TraceStep[] = [
    { kind: 'hold', value: 0 },
    { kind: 'nudge', value: 1 },
    { kind: 'hold', value: 0 },
    { kind: 'nudge', value: -1 },
    { kind: 'hold', value: 0 },
  ];
  const minRes = minimizeFailingTrace(fullTrace, minOracle, keyOf);
  assert.equal(minOracle(minRes.minimized), true);
  for (let i = 0; i < minRes.minimized.length; i += 1) {
    const without = minRes.minimized.slice(0, i).concat(minRes.minimized.slice(i + 1));
    assert.equal(minOracle(without), false, `Trace was not 1-minimal after dropping index ${i}`);
  }
});
