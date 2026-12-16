import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runG8AudioRingSimulation } from './v2-sab-audio-ring-sim.mjs';

/**
 * K4 Seeded Negative-Control Mutant for Gate G8 & Contract C-AUDIO-SPSC-SAB:
 * Proves the G8 SAB audio ring verifier turns RED when:
 *   1. An underrun is injected (underruns > 0)
 *   2. An overrun is injected (overruns > 0)
 *   3. Replay audio suppression is disabled (replayWritesAccepted > 0 / overruns > 0)
 */
export function runG8MutantCheck() {
  const clean = runG8AudioRingSimulation({ totalFrames: 3600 });
  assert.equal(clean.ok, true, `Clean G8 baseline must pass, got: ${JSON.stringify(clean)}`);
  assert.equal(clean.underruns, 0);
  assert.equal(clean.overruns, 0);

  const underrunMutant = runG8AudioRingSimulation({ totalFrames: 3600, injectUnderrun: true });
  assert.equal(underrunMutant.ok, false, 'K4 FAILURE: injected audio underrun was NOT caught by G8 verifier');
  assert.ok(underrunMutant.underruns > 0, `Expected underruns > 0, got ${underrunMutant.underruns}`);

  const overrunMutant = runG8AudioRingSimulation({ totalFrames: 3600, injectOverrun: true });
  assert.equal(overrunMutant.ok, false, 'K4 FAILURE: injected audio overrun was NOT caught by G8 verifier');
  assert.ok(overrunMutant.overruns > 0, `Expected overruns > 0, got ${overrunMutant.overruns}`);

  const replayLeakMutant = runG8AudioRingSimulation({ totalFrames: 3600, disableReplaySuppression: true });
  assert.equal(replayLeakMutant.ok, false, 'K4 FAILURE: disabled replay suppression was NOT caught by G8 verifier');
  assert.ok(replayLeakMutant.replayWritesAccepted > 0, 'Expected replay writes leak to be detected');

  return {
    underrunCount: underrunMutant.underruns,
    overrunCount: overrunMutant.overruns,
    replayLeakWrites: replayLeakMutant.replayWritesAccepted,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG8MutantCheck();
  console.log(
    `PASS [K4 G8 negative-control]: underrun mutant RED (underruns=${summary.underrunCount}); overrun mutant RED (overruns=${summary.overrunCount}); replay-suppression mutant RED (leakedFrames=${summary.replayLeakWrites}).`,
  );
}
