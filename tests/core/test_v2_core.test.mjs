import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('C11 v2 core compiles cleanly (-std=c11 -Wall -Wextra -Werror) and passes parity + K4 mutant', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-core-v2-'));
  const bin = join(dir, 'test_v2_core_native');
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
        resolve(ROOT, 'core/kn_neural_predictor.c'),
        resolve(ROOT, 'core/kn_page_hash.c'),
        resolve(ROOT, 'core/kn_telemetry_watch.c'),
        resolve(ROOT, 'core/kn_host.c'),
        resolve(ROOT, 'core/kn_host_null_video.c'),
        resolve(ROOT, 'tests/core/test_v2_core_native.c'),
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
    'tests/core/test_null_video_build.mjs',
    'tests/core/g4-null-video-parity.mutant.mjs',
    'tests/core/g5-rollback-visual.mutant.mjs',
    'tests/browser/g1-offscreen-render.mutant.mjs',
    'tests/browser/g8-audio-ring.mjs',
    'tests/browser/g8-audio-ring.mutant.mjs',
    'tests/browser/g11-capture-stream.mutant.mjs',
  ];
  for (const rel of scripts) {
    const out = execFileSync(process.execPath, [resolve(ROOT, rel)], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.match(out, /PASS/, `Expected PASS from ${rel}, got: ${out}`);
  }
});
