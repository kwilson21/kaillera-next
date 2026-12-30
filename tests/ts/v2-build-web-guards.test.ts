import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

function runMustFail(scriptRel: string, args: readonly string[], env: NodeJS.ProcessEnv): void {
  let failed = false;
  try {
    execFileSync(process.execPath, [resolve(ROOT, scriptRel), ...args], {
      cwd: ROOT,
      env,
      stdio: 'pipe',
    });
  } catch {
    failed = true;
  }
  assert.equal(failed, true, `expected ${scriptRel} ${args.join(' ')} to fail`);
}

test('build-web.mjs and emit-v2-metrics.ts block symlink-ancestor directory creation and honor non-root RUNNER_TEMP', () => {
  const hostParent =
    existsSync('/var/tmp') && realpathSync('/var/tmp') !== realpathSync(tmpdir()) ? '/var/tmp' : tmpdir();
  const base = mkdtempSync(join(hostParent, 'kn-v2-guard-'));
  const outside = join(base, 'outside');
  const allowed = join(base, 'allowed');
  const escape = join(allowed, 'escape');
  try {
    mkdirSync(outside, { recursive: true });
    mkdirSync(allowed, { recursive: true });
    symlinkSync(outside, escape);
    const env = { ...process.env, RUNNER_TEMP: allowed };

    const outsideReal = realpathSync(outside);
    const posixTmpReal = process.platform !== 'win32' && existsSync('/tmp') ? realpathSync('/tmp') : null;
    if (outsideReal !== realpathSync(tmpdir()) && (!posixTmpReal || !outsideReal.startsWith(`${posixTmpReal}/`))) {
      // Symlink-ancestor escape must fail BEFORE mkdirSync creates any directory outside allowed roots.
      runMustFail('scripts/emit-v2-metrics.ts', ['--write', join(escape, 'created-m', 'sub', 'm.json')], env);
      assert.equal(existsSync(join(outside, 'created-m')), false);

      runMustFail('scripts/build-web.mjs', ['--metafile', join(escape, 'created-b', 'sub', 'meta.json')], env);
      assert.equal(existsSync(join(outside, 'created-b')), false);
    }

    // Filesystem root RUNNER_TEMP must be rejected for arbitrary outside paths.
    runMustFail('scripts/emit-v2-metrics.ts', ['--write', '/etc/kn-should-fail.json'], {
      ...process.env,
      RUNNER_TEMP: '/',
    });
    runMustFail('scripts/build-web.mjs', ['--metafile', '/etc/kn-should-fail.json'], {
      ...process.env,
      RUNNER_TEMP: '/',
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
