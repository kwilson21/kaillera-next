/**
 * Contract tests for the real-ROM gate runners' shared plumbing (tests/browser/lib-gate-common.mjs,
 * lib-loopback-sfu.mjs) and for the three runners migrated onto it (K4: fail closed, never skip green).
 *
 * The runners themselves need a real ROM, the WASM core and a GPU, so what is pinned here is everything that
 * happens BEFORE a browser launches (fail-closed inputs, deadlines) plus the helper contracts the runners rely on.
 * Nothing here claims a G1/G3/G4/G6/G7/G11/G12 verdict.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type Server as NetServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const BROWSER_DIR = join(REPO, 'tests/browser');
const LIB_GATE_URL = pathToFileURL(join(BROWSER_DIR, 'lib-gate-common.mjs')).href;
const LIB_LOOPBACK_URL = pathToFileURL(join(BROWSER_DIR, 'lib-loopback-sfu.mjs')).href;
/** Explicit wall-clock deadline for every child process in this file (AGENTS.md:24). */
const CHILD_DEADLINE_MS = 90_000;
/** Explicit wall-clock deadline for every local network wait (listen, fetch, WebSocket upgrade) in this file. */
const NET_DEADLINE_MS = 10_000;
/** Per-test ceiling so a hung wait turns red instead of hanging the suite. */
const TEST_TIMEOUT_MS = 150_000;
const MIGRATED_RUNNERS = [
  'v2-real-rom-rollback-visual-parity.mjs',
  'v2-real-rom-null-video-parity-and-step-bench.mjs',
  'v2-real-rom-cross-browser.mjs',
];

interface GateServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly server: Server;
  readonly close: () => void;
}
interface GateLib {
  readonly startGateServer: (
    routes: Record<string, { type: string; body: string }>,
    opts?: {
      isolation?: boolean;
      onUnhandled?: (
        req: IncomingMessage,
        res: import('node:http').ServerResponse,
        url: string,
      ) => Promise<void> | void;
    },
  ) => Promise<GateServer>;
  readonly JS_TYPE: string;
  readonly HTML_TYPE: string;
}
interface LoopbackLib {
  readonly pct: (arr: number[], q: number) => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly withTimeout: (promise: Promise<number>, ms: number, what: string) => Promise<number>;
}

// SAFETY: the .mjs modules are plain JavaScript without declarations; GateLib/LoopbackLib mirror their exports.
const gateLib = (await import(LIB_GATE_URL)) as GateLib;
// SAFETY: same as above, for the page-side helper module.
const loopbackLib = (await import(LIB_LOOPBACK_URL)) as LoopbackLib;

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Kills the child's whole process group (the equivalence script spawns runner grandchildren). */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Rejects after `ms` (its timer is cleared on settle), so no wait in this file can outlive its deadline. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Listens on 127.0.0.1:0 under a deadline; rejects on a listen error. Returns the port. */
function listenLocal(server: NetServer): Promise<number> {
  return withDeadline(
    new Promise<number>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolveListen(typeof addr === 'object' && addr ? addr.port : 0);
      });
    }),
    NET_DEADLINE_MS,
    'listen',
  );
}

/** fetch whose request AND body read share one wall-clock deadline. */
function fetchBounded(url: string): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(NET_DEADLINE_MS) });
}

interface UpgradeTarget {
  readonly port: number;
  readonly server: Server;
}

/**
 * Sends a WebSocket-style Upgrade request and resolves with the URL seen by the server's `upgrade` event. Rejects on a
 * socket error, an early close, or when no `upgrade` event arrives within `deadlineMs`; the timer, the listener and the
 * socket are always released in `finally`, so recovery never leaves a connection behind.
 */
async function requestUpgrade(target: UpgradeTarget, path: string, deadlineMs: number): Promise<string> {
  let resolveUp: (url: string) => void = () => {};
  let rejectUp: (err: Error) => void = () => {};
  const outcome = new Promise<string>((res, rej) => {
    resolveUp = res;
    rejectUp = rej;
  });
  const serverSockets: Duplex[] = [];
  const onUpgrade = (req: IncomingMessage, socket: Duplex): void => {
    serverSockets.push(socket);
    resolveUp(req.url ?? '');
  };
  const timer = setTimeout(() => rejectUp(new Error(`no upgrade event within ${deadlineMs}ms`)), deadlineMs);
  const sock = connect(target.port, '127.0.0.1');
  sock.unref(); // a wait that is stuck (or mutated away) must end the process red, never keep it alive
  sock.resume(); // read the (ignored) reply so a peer close is observed even if this wait already gave up
  try {
    target.server.on('upgrade', onUpgrade);
    sock.on('error', (err) => rejectUp(err));
    sock.on('close', () => rejectUp(new Error('socket closed before an upgrade event')));
    sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    return await outcome;
  } finally {
    clearTimeout(timer);
    target.server.off('upgrade', onUpgrade);
    sock.destroy();
    for (const s of serverSockets) s.destroy();
  }
}

