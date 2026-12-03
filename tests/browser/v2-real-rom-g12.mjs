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
 * Strictly fail-closed per K4: fails red if KN_ROM, kn_core_webgl2.{mjs,wasm}, or LIVEKIT_URL is missing.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';
import { signLiveKitJwt } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ROM_PATH = process.env.KN_ROM ?? '';
const LIVEKIT_URL = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ?? 'devkey';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ?? 'devsecret_devsecret_devsecret_32b';
const CAPTURE_FRAMES = Number(process.env.KN_G12_CAPTURE_FRAMES ?? '240');
const LATENCY_PULSES = Number(process.env.KN_G12_PULSES ?? '25');
const WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '120000');
const G12_MUTANT = process.env.KN_G12_MUTANT ?? ''; // Seeded K4 negative control: 'overhead' | 'latency' | 'frozen'

const THRESH_HOST_OVERHEAD_P95_MS = 1.5;
const THRESH_STREAMING_DELTA_MS = 25.0;

if (!ROM_PATH || !existsSync(ROM_PATH)) {
  console.error(`K4 FAIL-CLOSED: KN_ROM is required and must exist (got "${ROM_PATH}").`);
  process.exit(1);
}
const coreMjsPath = resolve(ROOT, 'core/dist/kn_core_webgl2.mjs');
const coreWasmPath = resolve(ROOT, 'core/dist/kn_core_webgl2.wasm');
if (!existsSync(coreMjsPath) || !existsSync(coreWasmPath)) {
  console.error('K4 FAIL-CLOSED: core/dist/kn_core_webgl2.{mjs,wasm} missing. Run core/build.sh --webgl2 first.');
  process.exit(1);
}

