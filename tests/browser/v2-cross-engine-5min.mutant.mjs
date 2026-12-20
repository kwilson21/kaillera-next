/**
 * K4 Negative-Control Mutant for Cross-Engine Active-Combat Determinism (`v2-cross-engine-5min.mjs`).
 *
 * Strictly fail-closed per K4:
 *   1. Validates `KN_ROM` and `core/dist/{kn_core_webgl2,kn_core_null_video_real}.{mjs,wasm}` up front
 *      so a missing ROM or core build never masquerades as a mutant failure.
 *   2. Invokes `tests/browser/v2-cross-engine-5min.mjs` under BOTH planted-bug mutants:
 *        - `rdram-drift` (1-byte RDRAM perturbation on WebKit mid-combat)
 *        - `late-join-skip-tag` (corrupted tag_count on Firefox late-join snapshot install)
 *      and asserts each turns RED with explicit mismatch / snapshot diagnostics.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { failClosed, loadCoreDist, loadRomBytes, ROOT } from './lib-gate-common.mjs';

await loadRomBytes();
loadCoreDist('webgl2');
loadCoreDist('null_video');

const target = resolve(ROOT, 'tests/browser/v2-cross-engine-5min.mjs');
const frames = process.env.KN_5MIN_FRAMES ?? '3000';

const MUTANTS = [
  {
    name: 'rdram-drift',
    expectedPattern:
      /Cross-engine determinism failed: [1-9]\d* RDRAM checkpoint mismatches \(first at frame \d+; [^\r\n]+\)/,
  },
  {
    name: 'late-join-skip-tag',
    expectedPattern: /kn_host_rb_install_snapshot failed: -2/,
  },
];

const results = [];
for (const mutant of MUTANTS) {
  const res = spawnSync(process.execPath, [target], {
    cwd: ROOT,
    env: {
      ...process.env,
      KN_5MIN_FRAMES: frames,
      KN_CROSS_ENGINE_MUTANT: mutant.name,
    },
    encoding: 'utf8',
  });

  if (res.status === 0) {
    failClosed(
      `v2-cross-engine-5min.mutant PASSED under KN_CROSS_ENGINE_MUTANT=${mutant.name} instead of failing red!`,
    );
  }

  const combinedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (/Failed to launch required browser|Missing required|ENOENT|ERR_MODULE_NOT_FOUND/i.test(combinedOutput)) {
    failClosed(
      `Mutant ${mutant.name} failed due to environment/launch error instead of expected diagnostic:\n${combinedOutput}`,
    );
  }
  if (!mutant.expectedPattern.test(combinedOutput)) {
    failClosed(
      `Mutant ${mutant.name} exited non-zero (${res.status}) without expected diagnostic (${mutant.expectedPattern}):\n${combinedOutput}`,
    );
  }
  const match = mutant.expectedPattern.exec(combinedOutput);
  results.push({
    name: mutant.name,
    exitStatus: res.status,
    diagnostic: match ? match[0] : '',
  });
}

console.log(
  JSON.stringify(
    {
      ok: true,
      framesTested: Number(frames),
      mutants: results,
    },
    null,
    2,
  ),
);
