/**
 * K4 Negative-Control Mutant for Cross-Engine 5-Min Determinism (`v2-cross-engine-5min.mjs`).
 *
 * Strictly fail-closed per K4:
 *   1. Validates `KN_ROM` and `core/dist/kn_core_webgl2.{mjs,wasm}` up front so a missing ROM
 *      never masquerades as a mutant failure.
 *   2. Invokes `tests/browser/v2-cross-engine-5min.mjs` with `KN_CROSS_ENGINE_MUTANT=rdram-drift`
 *      and asserts the check turns RED (non-zero exit + mismatch diagnostic).
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { failClosed, loadCoreDist, loadRomBytes, ROOT } from './lib-gate-common.mjs';

await loadRomBytes();
loadCoreDist('webgl2');

const target = resolve(ROOT, 'tests/browser/v2-cross-engine-5min.mjs');
const frames = process.env.KN_5MIN_FRAMES ?? '600';
const res = spawnSync(process.execPath, [target], {
  cwd: ROOT,
  env: {
    ...process.env,
    KN_5MIN_FRAMES: frames,
    KN_CROSS_ENGINE_MUTANT: 'rdram-drift',
  },
  encoding: 'utf8',
});

if (res.status === 0) {
  failClosed('v2-cross-engine-5min.mutant PASSED under KN_CROSS_ENGINE_MUTANT=rdram-drift instead of failing red!');
}

const combinedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
if (/Failed to launch required browser|Missing required|ENOENT|ERR_MODULE_NOT_FOUND/i.test(combinedOutput)) {
  failClosed(`Mutant failed due to environment/launch error instead of determinism mismatch:\n${combinedOutput}`);
}
if (
  !/Cross-engine determinism failed: [1-9]\d* RDRAM checkpoint mismatches \(first at frame \d+\)/.test(combinedOutput)
) {
  failClosed(`Mutant exited non-zero (${res.status}) without determinism mismatch diagnostic:\n${combinedOutput}`);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      negativeControl: 'KN_CROSS_ENGINE_MUTANT=rdram-drift',
      mutantExitStatus: res.status,
      framesTested: Number(frames),
    },
    null,
    2,
  ),
);