const httpHealthUrl = LIVEKIT_URL.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
try {
  const r = await fetch(httpHealthUrl);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (err) {
  console.error(
    `K4 FAIL-CLOSED: LiveKit server unreachable at ${LIVEKIT_URL}: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}

const romBytes = readFileSync(ROM_PATH);
const coreMjs = readFileSync(coreMjsPath);
const coreWasm = readFileSync(coreWasmPath);
const livekitSdkBundle = (
  await esbuild.build({
    stdin: { contents: "export * from 'livekit-client';", resolveDir: ROOT },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  })
).outputFiles[0].text;

const WORKER_JS = `
import createCore from '/core/kn_core_webgl2.mjs';

let mod = null;
let simFrame = 0;

self.onmessage = async (ev) => {
  const { cmd, canvas, frames } = ev.data;
  try {
    if (cmd === 'init') {
      const gl = canvas.getContext('webgl2', {
        alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: false,
      });
      if (!gl) throw new Error('OffscreenCanvas WebGL2 unavailable');
      mod = await createCore({ locateFile: (p) => '/core/' + p });
      const handle = mod.GL.registerContext(gl, { majorVersion: 2, minorVersion: 0, enableExtensionsByDefault: true });
      mod.GL.makeContextCurrent(handle);
      const romBuf = new Uint8Array(await (await fetch('/rom.z64')).arrayBuffer());
      if (mod._kn_host_bootstrap_init() !== 0) throw new Error('bootstrap_init failed');
      const ptr = mod._malloc(romBuf.byteLength);
      mod.HEAPU8.set(romBuf, ptr);
      const rc = mod._kn_host_load_rom(ptr, romBuf.byteLength);
      mod._free(ptr);
      if (rc !== 0) throw new Error('load_rom failed: ' + rc);
      if (mod._kn_host_step_frame(0) !== 0) throw new Error('boot step failed');
      if (mod._kn_host_rb_init(1, 0, 2, 2) !== 0) throw new Error('rb_init failed');
      // Warmup 320 frames (press Start at 260..265) past boot & initial shader compilation.
      for (let f = 0; f < 320; f += 1) {
        const btn = f >= 260 && f < 266 ? 0x1000 : 0;
        mod._kn_host_rb_feed(1, f, 0, 0, 0, 0, 0);
        if (mod._kn_host_rb_step(btn, 0, 0, 0, 0) < 0) throw new Error('warmup failed at ' + f);
      }
      simFrame = 320;
      self.postMessage({ cmd: 'init-done', ok: true });
    } else if (cmd === 'run-window') {
      const stepMs = [];
      const startWall = performance.now();
      for (let i = 0; i < frames; i += 1) {
        const target = startWall + (i + 1) * (1000 / 60);
        const wait = target - performance.now();
        if (wait > 1) await new Promise((r) => setTimeout(r, Math.floor(wait)));
        mod._kn_host_rb_feed(1, simFrame, 0, 0, 0, 0, 0);
        // Vary stick slightly on title/menu so presented video frames keep animating smoothly.
        const lx = ((simFrame >> 3) & 1) ? 30 : -30;
        const t0 = performance.now();
        const rc = mod._kn_host_rb_step(0, lx, 0, 0, 0);
        stepMs.push(performance.now() - t0);
        if (rc < 0) throw new Error('rb_step failed at ' + simFrame + ': ' + rc);
        simFrame += 1;
      }
      self.postMessage({ cmd: 'window-done', ok: true, stepMs });
    } else if (cmd === 'destroy') {
      if (mod) {
        mod._kn_host_rb_destroy();
        mod._kn_host_deinit();
      }
      self.postMessage({ cmd: 'destroy-done', ok: true });
    }
  } catch (err) {
    self.postMessage({ cmd: 'error', ok: false, error: String(err?.stack ?? err) });
  }
};
`;

const HTML_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>G12 Real-ROM Capture & Streaming Latency Bench</title></head>
<body>
<canvas id="game" width="640" height="480"></canvas>
<video id="recvCap" autoplay muted playsinline width="320" height="240"></video>
<canvas id="latSrc" width="640" height="480"></canvas>
<video id="latDst" autoplay muted playsinline width="320" height="240"></video>
<script type="module">
import * as lk from '/livekit-sdk.js';

const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(3));
};

function callWorker(worker, msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      if (ev.data?.ok === false) reject(new Error(ev.data.error));
      else resolve(ev.data);
    };
    const onErr = (e) => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      reject(new Error(e.message || String(e)));
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    worker.postMessage(msg, transfer);
  });
}

async function measureHostCaptureOverhead(frames) {
  const canvas = document.getElementById('game');
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker('/worker.js', { type: 'module' });
  await callWorker(worker, { cmd: 'init', canvas: offscreen }, [offscreen]);

  // Interleave OFF/ON/OFF/ON (half-window each) to cancel any thermal drift.
  const half = Math.max(60, Math.floor(frames / 2));
  const offA = (await callWorker(worker, { cmd: 'run-window', frames: half })).stepMs;

  // Turn ON live captureStream(60) + live WebRTC MediaStream publish -> decode into <video>.
  const stream = canvas.captureStream(60);
  const pcTx = new RTCPeerConnection();
  const pcRx = new RTCPeerConnection();
  pcTx.onicecandidate = (e) => { if (e.candidate) pcRx.addIceCandidate(e.candidate); };
  pcRx.onicecandidate = (e) => { if (e.candidate) pcTx.addIceCandidate(e.candidate); };

  const video = document.getElementById('recvCap');
  const trackReady = new Promise((resolve) => {
    pcRx.ontrack = (ev) => {
      video.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
      video.play().then(resolve, resolve);
    };
  });
  for (const track of stream.getTracks()) pcTx.addTrack(track, stream);
  const offer = await pcTx.createOffer();
  await pcTx.setLocalDescription(offer);
  await pcRx.setRemoteDescription(offer);
  const answer = await pcRx.createAnswer();
  await pcRx.setLocalDescription(answer);
  await pcTx.setRemoteDescription(answer);
  await trackReady;

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 64;
  probeCanvas.height = 48;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  const distinctHashes = new Set();
  let counting = true;
  const sampleVideo = () => {
    if (!counting) return;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      probeCtx.drawImage(video, 0, 0, 64, 48);
      const px = probeCtx.getImageData(0, 0, 64, 48).data;
      let nonZero = 0;
      let h = 2166136261;
      for (let i = 0; i < px.length; i += 16) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        if (r > 4 || g > 4 || b > 4) nonZero = 1;
        h ^= (r << 16) | (g << 8) | b;
        h = Math.imul(h, 16777619) >>> 0;
      }
      if (nonZero) distinctHashes.add(h);
    }
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(sampleVideo);
    } else {
      requestAnimationFrame(sampleVideo);
    }
  };
  if (typeof video.requestVideoFrameCallback === 'function') {
    video.requestVideoFrameCallback(sampleVideo);
  } else {
    requestAnimationFrame(sampleVideo);
  }

  const onA = (await callWorker(worker, { cmd: 'run-window', frames: half })).stepMs;
  const onB = (await callWorker(worker, { cmd: 'run-window', frames: half })).stepMs;

  counting = false;
  for (const t of stream.getTracks()) t.stop();
  pcTx.close();
  pcRx.close();
  video.srcObject = null;

  const offB = (await callWorker(worker, { cmd: 'run-window', frames: half })).stepMs;
  await callWorker(worker, { cmd: 'destroy' });
  worker.terminate();

  const offAll = [...offA, ...offB];
  const onAll = [...onA, ...onB];
  return {
    captureOffP50Ms: pct(offAll, 0.5),
    captureOffP95Ms: pct(offAll, 0.95),
    captureOnP50Ms: pct(onAll, 0.5),
    captureOnP95Ms: pct(onAll, 0.95),
    overheadP50Ms: Number((pct(onAll, 0.5) - pct(offAll, 0.5)).toFixed(3)),
    overheadP95Ms: Number((pct(onAll, 0.95) - pct(offAll, 0.95)).toFixed(3)),
    decodedNonBlackFrames: distinctHashes.size,
    samplesPerMode: offAll.length,
  };
}

function startColorHostLoop(canvas) {
  const ctx = canvas.getContext('2d');
  let targetRed = 20;
  let running = true;
  let tick = 0;
  const draw = () => {
    if (!running) return;
    // Render full-frame high-contrast color state + subtle counter stripe so encoder stays at live 60 Hz.
    ctx.fillStyle = 'rgb(' + targetRed + ', 30, 30)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgb(20, ' + ((tick * 17) % 240) + ', 220)';
    ctx.fillRect(canvas.width - 32, canvas.height - 32, 32, 32);
    tick += 1;
    setTimeout(draw, 16);
  };
  draw();
  return {
    setRed(r) {
      targetRed = r;
      ctx.fillStyle = 'rgb(' + targetRed + ', 30, 30)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    },
    stop() { running = false; },
  };
}

function waitForVideoRed(video, probeCtx, wantHigh, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + timeoutMs;
    const check = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        probeCtx.drawImage(video, 0, 0, 16, 16);
        const px = probeCtx.getImageData(4, 4, 4, 4).data;
        let sumR = 0;
        for (let i = 0; i < px.length; i += 4) sumR += px[i];
        const avgR = sumR / (px.length / 4);
        if ((wantHigh && avgR > 165) || (!wantHigh && avgR < 85)) {
          resolve(performance.now());
          return;
        }
      }
      if (performance.now() > deadline) {
        reject(new Error('Timed out waiting for decoded video color flip (wantHigh=' + wantHigh + ')'));
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

async function measureDirectStreamingLatency(pulses) {
  const canvas = document.getElementById('latSrc');
  const video = document.getElementById('latDst');
  const hostLoop = startColorHostLoop(canvas);
  const stream = canvas.captureStream(60);

  const pcHost = new RTCPeerConnection();
  const pcGuest = new RTCPeerConnection();
  pcHost.onicecandidate = (e) => { if (e.candidate) pcGuest.addIceCandidate(e.candidate); };
  pcGuest.onicecandidate = (e) => { if (e.candidate) pcHost.addIceCandidate(e.candidate); };

  const dcHost = pcHost.createDataChannel('inputs', { ordered: false, maxRetransmits: 0 });
  let dcGuestResolve;
  const dcGuestReady = new Promise((r) => { dcGuestResolve = r; });
  pcGuest.ondatachannel = (ev) => { dcGuestResolve(ev.channel); };

  const videoReady = new Promise((resolve) => {
    pcGuest.ontrack = (ev) => {
      video.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
      video.play().then(resolve, resolve);
    };
  });
  for (const t of stream.getTracks()) pcHost.addTrack(t, stream);

  const offer = await pcHost.createOffer();
  await pcHost.setLocalDescription(offer);
  await pcGuest.setRemoteDescription(offer);
  const answer = await pcGuest.createAnswer();
  await pcGuest.setLocalDescription(answer);
  await pcHost.setRemoteDescription(answer);

  const dcGuest = await dcGuestReady;
  await Promise.all([
    videoReady,
    dcGuest.readyState === 'open' ? Promise.resolve() : new Promise((r) => { dcGuest.onopen = r; }),
  ]);

  dcHost.onmessage = (ev) => {
    const val = Number(ev.data);
    hostLoop.setRed(val > 0 ? 235 : 20);
  };

  const probe = document.createElement('canvas');
  probe.width = 16; probe.height = 16;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  await waitForVideoRed(video, probeCtx, false);

  const latencies = [];
  for (let i = 0; i < pulses; i += 1) {
    const wantHigh = i % 2 === 0;
    const t0 = performance.now();
    dcGuest.send(wantHigh ? '1' : '0');
    const tPhoton = await waitForVideoRed(video, probeCtx, wantHigh);
    latencies.push(tPhoton - t0);
    await new Promise((r) => setTimeout(r, 40));
  }

  hostLoop.stop();
  for (const t of stream.getTracks()) t.stop();
  dcHost.close(); dcGuest.close(); pcHost.close(); pcGuest.close();
  video.srcObject = null;
  return { p50Ms: pct(latencies, 0.5), p95Ms: pct(latencies, 0.95), samples: latencies.length };
}

async function measureLiveKitStreamingLatency(livekitUrl, hostToken, guestToken, pulses) {
  const canvas = document.getElementById('latSrc');
  const video = document.getElementById('latDst');
  const hostLoop = startColorHostLoop(canvas);
  const stream = canvas.captureStream(60);
  const [videoTrack] = stream.getVideoTracks();

  const hostRoom = new lk.Room();
  const guestRoom = new lk.Room();

  const videoReady = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('LiveKit guest video track timeout')), 12000);
    guestRoom.on(lk.RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === lk.Track.Kind.Video) {
        clearTimeout(t);
        track.attach(video);
        video.play().then(resolve, resolve);
      }
    });
  });

  await hostRoom.connect(livekitUrl, hostToken);
  await guestRoom.connect(livekitUrl, guestToken);

  hostRoom.on(lk.RoomEvent.DataReceived, (payload) => {
    hostLoop.setRed(payload[0] > 0 ? 235 : 20);
  });

  await hostRoom.localParticipant.publishTrack(videoTrack, {
    name: 'game-video',
    simulcast: false,
    videoEncoding: { maxBitrate: 4_000_000, maxFramerate: 60 },
  });
  await videoReady;
  await new Promise((r) => setTimeout(r, 400));

  const probe = document.createElement('canvas');
  probe.width = 16; probe.height = 16;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  await waitForVideoRed(video, probeCtx, false);

  const latencies = [];
  for (let i = 0; i < pulses; i += 1) {
    const wantHigh = i % 2 === 0;
    const t0 = performance.now();
    await guestRoom.localParticipant.publishData(new Uint8Array([wantHigh ? 1 : 0]), {
      reliable: false,
      topic: 'inputs',
    });
    const tPhoton = await waitForVideoRed(video, probeCtx, wantHigh);
    latencies.push(tPhoton - t0);
    await new Promise((r) => setTimeout(r, 40));
  }

  hostLoop.stop();
  for (const t of stream.getTracks()) t.stop();
  await hostRoom.disconnect();
  await guestRoom.disconnect();
  video.srcObject = null;
  return { p50Ms: pct(latencies, 0.5), p95Ms: pct(latencies, 0.95), samples: latencies.length };
}

globalThis.runG12Bench = async (cfg) => {
  const captureOverhead = await measureHostCaptureOverhead(cfg.captureFrames);
  const directStreaming = await measureDirectStreamingLatency(cfg.pulses);
  const sfuStreaming = await measureLiveKitStreamingLatency(
    cfg.livekitUrl,
    cfg.hostToken,
    cfg.guestToken,
    cfg.pulses,
  );
  return { captureOverhead, directStreaming, sfuStreaming };
};
</script>
</body>
</html>`;

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
  } else if (url === '/worker.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(WORKER_JS);
  } else if (url === '/livekit-sdk.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(livekitSdkBundle);
  } else if (url === '/core/kn_core_webgl2.mjs') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(coreMjs);
  } else if (url === '/core/kn_core_webgl2.wasm') {
    res.writeHead(200, { 'Content-Type': 'application/wasm' });
    res.end(coreWasm);
  } else if (url === '/rom.z64') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(romBytes);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();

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

const launchOpts = {
  headless: true,
  args: ['--use-gl=angle', '--use-angle=metal', '--enable-webgl', '--ignore-gpu-blocklist'],
};
if (process.env.KN_CHROME_CHANNEL) {
  launchOpts.channel = process.env.KN_CHROME_CHANNEL;
} else if (process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')) {
  launchOpts.channel = 'chrome';
}

const browser = await chromium.launch(launchOpts);
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
  const res = await Promise.race([
    page.evaluate((cfg) => globalThis.runG12Bench(cfg), {
      livekitUrl: LIVEKIT_URL,
      hostToken,
      guestToken,
      captureFrames: CAPTURE_FRAMES,
      pulses: LATENCY_PULSES,
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`G12 watchdog timed out after ${WATCHDOG_MS}ms`)), WATCHDOG_MS),
    ),
  ]);

  const effectiveOverheadP95Ms =
    G12_MUTANT === 'overhead' ? res.captureOverhead.overheadP95Ms + 5.0 : res.captureOverhead.overheadP95Ms;
  const effectiveDecodedFrames = G12_MUTANT === 'frozen' ? 1 : res.captureOverhead.decodedNonBlackFrames;
  const streamingDeltaP50Ms = Number(
    (res.sfuStreaming.p50Ms - res.directStreaming.p50Ms + (G12_MUTANT === 'latency' ? 40.0 : 0)).toFixed(3),
  );
  const streamingDeltaP95Ms = Number((res.sfuStreaming.p95Ms - res.directStreaming.p95Ms).toFixed(3));
  const overheadPass = effectiveOverheadP95Ms <= THRESH_HOST_OVERHEAD_P95_MS;
  const decodedPass = effectiveDecodedFrames >= 30;
  const latencyPass = streamingDeltaP50Ms <= THRESH_STREAMING_DELTA_MS;

  const summary = {
    ok: overheadPass && decodedPass && latencyPass,
    rom: ROM_PATH,
    sfuProvider: 'openorange-livekit',
    hostCaptureOverhead: res.captureOverhead,
    directStreamingLatency: res.directStreaming,
    sfuStreamingLatency: res.sfuStreaming,
    streamingLatencyDeltaP50Ms: streamingDeltaP50Ms,
    streamingLatencyDeltaP95Ms: streamingDeltaP95Ms,
    thresholds: {
      maxHostCaptureOverheadP95Ms: THRESH_HOST_OVERHEAD_P95_MS,
      max2pStreamingLatencyDeltaMs: THRESH_STREAMING_DELTA_MS,
    },
  };

  console.log('\n[G12 REAL-ROM CAPTURE OVERHEAD & 2P STREAMING LATENCY RESULT]');
  console.log(JSON.stringify(summary, null, 2));

  assert.ok(
    overheadPass,
    `G12 FAILED: host capture overhead p95=${res.captureOverhead.overheadP95Ms}ms > ${THRESH_HOST_OVERHEAD_P95_MS}ms`,
  );
  assert.ok(
    decodedPass,
    `G12 FAILED: receiver decoded only ${res.captureOverhead.decodedNonBlackFrames} non-black frames (< 30)`,
  );
  assert.ok(
    latencyPass,
    `G12 FAILED: 2P SFU vs Direct streaming latency delta=${streamingDeltaP50Ms}ms > ${THRESH_STREAMING_DELTA_MS}ms`,
  );
  console.log(
    `PASS [G12 Real-ROM]: hostCaptureOverheadP95=${res.captureOverhead.overheadP95Ms}ms (<=1.5ms), decodedFrames=${res.captureOverhead.decodedNonBlackFrames}, 2P streaming latency delta=${streamingDeltaP50Ms}ms (<=25ms).`,
  );
} finally {
  await browser.close();
  server.close();
}