function runNode(argv: string[], env: Record<string, string>): Promise<ChildResult> {
  return new Promise((done) => {
    const child = spawn(process.execPath, argv, {
      cwd: REPO,
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const killer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, CHILD_DEADLINE_MS);
    child.on('close', (code) => {
      clearTimeout(killer);
      done({ code, stdout, stderr, timedOut });
    });
  });
}

/** Runs `code` as an ES module that can import the gate lib; SURVIVED printed => a fail-closed call returned. */
function runLibScript(body: string, env: Record<string, string>): Promise<ChildResult> {
  const code = `import * as lib from ${JSON.stringify(LIB_GATE_URL)};\n${body}\nconsole.log('SURVIVED');`;
  return runNode(['--input-type=module', '-e', code], env);
}

test(
  'equivalence: migrated runners fail closed exactly like the pre-migration runners (fixture, no git history)',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const fixturePath = join(REPO, 'tests/ts/fixtures/gate-runner-equivalence.json');
    // SAFETY: the fixture is a repo-owned JSON file with exactly this shape; the assertions below fail loudly otherwise.
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      scenarios: Record<string, { old: { exit: number; reason: string }; new: { exit: number; reason: string } }>;
    };
    // Equivalence itself: for every scenario the OLD runner and the NEW runner both exit 1 (K4), never 0 / never hang.
    for (const [id, sc] of Object.entries(fixture.scenarios)) {
      assert.equal(sc.old.exit, 1, `${id}: old column must be a fail-closed exit`);
      assert.equal(sc.new.exit, sc.old.exit, `${id}: new exit code must equal old exit code`);
    }
    const res = await runNode([join(BROWSER_DIR, 'gate-runner-equivalence.mjs')], {});
    assert.equal(res.timedOut, false, 'equivalence script must finish inside its deadline');
    // SAFETY: stdout is the JSON report printed by gate-runner-equivalence.mjs; field accesses are asserted below.
    const report = JSON.parse(res.stdout) as {
      mismatches: number;
      runs: number;
      results: {
        runner: string;
        scenario: string;
        ok: boolean;
        exit: number | string;
        stderr: string[];
        elapsedMs: number;
      }[];
    };
    assert.equal(
      report.mismatches,
      0,
      `mismatching runs:\n${JSON.stringify(
        report.results.filter((r) => !r.ok),
        null,
        2,
      )}`,
    );
    assert.equal(res.code, 0);
    // 3 runners x 6 shared scenarios + the g4-g3-only null-video scenario.
    assert.equal(report.runs, 19);
    for (const runner of MIGRATED_RUNNERS) {
      assert.ok(report.results.some((r) => r.runner === runner && r.scenario === 'rom-url-stalled-body' && r.ok));
    }
    for (const r of report.results) {
      assert.equal(r.exit, 1, `${r.runner}/${r.scenario}`);
      assert.equal(r.stderr.length, 1, `${r.runner}/${r.scenario}: exactly one K4 line, no stack trace`);
    }
    const stalled = report.results.filter((r) => r.scenario === 'rom-url-stalled-body');
    assert.ok(
      stalled.every((r) => r.elapsedMs < 30_000),
      'a stalled ROM URL must hit the 1 s fetch deadline, not the process deadline',
    );
  },
);

test('failClosed terminates the process with exit 1 and never returns (K4)', { timeout: TEST_TIMEOUT_MS }, async () => {
  const res = await runLibScript(`lib.failClosed('boom');`, {});
  assert.equal(res.code, 1);
  assert.match(res.stderr, /K4 FAIL-CLOSED: boom/);
  assert.equal(res.stdout, '', 'execution must not continue past a fail-closed call');
});

