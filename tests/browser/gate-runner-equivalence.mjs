/**
 * Old-vs-new fail-closed equivalence for the three real-ROM gate runners that were migrated onto
 * `lib-gate-common.mjs` (v2-real-rom-rollback-visual-parity, v2-real-rom-null-video-parity-and-step-bench, v2-real-rom-cross-browser).
 *
 * Each runner is copied into a throw-away sandbox that mirrors the repo layout (`<sandbox>/tests/browser/*.mjs`,
 * `<sandbox>/node_modules` -> repo node_modules, an EMPTY `<sandbox>/core/dist`), so `ROOT` (derived from the module URL)
 * is the sandbox and the K4 inputs (ROM, core artifacts) are fully controlled: the result never depends on whether the
 * developer machine happens to have `core/dist` built. No browser is ever launched: every scenario must terminate in a
 * K4 FAIL-CLOSED exit before the Chromium launch.
 *
 *   node tests/browser/gate-runner-equivalence.mjs                       # NEW runners vs the fixture's `new` column
 *   node tests/browser/gate-runner-equivalence.mjs --old-dir <dir>       # OLD runners (copy of the pre-migration
 *                                                                          tests/browser/*.mjs) vs the `old` column
 *
 * The `old` column of tests/ts/fixtures/gate-runner-equivalence.json was recorded by running this script with
 * `--old-dir` on the pre-migration runners (see `provenance` in the fixture), so the equivalence stays re-runnable
 * without git history. Prints a JSON report; exit 0 only if every runner x scenario matched its column.
 */
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '../..');
const FIXTURE = resolve(REPO, 'tests/ts/fixtures/gate-runner-equivalence.json');
/** Wall-clock deadline for one runner process; a runner that outlives it is killed and reported as `timeout`. */
const RUNNER_DEADLINE_MS = 60_000;
const STALL_FETCH_TIMEOUT_SEC = 1;

const args = process.argv.slice(2);
const oldDirIdx = args.indexOf('--old-dir');
const oldDir = oldDirIdx === -1 ? null : resolve(args[oldDirIdx + 1] ?? '');
const column = oldDir === null ? 'new' : 'old';
const sourceDir = oldDir ?? HERE;

const NULL_VIDEO_RUNNER =
  oldDir === null ? 'v2-real-rom-null-video-parity-and-step-bench.mjs' : 'v2-real-rom-g4-g3.mjs';
const ROLLBACK_PARITY_RUNNER = oldDir === null ? 'v2-real-rom-rollback-visual-parity.mjs' : 'v2-real-rom-gates.mjs';
const RUNNERS = [ROLLBACK_PARITY_RUNNER, NULL_VIDEO_RUNNER, 'v2-real-rom-cross-browser.mjs'];

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'));

/** One scenario = env for the runner + which core/dist files exist in the sandbox + which runners it applies to. */
function buildScenarios(ctx) {
  return {
    'no-rom': { env: {}, core: [] },
    'rom-path-missing': { env: { KN_ROM: join(ctx.dir, 'does-not-exist.z64') }, core: [] },
    'rom-url-unreachable': { env: { KN_ROM_URL: 'http://127.0.0.1:9/rom.z64' }, core: [] },
    'rom-url-http-404': { env: { KN_ROM_URL: `${ctx.baseUrl}/missing` }, core: [] },
    'rom-url-stalled-body': {
      env: { KN_ROM_URL: `${ctx.baseUrl}/stall`, KN_ROM_FETCH_TIMEOUT_SEC: String(STALL_FETCH_TIMEOUT_SEC) },
      core: [],
    },
    'rom-ok-core-missing': { env: { KN_ROM: ctx.romPath }, core: [] },
    'rom-ok-nullvideo-missing': {
      env: { KN_ROM: ctx.romPath },
      core: ['kn_core_webgl2.mjs', 'kn_core_webgl2.wasm'],
      runners: [NULL_VIDEO_RUNNER],
    },
  };
}

function runRunner(sandbox, runner, env) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const cleanEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? sandbox, ...env };
    const child = spawn(process.execPath, [join(sandbox, 'tests/browser', runner)], {
      cwd: sandbox,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.on('data', (d) => (stdout += d));
    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      // Not detached: the runner stays in this script's process group, so the parent's group kill reaches it too.
      child.kill('SIGKILL');
    }, RUNNER_DEADLINE_MS);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolveRun({ exit: timedOut ? 'timeout' : code, stderr, stdout, elapsedMs: Date.now() - started });
    });
  });
}

/** stderr lines that are neither Node's own warnings nor blank: a clean K4 exit prints exactly one. */
function meaningfulStderr(stderr) {
  return stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('(node:') && !l.startsWith('(Use `node'));
}

const dir = mkdtempSync(join(tmpdir(), 'kn-gate-equiv-'));
const romPath = join(dir, 'rom.z64');
writeFileSync(romPath, Buffer.alloc(64, 7));
const stallSockets = new Set();
const server = createServer((req, res) => {
  if (req.url === '/stall') {
    res.writeHead(200, { 'Content-Length': '1000000' });
    res.write(Buffer.alloc(16)); // headers + a few body bytes, then nothing: the body read must hit the deadline
    return;
  }
  res.writeHead(404);
  res.end('nope');
});
server.on('connection', (s) => {
  stallSockets.add(s);
  s.on('close', () => stallSockets.delete(s));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const scenarios = buildScenarios({ dir, baseUrl, romPath });
const expectedIds = Object.keys(fixture.scenarios).sort();
const actualIds = Object.keys(scenarios).sort();
const results = [];
let mismatch = JSON.stringify(expectedIds) === JSON.stringify(actualIds) ? 0 : 1;
if (mismatch) console.error(`scenario ids differ from fixture: ${expectedIds} vs ${actualIds}`);

try {
  await Promise.all(
    RUNNERS.map(async (runner) => {
      for (const [id, sc] of Object.entries(scenarios)) {
        if (sc.runners && !sc.runners.includes(runner)) continue;
        const sandbox = mkdtempSync(join(dir, 'sb-'));
        mkdirSync(join(sandbox, 'tests/browser'), { recursive: true });
        mkdirSync(join(sandbox, 'core/dist'), { recursive: true });
        symlinkSync(join(REPO, 'node_modules'), join(sandbox, 'node_modules'));
        for (const f of readdirSync(sourceDir)) {
          if (f.endsWith('.mjs') && f !== 'gate-runner-equivalence.mjs')
            copyFileSync(join(sourceDir, f), join(sandbox, 'tests/browser', f));
        }
        for (const f of sc.core) writeFileSync(join(sandbox, 'core/dist', f), 'x');
        const run = await runRunner(sandbox, runner, sc.env);
        const want = fixture.scenarios[id][column];
        const lines = meaningfulStderr(run.stderr);
        const ok =
          run.exit === want.exit &&
          lines.length === 1 &&
          lines[0].startsWith('K4 FAIL-CLOSED: ') &&
          lines[0].includes(want.reason) &&
          run.stdout === '';
        if (!ok) mismatch += 1;
        results.push({ runner, scenario: id, ok, exit: run.exit, stderr: lines, elapsedMs: run.elapsedMs });
        rmSync(sandbox, { recursive: true, force: true });
      }
    }),
  );
} finally {
  for (const s of stallSockets) s.destroy();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}

results.sort((a, b) => `${a.runner}/${a.scenario}`.localeCompare(`${b.runner}/${b.scenario}`));
console.log(JSON.stringify({ column, sourceDir, mismatches: mismatch, runs: results.length, results }, null, 2));
process.exit(mismatch === 0 ? 0 : 1);
