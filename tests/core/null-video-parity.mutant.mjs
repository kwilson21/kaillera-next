import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNullVideoParityCheck } from './null-video-parity-harness.mjs';

/**
 * K4 Seeded Negative-Control Mutant for Gate G4 & Contract C-CORE-ABI:
 * Proves the G4 null-video parity verifier turns RED (exits non-zero and detects
 * exact mismatch + page diff) when a single RDRAM byte or confirmed hash is perturbed.
 */
export function runG4MutantCheck() {
  const clean = runNullVideoParityCheck({ frames: 1200, skipNativeLibBuild: true });
  assert.equal(clean.ok, true, `Clean G4 baseline must pass, got: ${JSON.stringify(clean)}`);
  assert.equal(clean.mismatches, 0, 'Clean G4 baseline must have 0 mismatches');

  const rdramMutant = runNullVideoParityCheck({
    frames: 1200,
    perturbRdram: true,
    skipNativeLibBuild: true,
  });
  assert.equal(rdramMutant.ok, false, 'K4 FAILURE: 1-byte RDRAM perturbation was NOT caught by G4 verifier');
  assert.notEqual(rdramMutant.exitCode, 0, 'K4 FAILURE: 1-byte RDRAM mutant must exit non-zero');
  assert.ok(rdramMutant.mismatches >= 1, 'Expected at least 1 hash mismatch on 1-byte RDRAM mutant');
  assert.equal(rdramMutant.firstDiffPage, 42, 'Expected 4 KiB page-hash detector to pinpoint page 42');
  assert.match(rdramMutant.stderr, /G4_MISMATCH frame=600/);

  const hashMutant = runNullVideoParityCheck({
    frames: 1200,
    perturbHash: true,
    skipNativeLibBuild: true,
  });
  assert.equal(hashMutant.ok, false, 'K4 FAILURE: 1-bit confirmed hash perturbation was NOT caught by G4 verifier');
  assert.notEqual(hashMutant.exitCode, 0, 'K4 FAILURE: 1-bit hash mutant must exit non-zero');
  assert.ok(hashMutant.mismatches >= 1, 'Expected at least 1 hash mismatch on hash mutant');
  assert.match(hashMutant.stderr, /G4_MISMATCH frame=600/);

  return {
    cleanMismatches: clean.mismatches,
    rdramMutantMismatches: rdramMutant.mismatches,
    rdramMutantDiffPage: rdramMutant.firstDiffPage,
    hashMutantMismatches: hashMutant.mismatches,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG4MutantCheck();
  console.log(
    `PASS [K4 G4 negative-control]: clean=${summary.cleanMismatches} mismatches; RDRAM 1-byte mutant RED (mismatches=${summary.rdramMutantMismatches}, diffPage=${summary.rdramMutantDiffPage}); hash 1-bit mutant RED (mismatches=${summary.hashMutantMismatches}).`,
  );
}