test(
  'loadRomBytes: KN_ROM wins over KN_ROM_URL; a missing KN_ROM fails closed without continuing',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kn-rom-'));
    try {
      const romPath = join(dir, 'rom.z64');
      writeFileSync(romPath, Buffer.alloc(32, 3));
      const ok = await runNode(
        [
          '--input-type=module',
          '-e',
          `import { loadRomBytes } from ${JSON.stringify(LIB_GATE_URL)};
         const r = await loadRomBytes();
         console.log(JSON.stringify({ n: r.bytes.length, source: r.source }));`,
        ],
        { KN_ROM: romPath, KN_ROM_URL: 'http://127.0.0.1:9/never-fetched' },
      );
      assert.equal(ok.code, 0, ok.stderr);
      assert.deepEqual(JSON.parse(ok.stdout), { n: 32, source: romPath });

      const missing = await runLibScript(`await lib.loadRomBytes();`, { KN_ROM: join(dir, 'nope.z64') });
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /K4 FAIL-CLOSED: KN_ROM is set but does not exist/);
      assert.equal(missing.stdout, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'loadRomBytes: KN_ROM_URL success returns the bytes; HTTP errors fail closed',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const server = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200);
        res.end(Buffer.alloc(48, 9));
      } else {
        res.writeHead(500);
        res.end('boom');
      }
    });
    const port = await listenLocal(server);
    try {
      const script = `const r = await lib.loadRomBytes(); console.log(JSON.stringify({ n: r.bytes.length }));`;
      const ok = await runNode(
        ['--input-type=module', '-e', `import * as lib from ${JSON.stringify(LIB_GATE_URL)};\n${script}`],
        { KN_ROM_URL: `http://127.0.0.1:${port}/ok` },
      );
      assert.equal(ok.code, 0, ok.stderr);
      assert.deepEqual(JSON.parse(ok.stdout), { n: 48 });
      const bad = await runLibScript(`await lib.loadRomBytes();`, { KN_ROM_URL: `http://127.0.0.1:${port}/bad` });
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /K4 FAIL-CLOSED: KN_ROM_URL fetch returned HTTP 500/);
      assert.equal(bad.stdout, '');
    } finally {
      server.close();
    }
  },
);

test(
  'startGateServer: COOP/COEP/CORP, routes, 404, query stripping, isolation:false and the exposed http.Server',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const gate = await withDeadline(
      gateLib.startGateServer({
        '/': { type: gateLib.HTML_TYPE, body: '<html></html>' },
        '/m.mjs': { type: gateLib.JS_TYPE, body: 'export {}' },
      }),
      NET_DEADLINE_MS,
      'startGateServer',
    );
    const seenUpgradeSockets: Duplex[] = [];
    try {
      const home = await fetchBounded(`${gate.baseUrl}/`);
      assert.equal(home.status, 200);
      assert.equal(home.headers.get('content-type'), gateLib.HTML_TYPE);
      assert.equal(home.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal(home.headers.get('cross-origin-embedder-policy'), 'require-corp');
      assert.equal(home.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.equal(await home.text(), '<html></html>');
      const withQuery = await fetchBounded(`${gate.baseUrl}/m.mjs?v=1`);
      assert.equal(withQuery.status, 200);
      assert.equal(await withQuery.text(), 'export {}');
      const missing = await fetchBounded(`${gate.baseUrl}/nope`);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get('cross-origin-embedder-policy'), 'require-corp');

      // `server` is the underlying http.Server: the G7 cross-browser runner attaches its WebSocket `upgrade` handler to it.
      const captureUpgradeSocket = (_req: IncomingMessage, socket: Duplex): void => {
        seenUpgradeSockets.push(socket);
      };
      gate.server.on('upgrade', captureUpgradeSocket);
      try {
        assert.equal(await requestUpgrade(gate, '/g7-ws', NET_DEADLINE_MS), '/g7-ws');
      } finally {
        gate.server.off('upgrade', captureUpgradeSocket);
      }
      assert.equal(seenUpgradeSockets.length, 1);
      const serverUpgradeSocket = seenUpgradeSockets[0];
      assert.ok(serverUpgradeSocket, 'upgrade handler must receive the server-side socket');
      assert.equal(serverUpgradeSocket.destroyed, true, 'server-side upgrade socket must be destroyed during cleanup');
      if (!serverUpgradeSocket.closed) {
        await withDeadline(
          new Promise<void>((res) => serverUpgradeSocket.once('close', res)),
          NET_DEADLINE_MS,
          'server-side upgrade socket close',
        );
      }
      assert.equal(gate.server.listenerCount('upgrade'), 0, 'upgrade listeners must be removed after cleanup');
    } finally {
      for (const s of seenUpgradeSockets) s.destroy();
      gate.close();
    }
    const open = await withDeadline(
      gateLib.startGateServer({ '/': { type: gateLib.HTML_TYPE, body: 'x' } }, { isolation: false }),
      NET_DEADLINE_MS,
      'startGateServer(isolation:false)',
    );
    try {
      const res = await fetchBounded(`${open.baseUrl}/`);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), null);
      assert.equal(res.headers.get('cross-origin-opener-policy'), null);
    } finally {
      open.close();
    }
  },
);

