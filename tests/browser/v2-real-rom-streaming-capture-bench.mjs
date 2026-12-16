/**
 * Real-ROM Gate G12 Benchmark Runner (ADR v3.1 D8, G12):
 *   Part 1 — Host Streaming Capture Overhead (real N64 ROM `kn_core_webgl2.wasm` on OffscreenCanvas Worker):
 *     Measures 60 Hz paced `_kn_host_rb_step` cost with streaming capture OFF vs ON
 *     (`canvas.captureStream(60)` + live WebRTC video publisher -> receiver decoding >= 30 distinct frames).
 *     Asserts `(captureOnP95Ms - captureOffP95Ms) <= 1.5 ms`.
 *   Part 2 — 2P Streaming Guest Input-to-Photon Latency Delta (SFU vs Legacy Direct):
 *     Measures real end-to-end guest DataChannel input -> host canvas color flip ->
 *     `captureStream(60)` WebRTC video encode -> relay -> guest `<video>` decoded pixel
 *     across 1v1 Direct WebRTC vs LiveKit SFU (`livekit/livekit-server`).
 *     Asserts `(sfuP50Ms - directP50Ms) <= 25.0 ms`.
 *
 * Strictly fail-closed per K4: red if KN_ROM / KN_ROM_URL, kn_core_webgl2.{mjs,wasm} or LIVEKIT_URL is missing/unreachable.
 *
 * `KN_G12_SFU=loopback` swaps ONLY the LiveKit server for an in-page loopback relay of real PeerConnections
 * (tests/browser/lib-loopback-sfu.mjs) so the runner and its mutants can run where no SFU is reachable. Its Part 2
 * numbers are NOT G12 evidence (see the banner it prints). The receiver must still decode >= THRESH_DECODED_FRAMES
 * distinct frames, which needs hardware GL and video encode: a CPU-only host (software VP8 + SwiftShader) decodes
 * about 12-26 and the CLEAN loopback run fails that check by itself. The threshold is never lowered for a stand-in, so
 * there a red `frozen` mutant (caught only by the decode check) is NOT proof it flips a green baseline; the
 * `overhead` and `latency` mutants fail on their own distinct violations on any host. Read `frozen` only where the
 * clean run is green.
 *
 * Seeded K4 negative controls (`KN_G12_MUTANT`), each a real logic bug in the measured path (see
 * v2-real-rom-streaming-capture-worker.mjs and v2-real-rom-streaming-capture-page.mjs): frozen | overhead | latency.
 * The gate computes red from the measured behaviour; no number is offset.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import esbuild from 'esbuild';
import { signLiveKitJwt } from '../../worker/src/sfu/provider.ts';
import {
  failClosed,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  loadCoreDist,
  loadRomBytes,
  readChoiceEnv,
  readMutantEnv,
  readNumberEnv,
  ROOT,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';

const LIVEKIT_URL = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ?? 'devkey';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ?? 'devsecret_devsecret_devsecret_32b';
const CAPTURE_FRAMES = readNumberEnv('KN_G12_CAPTURE_FRAMES', 240, 120);
const LATENCY_PULSES = readNumberEnv('KN_G12_PULSES', 25, 1);
const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 120_000, 1000);
// Render target / warmup: defaults are the gate's; smaller canvas / longer warmup exist only for software-GL dev hosts.
const CANVAS_W = readNumberEnv('KN_G12_CANVAS_W', 640, 64);
const CANVAS_H = readNumberEnv('KN_G12_CANVAS_H', 480, 64);
const WARMUP_FRAMES = readNumberEnv('KN_G12_WARMUP_FRAMES', 320, 320);
const SFU_BACKEND = readChoiceEnv('KN_G12_SFU', ['livekit', 'loopback'], 'livekit');
const MUTANT = readMutantEnv('KN_G12_MUTANT', ['frozen', 'overhead', 'latency']);
const LOOPBACK = SFU_BACKEND === 'loopback';

const THRESH_HOST_OVERHEAD_P95_MS = 1.5;
const THRESH_STREAMING_DELTA_MS = 25.0;
const THRESH_DECODED_FRAMES = 30;
// A LiveKit server that accepts the connection but never answers must fail closed, not hang the runner (AGENTS.md:24).
const LIVEKIT_HEALTH_TIMEOUT_MS = 10_000;

const rom = await loadRomBytes();
const core = loadCoreDist('webgl2');

if (LOOPBACK) {
  console.error(
    '*** KN_G12_SFU=loopback: NO real SFU is involved. Part 2 SFU numbers are NOT G12 evidence; ' +
      'this run exercises the runner and its mutants only. On a CPU-only host the clean run itself can fail the ' +
      `${THRESH_DECODED_FRAMES}-decoded-frame check (needs hardware GL + encode), so a red "frozen" mutant proves nothing there. ***`,
  );
} else {
  const httpHealthUrl = LIVEKIT_URL.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
  const healthSignal = AbortSignal.timeout(LIVEKIT_HEALTH_TIMEOUT_MS);
  try {
    const r = await fetch(httpHealthUrl, { signal: healthSignal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (err) {
    const why = healthSignal.aborted
      ? `no answer within ${LIVEKIT_HEALTH_TIMEOUT_MS} ms`
      : err instanceof Error
        ? err.message
        : String(err);
    failClosed(`LiveKit server unreachable at ${LIVEKIT_URL}: ${why}`);
  }
}

const livekitSdkBundle = LOOPBACK
  ? '/* loopback mode: livekit-client is not loaded */'
  : (
      await esbuild.build({
        stdin: { contents: "export * from 'livekit-client';", resolveDir: ROOT },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
      })
    ).outputFiles[0].text;

