import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('C11 v2 core compiles cleanly (-std=c11 -Wall -Wextra -Werror) and passes parity + K4 mutant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-core-v2-'));
  const bin = join(dir, 'core-abi-native');
  try {
    execFileSync(
      'cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        resolve(ROOT, 'core/kn_rollback.c'),
        resolve(ROOT, 'core/kn_snapshot.c'),
        resolve(ROOT, 'core/kn_neural_predictor.c'),
        resolve(ROOT, 'core/kn_page_hash.c'),
        resolve(ROOT, 'core/kn_telemetry_watch.c'),
        resolve(ROOT, 'core/kn_host.c'),
        resolve(ROOT, 'core/kn_host_null_video.c'),
        resolve(ROOT, 'tests/core/core-abi-native.c'),
        '-o',
        bin,
      ],
      { stdio: 'pipe' },
    );

    const normalOut = execFileSync(bin, [], { encoding: 'utf8' });
    assert.match(normalOut, /passed \(mutant=false\)/);

    const mutantOut = execFileSync(bin, ['--mutant'], { encoding: 'utf8' });
    assert.match(mutantOut, /passed \(mutant=true\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C-HOST-AUDIO: kn_host.c buffers forward-step PCM, and rollback-replay PCM is counted but never buffered', () => {
  // kn_host.c registers its libretro audio callbacks only under -DKN_LIBRETRO_LINKED (the build the G4 parity harness
  // uses), so this is a second binary: the same -std=c11 -Wall -Wextra -Werror build against a fake libretro core.
  const dir = mkdtempSync(join(tmpdir(), 'kn-core-v2-audio-'));
  const bin = join(dir, 'host-audio-native');
  try {
    const compiled = spawnSync(
      'cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-DKN_LIBRETRO_LINKED=1',
        resolve(ROOT, 'core/kn_rollback.c'),
        resolve(ROOT, 'core/kn_snapshot.c'),
        resolve(ROOT, 'core/kn_neural_predictor.c'),
        resolve(ROOT, 'core/kn_page_hash.c'),
        resolve(ROOT, 'core/kn_telemetry_watch.c'),
        resolve(ROOT, 'core/kn_host.c'),
        resolve(ROOT, 'core/kn_wasm_bridge.c'),
        resolve(ROOT, 'tests/core/host-audio-native.c'),
        '-o',
        bin,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(
      compiled.status,
      0,
      `cc failed (status=${compiled.status}, signal=${compiled.signal}): ${compiled.stderr}`,
    );

    const run = spawnSync(bin, [], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(
      run.status,
      0,
      `host audio native test failed (status=${run.status}, signal=${run.signal}): ${run.stderr}${run.stdout}`,
    );
    assert.match(run.stdout, /host audio native verification passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C-PREDICTOR-DEFAULT-ON: neural predictor unit suite executes and passes', () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const out = execFileSync(process.execPath, ['--test', resolve(ROOT, 'tests/core/neural-predictor-default.test.ts')], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  assert.match(out, /pass 1/);
});

test('Phase 1A gate harnesses and K4 negative-control mutants execute and pass', () => {
  const scripts = [
    'tests/core/null-video-parity-harness.mjs',
    'tests/core/null-video-parity.mutant.mjs',
    'tests/core/rollback-framebuffer-parity.mutant.mjs',
    'tests/core/core-options.mutant.mjs',
    'tests/browser/v2-offscreen-render-frames.mutant.mjs',
    'tests/browser/v2-sab-audio-ring-sim.mjs',
    'tests/browser/v2-sab-audio-ring-sim.mutant.mjs',
    'tests/browser/v2-capture-stream-frames.mutant.mjs',
  ];
  for (const rel of scripts) {
    const out = execFileSync(process.execPath, [resolve(ROOT, rel)], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.match(out, /PASS/, `Expected PASS from ${rel}, got: ${out}`);
  }
});
