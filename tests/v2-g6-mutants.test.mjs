// ADVISORY K4 check (browser shard 1, not a required status): the G6 runner's seeded mutants go red for the
// reason they were seeded for. Runs the real tests/browser/v2-g6-sfu-bench.mjs in KN_G6_SFU=loopback mode, which
// swaps ONLY the LiveKit server for an in-page relay of real PeerConnections; its numbers are NOT gate evidence.
// Needs a Chromium: KN_CHROME_PATH, else KN_CHROMIUM, else Playwright's own. Missing browser fails red, never skips.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const RUNNER = fileURLToPath(new URL('browser/v2-g6-sfu-bench.mjs', import.meta.url));
const CHILD_LIMIT_MS = 150_000; // the slowest mutants stall by design for ~45 s; the runner's own watchdog is 90 s
const OUTPUT_CAP_BYTES = 1024 * 1024; // the runner prints ~10 KB; keep the tail so the verdict line always survives
const BANNER = /KN_G6_SFU=loopback: NO real SFU is involved[^\n]*NOT G6 evidence/;
const MUTANT_NAMES = ['size', 'rtt', 'drop-chunk', 'corrupt-byte', 'skip-ack'];

// The violation text each mutant must produce (see tests/browser/g6-page.mjs for the seeded bugs).
const INTENDED = {
  // The seeded bug truncates the 64 KiB field to 32 KiB (about 32.9 KB on the wire). Pinning 3xxxx keeps an unrelated
  // adapter fault (for example one that drops a framed chunk and gives ~16 KB) from passing as this mutant.
  size: [/maxSurvivingMsgBytes=3\d{4} < 65536/],
  rtt: [/2P SFU vs Direct RTT delta=[\d.]+ms > 20ms/, /4P SFU vs Mesh RTT delta=[\d.]+ms > 5ms/],
  'drop-chunk': [
    /SFU resumable transfer timeout \(received 81920\/2097152 B/,
    /direct DataChannel resumable transfer timeout \(received 81920\/2097152 B/,
  ],
  'corrupt-byte': [
    /SFU resumable transfer hash-mismatch \(received 2097152\/2097152 B, shaOk=false/,
    /direct DataChannel resumable transfer hash-mismatch \(received 2097152\/2097152 B, shaOk=false/,
  ],
  'skip-ack': [/SFU resumable transfer timeout \(received 262144\/2097152 B/],
};

function chromePath() {
  let fallback = '';
  try {
    fallback = chromium.executablePath();
  } catch {
    // no Playwright browser registered; reported below
  }
  const path = process.env.KN_CHROME_PATH || process.env.KN_CHROMIUM || fallback;
  assert.ok(
    path && existsSync(path),
    `no Chromium binary at "${path}": set KN_CHROME_PATH or KN_CHROMIUM, or run "npx playwright install chromium"`,
  );
  return path;
}

/** One runner process: own process group, hard SIGKILL deadline, capped output (stdout and stderr merged). */
function runG6(mutant) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('KN_G6_') || key === 'KN_WATCHDOG_MS' || key === 'LIVEKIT_URL') delete env[key]; // hermetic
  }
  Object.assign(env, { KN_G6_SFU: 'loopback', KN_CHROME_PATH: chromePath() });
  if (mutant) env.KN_G6_MUTANT = mutant;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const reap = () => {
      try {
        // Kills the runner's group. Playwright starts Chromium in its own group, so this does not reach it; Chromium
        // exits by itself when the runner's debugging pipe closes (about 2 s).
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const started = Date.now();
    let out = '';
    let timedOut = false;
    const onData = (chunk) => {
      out = (out + chunk).slice(-OUTPUT_CAP_BYTES);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      reap();
    }, CHILD_LIMIT_MS);
    child.on('error', (err) => onData(`spawn error: ${err.message}\n`));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      reap(); // sweep any runner descendants left in the group after an early exit
      resolve({ code, signal, timedOut, out, seconds: Math.round((Date.now() - started) / 100) / 10 });
    });
  });
}

const tail = (r) =>
  `\n--- exit=${r.code} signal=${r.signal} timedOut=${r.timedOut}; output tail ---\n${r.out.slice(-1500)}`;
const options = { timeout: CHILD_LIMIT_MS + 20_000 };

test('clean loopback run passes (exit 0, loopback banner, PASS verdict)', options, async (t) => {
  const r = await runG6('');
  assert.ok(!r.timedOut && r.code === 0, `clean run must exit 0 within ${CHILD_LIMIT_MS} ms${tail(r)}`);
  assert.match(r.out, BANNER);
  assert.match(r.out, /^PASS \[G6 LOOPBACK STAND-IN, NOT GATE EVIDENCE\]: maxMsg=\d+B \(>=65536B\)/m);
  assert.doesNotMatch(r.out, /G6 FAILED|K4 FAIL-CLOSED/);
  // The runner's thresholds do not bound the chunk size (a 48 KiB chunk still passes them), so pin what it reports.
  const chunks = r.out.match(/"chunkBytes": 16384,/g) ?? [];
  assert.equal(chunks.length, 2, `SFU and direct transfers must both use the production 16 KiB chunk${tail(r)}`);
  t.diagnostic(`clean ${r.seconds}s; ${/2P delta=\S+ms.*4P delta=\S+ms/.exec(r.out)?.[0] ?? 'deltas not found'}`);
});

for (const name of MUTANT_NAMES) {
  test(`mutant "${name}" exits 1 with its own intended violation`, options, async (t) => {
    const r = await runG6(name);
    assert.ok(!r.timedOut && r.code === 1, `mutant must exit 1 within ${CHILD_LIMIT_MS} ms${tail(r)}`);
    assert.match(r.out, BANNER);
    assert.match(r.out, new RegExp(`"mutant": "${name}"`), `the runner must report that it ran mutant "${name}"`);
    // `: G6 FAILED: ` only follows the label when the violation list was evaluated, so a watchdog or launch failure
    // (different message) cannot satisfy this; each intended violation must then be named in that list.
    const verdict = new RegExp(`^G6 FAILED \\(seeded mutant "${name}"\\): G6 FAILED: (.*)$`, 'm').exec(r.out);
    assert.ok(verdict, `no threshold verdict line for mutant "${name}"${tail(r)}`);
    for (const intended of INTENDED[name]) assert.match(verdict[1], intended, `intended violation missing${tail(r)}`);
    t.diagnostic(`${name} ${r.seconds}s: ${verdict[1]}`);
  });
}

test('unknown KN_G6_MUTANT fails closed and names the allowed values', options, async () => {
  const r = await runG6('no-such-mutant');
  assert.ok(!r.timedOut && r.code !== null && r.code !== 0, `unknown mutant must exit non-zero${tail(r)}`);
  assert.match(
    r.out,
    new RegExp(`K4 FAIL-CLOSED: KN_G6_MUTANT="no-such-mutant" .*allowed: ${MUTANT_NAMES.join(', ')}`),
  );
  assert.doesNotMatch(r.out, /^PASS /m);
});
