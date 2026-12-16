import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluatePathGuards } from '../../scripts/check-path-guards.ts';
import { evaluateUserAgent } from '../../scripts/query-browser-floor-telemetry.ts';

const FLOOR = { chromeMin: 140, edgeMin: 140, firefoxMin: 145, safariMin: '18.4' };

test('G10 browser floor parser classifies floor and below-floor browsers accurately', () => {
  assert.equal(evaluateUserAgent('Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36', FLOOR).meetsFloor, true);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Chrome/139.0.0.0 Safari/537.36', FLOOR).meetsFloor, false);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Edg/140.0.0.0 Safari/537.36', FLOOR).meetsFloor, true);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Edg/138.0.0.0 Safari/537.36', FLOOR).meetsFloor, false);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Gecko/20100101 Firefox/145.0', FLOOR).meetsFloor, true);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Gecko/20100101 Firefox/144.0', FLOOR).meetsFloor, false);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Version/18.4 Safari/605.1.15', FLOOR).meetsFloor, true);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Version/19.0 Safari/605.1.15', FLOOR).meetsFloor, true);
  assert.equal(evaluateUserAgent('Mozilla/5.0 Version/18.3 Safari/605.1.15', FLOOR).meetsFloor, false);
});

test('K2 governance checks exit 0 on current repository state', () => {
  for (const script of [
    'scripts/check-governance.ts',
    'scripts/check-design-matrix.ts',
    'scripts/check-import-boundaries.ts',
    'scripts/check-portable-sql.ts',
    'scripts/check-instructions-sync.ts',
    'scripts/check-scheduled-jobs.ts',
  ]) {
    const out = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    assert.ok(out.includes('passed') || out.includes('design-matrix'));
  }
});

test('K3 path guard negative controls fail red on forbidden edits and pass on allowed ones', () => {
  // 1. Encore path blocked until activePhase === 'complete' (docs/encore.md allowed)
  const encoreBlocked = evaluatePathGuards({
    diff: [{ status: 'A', path: 'web/encore/queue.ts' }],
    labels: new Set(),
    activePhase: '0',
    g1ToG5Passed: false,
  });
  assert.equal(encoreBlocked.errors.length, 1);
  assert.match(encoreBlocked.errors[0] ?? '', /Encore path/);

  const encoreDocAllowed = evaluatePathGuards({
    diff: [{ status: 'M', path: 'docs/encore.md' }],
    labels: new Set(),
    activePhase: '0',
    g1ToG5Passed: false,
  });
  assert.equal(encoreDocAllowed.errors.length, 0);

  // 2. Frozen v1 monolith requires `v1-fix` label
  const v1Blocked = evaluatePathGuards({
    diff: [{ status: 'M', path: 'web/static/netplay-rollback.js' }],
    labels: new Set(),
    activePhase: '1A',
    g1ToG5Passed: false,
  });
  assert.equal(v1Blocked.errors.length, 1);
  assert.equal(v1Blocked.netplayTouched, true);

  const v1Allowed = evaluatePathGuards({
    diff: [{ status: 'M', path: 'web/static/netplay-rollback.js' }],
    labels: new Set(['v1-fix']),
    activePhase: '1A',
    g1ToG5Passed: false,
  });
  assert.equal(v1Allowed.errors.length, 0);

  // 3. Deleting EmulatorJS blocked until G1-G5 pass
  const ejsBlocked = evaluatePathGuards({
    diff: [{ status: 'D', path: 'web/static/ejs/emulator.min.js' }],
    labels: new Set(),
    activePhase: '1A',
    g1ToG5Passed: false,
  });
  assert.equal(ejsBlocked.errors.length, 1);
  assert.match(ejsBlocked.errors[0] ?? '', /EmulatorJS/);

  // 4. Current working tree passes CLI path guards cleanly
  const scratch = mkdtempSync(join(tmpdir(), 'kn-k3-'));
  try {
    const outFile = join(scratch, 'gh-out.txt');
    writeFileSync(outFile, '');
    const out = execFileSync(process.execPath, ['scripts/check-path-guards.ts', '--github-output', outFile], {
      encoding: 'utf8',
    });
    assert.match(out, /Path guards check passed/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('Workspace agent rules, deploy skill, and domain-named test filenames stay intact', () => {
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const content = readFileSync(file, 'utf8');
    assert.ok(content.includes('KN_REQUIRE_CORE=1 npm run build'), `${file} missing KN_REQUIRE_CORE=1 guard`);
    assert.ok(content.includes('.agents/skills/deploy-v2-worker/SKILL.md'), `${file} missing deploy skill ref`);
  }
  const skill = readFileSync('.agents/skills/deploy-v2-worker/SKILL.md', 'utf8');
  assert.ok(skill.includes('name: deploy-v2-worker'));
  assert.ok(skill.includes('--status success'));
  assert.ok(skill.includes('KN_REQUIRE_CORE=1 npm run build'));
  for (const dir of ['tests/ts', 'tests/worker', 'tests/core']) {
    for (const name of readdirSync(dir)) {
      assert.equal(/(?:^|-)pr\d+[a-z0-9]*-/i.test(name), false, `PR-numbered test filename forbidden: ${dir}/${name}`);
    }
  }
});