const HTML_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>G12 Real-ROM Capture & Streaming Latency Bench</title></head>
<body>
<canvas id="game" width="${CANVAS_W}" height="${CANVAS_H}"></canvas>
<video id="recvCap" autoplay muted playsinline width="320" height="240"></video>
<canvas id="latSrc" width="640" height="480"></canvas>
<video id="latDst" autoplay muted playsinline width="320" height="240"></video>
<script type="module" src="/v2-real-rom-streaming-capture-page.mjs"></script>
</body>
</html>`;

const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const server = await startGateServer({
  '/': { type: HTML_TYPE, body: HTML_PAGE },
  '/v2-real-rom-streaming-capture-page.mjs': {
    type: JS_TYPE,
    body: read('tests/browser/v2-real-rom-streaming-capture-page.mjs'),
  },
  '/v2-real-rom-streaming-capture-worker.mjs': {
    type: JS_TYPE,
    body: read('tests/browser/v2-real-rom-streaming-capture-worker.mjs'),
  },
  '/lib-loopback-sfu.mjs': { type: JS_TYPE, body: read('tests/browser/lib-loopback-sfu.mjs') },
  '/livekit-sdk.js': { type: JS_TYPE, body: livekitSdkBundle },
  '/core/kn_core_webgl2.mjs': { type: JS_TYPE, body: core.mjs },
  '/core/kn_core_webgl2.wasm': { type: 'application/wasm', body: core.wasm },
  '/rom.z64': { type: 'application/octet-stream', body: rom.bytes },
});

const nowSec = Math.floor(Date.now() / 1000);
const roomId = `G12${Date.now().toString(36).toUpperCase().slice(-6)}`;
const [hostToken, guestToken] = await Promise.all([
  signLiveKitJwt({
    apiKey: LIVEKIT_API_KEY,
    apiSecret: LIVEKIT_API_SECRET,
    req: { roomId, attemptId: 1, slot: 0, role: 'host' },
    perms: { canPublishMedia: true, canSendInputs: true },
    nowSec,
    expSec: nowSec + 600,
  }),
  signLiveKitJwt({
    apiKey: LIVEKIT_API_KEY,
    apiSecret: LIVEKIT_API_SECRET,
    req: { roomId, attemptId: 1, slot: 1, role: 'streaming-guest' },
    perms: { canPublishMedia: false, canSendInputs: true },
    nowSec,
    expSec: nowSec + 600,
  }),
]);

let browser;
let failure = null;
try {
  browser = await launchGateChromium();
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[G12 pageerror]', e.message));
  await page.goto(`${server.baseUrl}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof globalThis.runG12Bench === 'function', null, { timeout: 15_000 });
  const res = await withWatchdog(
    page.evaluate((cfg) => globalThis.runG12Bench(cfg), {
      livekitUrl: LIVEKIT_URL,
      loopback: LOOPBACK,
      hostToken,
      guestToken,
      captureFrames: CAPTURE_FRAMES,
      pulses: LATENCY_PULSES,
      warmupFrames: WARMUP_FRAMES,
      mutant: MUTANT,
    }),
    WATCHDOG_MS,
    'G12',
  );

  const overheadP95Ms = res.captureOverhead.overheadP95Ms;
  const decodedFrames = res.captureOverhead.decodedNonBlackFrames;
  const streamingDeltaP50Ms = Number((res.sfuStreaming.p50Ms - res.directStreaming.p50Ms).toFixed(3));
  const streamingDeltaP95Ms = Number((res.sfuStreaming.p95Ms - res.directStreaming.p95Ms).toFixed(3));
  const overheadPass = overheadP95Ms <= THRESH_HOST_OVERHEAD_P95_MS;
  const decodedPass = decodedFrames >= THRESH_DECODED_FRAMES;
  const latencyPass = streamingDeltaP50Ms <= THRESH_STREAMING_DELTA_MS;

  const summary = {
    ok: overheadPass && decodedPass && latencyPass,
    rom: rom.source,
    sfuProvider: 'openorange-livekit',
    sfuBackend: SFU_BACKEND,
    notGateEvidence: LOOPBACK,
    mutant: MUTANT || null,
    canvas: `${CANVAS_W}x${CANVAS_H}`,
    warmupFrames: WARMUP_FRAMES,
    hostCaptureOverhead: res.captureOverhead,
    directStreamingLatency: res.directStreaming,
    sfuStreamingLatency: res.sfuStreaming,
    streamingLatencyDeltaP50Ms: streamingDeltaP50Ms,
    streamingLatencyDeltaP95Ms: streamingDeltaP95Ms,
    thresholds: {
      maxHostCaptureOverheadP95Ms: THRESH_HOST_OVERHEAD_P95_MS,
      minDecodedDistinctFrames: THRESH_DECODED_FRAMES,
      max2pStreamingLatencyDeltaMs: THRESH_STREAMING_DELTA_MS,
    },
  };

  console.log('\n[G12 REAL-ROM CAPTURE OVERHEAD & 2P STREAMING LATENCY RESULT]');
  console.log(JSON.stringify(summary, null, 2));

  // Evaluate every assertion (not just the first) so a red run names each violated threshold.
  const violations = [];
  if (!overheadPass) {
    violations.push(`host capture overhead p95=${overheadP95Ms}ms > ${THRESH_HOST_OVERHEAD_P95_MS}ms`);
  }
  if (!decodedPass) {
    violations.push(`receiver decoded only ${decodedFrames} distinct non-black frames (< ${THRESH_DECODED_FRAMES})`);
  }
  if (!latencyPass) {
    violations.push(
      `2P SFU vs Direct streaming latency delta=${streamingDeltaP50Ms}ms > ${THRESH_STREAMING_DELTA_MS}ms`,
    );
  }
  assert.equal(violations.length, 0, `G12 FAILED: ${violations.join('; ')}`);
  const label = LOOPBACK ? 'G12 LOOPBACK STAND-IN, NOT GATE EVIDENCE' : 'G12 Real-ROM';
  console.log(
    `PASS [${label}]: hostCaptureOverheadP95=${overheadP95Ms}ms (<=1.5ms), decodedFrames=${decodedFrames}, 2P streaming latency delta=${streamingDeltaP50Ms}ms (<=25ms).`,
  );
} catch (err) {
  failure = err;
  console.error(
    `G12 FAILED${MUTANT ? ` (seeded mutant "${MUTANT}")` : ''}: ${err instanceof Error ? err.message : String(err)}`,
  );
} finally {
  if (browser) await browser.close();
  server.close();
}
process.exit(failure ? 1 : 0);
