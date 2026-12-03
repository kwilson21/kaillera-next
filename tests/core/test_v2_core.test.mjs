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