test(
  'requestUpgrade (the upgrade wait itself): a server that never emits `upgrade` rejects at the deadline and the socket is destroyed',
  { timeout: 20_000 },
  async () => {
    const accepted: Socket[] = [];
    let markServerSawClose: () => void = () => {};
    const serverSawClose = new Promise<void>((res) => {
      markServerSawClose = res;
    });
    // A TCP black hole: accepts the connection, reads the request and never answers.
    const blackHole = createTcpServer((s) => {
      accepted.push(s);
      s.unref();
      s.resume(); // drain the request so the peer's FIN is observed as a close
      s.on('error', () => {});
      s.on('close', () => markServerSawClose());
    });
    const port = await listenLocal(blackHole);
    blackHole.unref();
    const idle = createServer(); // never listens, so it never emits `upgrade`
    try {
      const t0 = Date.now();
      await assert.rejects(requestUpgrade({ port, server: idle }, '/x', 200), /no upgrade event within 200ms/);
      assert.ok(Date.now() - t0 < 5_000, 'the wait must end at its own deadline');
      await withDeadline(serverSawClose, NET_DEADLINE_MS, 'server side of the stalled upgrade closing');
      assert.equal(idle.listenerCount('upgrade'), 0, 'the upgrade listener must be removed after a rejection');
    } finally {
      for (const s of accepted) s.destroy();
      blackHole.close();
    }
    // Connection refused: the socket error must reject too (not be swallowed), well before the deadline.
    await assert.rejects(requestUpgrade({ port, server: idle }, '/x', NET_DEADLINE_MS), /ECONNREFUSED|socket closed/);
  },
);

test(
  'page helpers shared by the G6/G12 pages: pct, sleep, withTimeout (rejects on deadline, clears its timer)',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    assert.equal(loopbackLib.pct([], 0.5), 0);
    assert.equal(loopbackLib.pct([5, 1, 3, 2, 4], 0.5), 3);
    assert.equal(loopbackLib.pct([5, 1, 3, 2, 4], 0.95), 5);
    assert.equal(loopbackLib.pct([1.23456], 0.5), 1.235);
    const t0 = Date.now();
    await loopbackLib.sleep(30);
    assert.ok(Date.now() - t0 >= 25);

    await assert.rejects(
      loopbackLib.withTimeout(new Promise<number>(() => {}), 20, 'the thing'),
      /the thing timed out after 20ms/,
    );
    const timersBefore = process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length;
    assert.equal(await loopbackLib.withTimeout(Promise.resolve(7), 60_000, 'fast'), 7);
    const timersAfter = process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length;
    assert.ok(timersAfter <= timersBefore, 'a settled withTimeout must clear its 60 s timer');
  },
);

test('anti-duplication (static, weak by design): migrated runners use the shared helpers, pages share page helpers', () => {
  for (const runner of MIGRATED_RUNNERS) {
    const src = readFileSync(join(BROWSER_DIR, runner), 'utf8');
    assert.match(src, /from '\.\/lib-gate-common\.mjs'/, `${runner} imports lib-gate-common`);
    assert.match(src, /await loadRomBytes\(\)/, `${runner} loads the ROM through the fail-closed helper`);
    assert.match(src, /loadCoreDist\(/, `${runner} checks core/dist through the fail-closed helper`);
    for (const forbidden of [/createServer\(/, /readFileSync\(ROM/, /chromium\.launch\(/, /--use-angle=metal/]) {
      assert.doesNotMatch(src, forbidden, `${runner} must not re-implement ${forbidden}`);
    }
  }
  const g4 = readFileSync(join(BROWSER_DIR, 'v2-real-rom-null-video-parity-and-step-bench.mjs'), 'utf8');
  assert.match(
    g4,
    /loadCoreDist\('null_video'\)/,
    'null-video parity runner must still require the independently linked null-video core',
  );
  for (const page of ['v2-sfu-datachannel-bench-page.mjs', 'v2-real-rom-streaming-capture-page.mjs']) {
    const src = readFileSync(join(BROWSER_DIR, page), 'utf8');
    assert.match(src, /from '\/lib-loopback-sfu\.mjs'/);
    assert.doesNotMatch(src, /^const sleep = /m, `${page} must not redeclare sleep`);
    assert.doesNotMatch(src, /^const pct = /m, `${page} must not redeclare pct`);
    assert.doesNotMatch(src, /^function withTimeout/m, `${page} must not redeclare withTimeout`);
  }
  const g6Runner = readFileSync(join(BROWSER_DIR, 'v2-sfu-datachannel-bench.mjs'), 'utf8');
  assert.match(g6Runner, /'cloudflare-realtime'/);
  assert.match(g6Runner, /CfRealtimeAdapter/);
  assert.match(g6Runner, /proxyCloudflareRealtime/);
  assert.match(g6Runner, /CF_REALTIME_WORKER_URL/);
  assert.match(g6Runner, /provisionCfWorkerRoom/);
  const g6Page = readFileSync(join(BROWSER_DIR, 'v2-sfu-datachannel-bench-page.mjs'), 'utf8');
  assert.match(g6Page, /CfRealtimeAdapter/);
  assert.match(g6Page, /syncRemotePeers/);
});

test(
  'startGateServer onUnhandled hook serves custom proxy paths while defaulting unmatched routes to 404',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const gate = await withDeadline(
      gateLib.startGateServer(
        { '/': { type: gateLib.HTML_TYPE, body: 'ok' } },
        {
          isolation: false,
          onUnhandled: (_req, res, url) => {
            if (url === '/cf-sfu/sessions/new') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ sessionId: 'cf-test-sess' }));
              return;
            }
            res.writeHead(404);
            res.end('Not found');
          },
        },
      ),
      NET_DEADLINE_MS,
      'startGateServer(onUnhandled)',
    );
    try {
      const hit = await fetchBounded(`${gate.baseUrl}/cf-sfu/sessions/new`);
      assert.equal(hit.status, 200);
      assert.deepEqual(await hit.json(), { sessionId: 'cf-test-sess' });
      const miss = await fetchBounded(`${gate.baseUrl}/other`);
      assert.equal(miss.status, 404);
    } finally {
      gate.close();
    }
  },
);

test(
  'G6 runner fails closed (exit 1, K4) when KN_G6_SFU=cloudflare-realtime lacks credentials or has invalid endpoint',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const runner = join(BROWSER_DIR, 'v2-sfu-datachannel-bench.mjs');
    const missingBoth = await runNode([runner], { KN_G6_SFU: 'cloudflare-realtime' });
    assert.equal(missingBoth.timedOut, false);
    assert.equal(missingBoth.code, 1);
    assert.match(missingBoth.stderr, /K4 FAIL-CLOSED: Cloudflare Realtime SFU requires CF_REALTIME_APP_ID/);

    const missingToken = await runNode([runner], {
      KN_G6_SFU: 'cloudflare-realtime',
      CF_REALTIME_APP_ID: 'app-only',
    });
    assert.equal(missingToken.code, 1);
    assert.match(missingToken.stderr, /K4 FAIL-CLOSED: Cloudflare Realtime SFU requires CF_REALTIME_APP_ID/);

    const badEndpoint = await runNode([runner], {
      KN_G6_SFU: 'cloudflare-realtime',
      CF_REALTIME_APP_ID: 'app-id',
      CF_REALTIME_API_TOKEN: 'api-tok',
      CF_REALTIME_ENDPOINT: 'ftp://invalid.example',
    });
    assert.equal(badEndpoint.code, 1);
    assert.match(badEndpoint.stderr, /K4 FAIL-CLOSED: CF_REALTIME_ENDPOINT/);

    const badChoice = await runNode([runner], { KN_G6_SFU: 'invalid-sfu' });
    assert.equal(badChoice.code, 1);
    assert.match(badChoice.stderr, /K4 FAIL-CLOSED: KN_G6_SFU="invalid-sfu" is invalid/);

    const badWorkerUrl = await runNode([runner], {
      KN_G6_SFU: 'cloudflare-realtime',
      CF_REALTIME_WORKER_URL: 'ftp://invalid-worker.example',
    });
    assert.equal(badWorkerUrl.code, 1);
    assert.match(badWorkerUrl.stderr, /K4 FAIL-CLOSED: CF_REALTIME_WORKER_URL/);

    const unreachableWorker = await runNode([runner], {
      KN_G6_SFU: 'cloudflare-realtime',
      CF_REALTIME_WORKER_URL: 'http://127.0.0.1:1',
    });
    assert.equal(unreachableWorker.timedOut, false);
    assert.equal(unreachableWorker.code, 1);
  },
);
