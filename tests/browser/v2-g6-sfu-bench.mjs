/**
 * Gate G6 Live SFU DataChannel Benchmark Runner (ADR v3.1 D7, G6).
 *
 * Benchmarks real browser WebRTC DataChannels across:
 *   1. 1v1 Direct WebRTC DataChannel (`ordered: false, maxRetransmits: 0`)
 *   2. 4P Full-Mesh WebRTC DataChannels (slot 0 <-> slots 1, 2, 3)
 *   3. OpenOrange + LiveKit SFU (`livekit/livekit-server`, production `LiveKitAdapter` + `signLiveKitJwt`)
 *      - Max surviving message size (asserts >= 65,536 bytes byte-exact via SHA-256)
 *      - 2P SFU vs 1v1 Direct RTT delta (asserts <= 20 ms)
 *      - 4P SFU vs 4P Mesh RTT delta (asserts <= 5 ms)
 *
 * Strictly fail-closed per K4: fails red if LIVEKIT_URL is unreachable or thresholds fail.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';
import { signLiveKitJwt } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LIVEKIT_URL = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ?? 'devkey';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ?? 'devsecret_devsecret_devsecret_32b';
const PING_SAMPLES = Number(process.env.KN_G6_SAMPLES ?? '60');
const WATCHDOG_MS = Number(process.env.KN_WATCHDOG_MS ?? '90000');

const THRESH_MIN_MSG_BYTES = 65_536;
const THRESH_2P_DELTA_MS = 20.0;
const THRESH_4P_DELTA_MS = 5.0;

async function bundleBrowserLiveKit() {
  const result = await esbuild.build({
    entryPoints: [resolve(ROOT, 'web/transport/livekit-adapter.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0].text;
}

const livekitBundleJs = await bundleBrowserLiveKit();

// Verify LiveKit HTTP endpoint is reachable before launching browsers (fail-closed K4).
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

const HTML_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>G6 SFU DataChannel Bench</title></head>
<body>
<script type="module">
import { LiveKitAdapter } from '/livekit-adapter.js';

const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(3));
};

async function sha256Hex(u8) {
  const buf = await crypto.subtle.digest('SHA-256', u8);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function createDirectPair(ordered, maxRetransmits) {
  const pcA = new RTCPeerConnection();
  const pcB = new RTCPeerConnection();
  pcA.onicecandidate = (e) => { if (e.candidate) pcB.addIceCandidate(e.candidate); };
  pcB.onicecandidate = (e) => { if (e.candidate) pcA.addIceCandidate(e.candidate); };

  const dcInit = ordered ? { ordered: true } : { ordered: false, maxRetransmits };
  const dcA = pcA.createDataChannel('inputs', dcInit);
  dcA.binaryType = 'arraybuffer';

  let resolveB;
  const dcBPromise = new Promise((r) => { resolveB = r; });
  pcB.ondatachannel = (e) => {
    e.channel.binaryType = 'arraybuffer';
    resolveB(e.channel);
  };

  const offer = await pcA.createOffer();
  await pcA.setLocalDescription(offer);
  await pcB.setRemoteDescription(offer);
  const answer = await pcB.createAnswer();
  await pcB.setLocalDescription(answer);
  await pcA.setRemoteDescription(answer);

  const dcB = await dcBPromise;
  await Promise.all([
    dcA.readyState === 'open' ? Promise.resolve() : new Promise((r) => { dcA.onopen = r; }),
    dcB.readyState === 'open' ? Promise.resolve() : new Promise((r) => { dcB.onopen = r; }),
  ]);
  return { pcA, pcB, dcA, dcB };
}

async function measureDirectRtt(samples) {
  const { pcA, pcB, dcA, dcB } = await createDirectPair(false, 0);
  try {
    dcB.onmessage = (ev) => { dcB.send(ev.data); };
    const rtts = [];
    for (let i = 0; i < samples; i += 1) {
      const payload = new Uint8Array(48);
      new DataView(payload.buffer).setUint32(0, i, true);
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Direct RTT timeout at sample ' + i)), 5000);
        dcA.onmessage = (ev) => {
          const dv = new DataView(ev.data instanceof ArrayBuffer ? ev.data : ev.data.buffer);
          if (dv.getUint32(0, true) === i) {
            clearTimeout(timer);
            resolve();
          }
        };
        dcA.send(payload);
      });
      rtts.push(performance.now() - t0);
    }
    return { p50Ms: pct(rtts, 0.5), p95Ms: pct(rtts, 0.95), samples: rtts.length };
  } finally {
    dcA.close(); dcB.close(); pcA.close(); pcB.close();
  }
}

async function measureMesh4pRtt(samples) {
  // 4-player full mesh: slot 0 connected directly to slots 1, 2, 3 (plus background cross-links 1-2, 1-3, 2-3).
  const pairs = [];
  const starFrom0 = [];
  for (let i = 0; i < 4; i += 1) {
    for (let j = i + 1; j < 4; j += 1) {
      const p = await createDirectPair(false, 0);
      pairs.push(p);
      if (i === 0) {
        p.dcB.onmessage = (ev) => { p.dcB.send(ev.data); };
        starFrom0.push(p);
      }
    }
  }
  try {
    const rtts = [];
    for (let s = 0; s < samples; s += 1) {
      const payload = new Uint8Array(48);
      new DataView(payload.buffer).setUint32(0, s, true);
      const t0 = performance.now();
      await Promise.all(starFrom0.map((p) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('4P mesh RTT timeout at sample ' + s)), 5000);
        p.dcA.onmessage = (ev) => {
          const dv = new DataView(ev.data instanceof ArrayBuffer ? ev.data : ev.data.buffer);
          if (dv.getUint32(0, true) === s) {
            clearTimeout(timer);
            resolve();
          }
        };
        p.dcA.send(payload);
      })));
      rtts.push(performance.now() - t0);
    }
    return { p50Ms: pct(rtts, 0.5), p95Ms: pct(rtts, 0.95), samples: rtts.length };
  } finally {
    for (const p of pairs) { p.dcA.close(); p.dcB.close(); p.pcA.close(); p.pcB.close(); }
  }
}

async function connectLiveKitAdapters(livekitUrl, roomId, tokens) {
  const adapters = [];
  for (let slot = 0; slot < tokens.length; slot += 1) {
    const adapter = new LiveKitAdapter({ localSlot: slot });
    await adapter.connect({
      provider: 'livekit',
      roomId,
      attemptId: 1,
      slot,
      canPublishMedia: slot === 0,
      canSendInputs: true,
      endpointUrl: livekitUrl,
      token: tokens[slot],
    });
    adapters.push(adapter);
  }
  // Wait briefly for SFU participant discovery / WebRTC DataChannel establishment across peers.
  await new Promise((r) => setTimeout(r, 800));
  return adapters;
}

async function measureLiveKitRtt(livekitUrl, roomId, tokens, samples) {
  const adapters = await connectLiveKitAdapters(livekitUrl, roomId, tokens);
  const peerCount = adapters.length - 1;
  try {
    for (let slot = 1; slot < adapters.length; slot += 1) {
      adapters[slot].onInputs((fromSlot, payload) => {
        // Only echo slot 0's probes; ignore peer echoes to avoid broadcast amplification storms.
        if (fromSlot !== 0) return;
        const echo = new Uint8Array(payload.byteLength);
        echo.set(payload);
        echo[4] = slot; // Tag responder slot
        adapters[slot].sendInputs(echo);
      });
    }

    // Warmup handshake until all remote slots are receiving and echoing.
    const warmDeadline = performance.now() + 8000;
    let warmed = false;
    while (!warmed && performance.now() < warmDeadline) {
      const seen = new Set();
      const unsub = adapters[0].onInputs((_from, data) => {
        if (data.byteLength >= 8 && new DataView(data.buffer, data.byteOffset).getUint32(0, true) === 0xffffffff) {
          seen.add(data[4]);
        }
      });
      const probe = new Uint8Array(16);
      new DataView(probe.buffer).setUint32(0, 0xffffffff, true);
      adapters[0].sendInputs(probe);
      await new Promise((r) => setTimeout(r, 250));
      unsub();
      if (seen.size >= peerCount) warmed = true;
    }
    if (!warmed) throw new Error('LiveKit SFU DataChannel peers did not establish echo within 8s');

    const rtts = [];
    for (let i = 0; i < samples; i += 1) {
      const payload = new Uint8Array(48);
      new DataView(payload.buffer).setUint32(0, i + 1, true);
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        const seen = new Set();
        const timer = setTimeout(() => {
          unsub();
          reject(new Error('LiveKit RTT timeout at sample ' + i + ' (seen=' + seen.size + '/' + peerCount + ')'));
        }, 5000);
        const unsub = adapters[0].onInputs((_from, data) => {
          if (data.byteLength < 8) return;
          const seq = new DataView(data.buffer, data.byteOffset).getUint32(0, true);
          if (seq === i + 1) {
            seen.add(data[4]);
            if (seen.size >= peerCount) {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          }
        });
        adapters[0].sendInputs(payload);
      });
      rtts.push(performance.now() - t0);
    }
    return { p50Ms: pct(rtts, 0.5), p95Ms: pct(rtts, 0.95), samples: rtts.length };
  } finally {
    for (const a of adapters) a.disconnect();
  }
}

async function probeLiveKitMaxMessageSize(livekitUrl, roomId, tokens) {
  // Probe single-message survival across 16 KiB, 32 KiB, 64 KiB (65,536 B), and 128 KiB over reliable DataChannel.
  const lk = await import('/livekit-sdk.js');
  const roomA = new lk.Room();
  const roomB = new lk.Room();
  await roomA.connect(livekitUrl, tokens[0]);
  await roomB.connect(livekitUrl, tokens[1]);
  await new Promise((r) => setTimeout(r, 600));
  try {
    const sizes = [16384, 32768, 65536, 131072];
    const results = [];
    let maxSurvivingBytes = 0;
    for (const sz of sizes) {
      const buf = new Uint8Array(sz);
      for (let i = 0; i < sz; i += 1) buf[i] = (i * 31 + sz) & 0xff;
      const expectedHash = await sha256Hex(buf);
      let ok = false;
      let errMsg = null;
      try {
        const recvPromise = new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            roomB.off(lk.RoomEvent.DataReceived, handler);
            reject(new Error('timeout waiting for ' + sz + 'B payload'));
          }, 5000);
          const handler = (payload) => {
            if (payload.byteLength === sz) {
              clearTimeout(t);
              roomB.off(lk.RoomEvent.DataReceived, handler);
              resolve(payload);
            }
          };
          roomB.on(lk.RoomEvent.DataReceived, handler);
        });
        await roomA.localParticipant.publishData(buf, { reliable: true, topic: 'g6-size-probe' });
        const received = await recvPromise;
        const actualHash = await sha256Hex(received);
        ok = actualHash === expectedHash;
        if (!ok) errMsg = 'sha256 mismatch';
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      results.push({ bytes: sz, ok, error: errMsg });
      if (ok && sz > maxSurvivingBytes) maxSurvivingBytes = sz;
    }
    return { maxSurvivingBytes, probes: results };
  } finally {
    await Promise.all([roomA.disconnect(), roomB.disconnect()]);
  }
}

globalThis.runG6Bench = async (cfg) => {
  const direct2p = await measureDirectRtt(cfg.samples);
  const mesh4p = await measureMesh4pRtt(cfg.samples);
  const livekit2p = await measureLiveKitRtt(cfg.livekitUrl, cfg.room2p, cfg.tokens2p, cfg.samples);
  const livekit4p = await measureLiveKitRtt(cfg.livekitUrl, cfg.room4p, cfg.tokens4p, cfg.samples);
  const sizeProbe = await probeLiveKitMaxMessageSize(cfg.livekitUrl, cfg.roomSize, cfg.tokensSize);
  return { direct2p, mesh4p, livekit2p, livekit4p, sizeProbe };
};
</script>
</body>
</html>`;

const livekitSdkBundle = (
  await esbuild.build({
    stdin: {
      contents: "export * from 'livekit-client';",
      resolveDir: ROOT,
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  })
).outputFiles[0].text;

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
  } else if (url === '/livekit-adapter.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(livekitBundleJs);
  } else if (url === '/livekit-sdk.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(livekitSdkBundle);
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();

async function mintTokens(roomId, count) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + 600;
  const out = [];
  for (let slot = 0; slot < count; slot += 1) {
    out.push(
      await signLiveKitJwt({
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        req: { roomId, attemptId: 1, slot, role: slot === 0 ? 'host' : 'player' },
        perms: { canPublishMedia: slot === 0, canSendInputs: true },
        nowSec,
        expSec,
      }),
    );
  }
  return out;
}

const suffix = Date.now().toString(36).toUpperCase().slice(-6);
const room2p = `G62P${suffix}`;
const room4p = `G64P${suffix}`;
const roomSize = `G6SZ${suffix}`;
const [tokens2p, tokens4p, tokensSize] = await Promise.all([
  mintTokens(room2p, 2),
  mintTokens(room4p, 4),
  mintTokens(roomSize, 2),
]);

const launchOpts = { headless: true };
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
    page.evaluate((cfg) => globalThis.runG6Bench(cfg), {
      livekitUrl: LIVEKIT_URL,
      samples: PING_SAMPLES,
      room2p,
      room4p,
      roomSize,
      tokens2p,
      tokens4p,
      tokensSize,
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`G6 watchdog timed out after ${WATCHDOG_MS}ms`)), WATCHDOG_MS),
    ),
  ]);

  const delta2pP50Ms = Number((res.livekit2p.p50Ms - res.direct2p.p50Ms).toFixed(3));
  const delta2pP95Ms = Number((res.livekit2p.p95Ms - res.direct2p.p95Ms).toFixed(3));
  const delta4pP50Ms = Number((res.livekit4p.p50Ms - res.mesh4p.p50Ms).toFixed(3));
  const delta4pP95Ms = Number((res.livekit4p.p95Ms - res.mesh4p.p95Ms).toFixed(3));

  const sizePass = res.sizeProbe.maxSurvivingBytes >= THRESH_MIN_MSG_BYTES;
  const rtt2pPass = delta2pP50Ms <= THRESH_2P_DELTA_MS;
  const rtt4pPass = delta4pP50Ms <= THRESH_4P_DELTA_MS;

  const summary = {
    ok: sizePass && rtt2pPass && rtt4pPass,
    provider: 'openorange-livekit',
    livekitUrl: LIVEKIT_URL,
    maxSurvivingMsgBytes: res.sizeProbe.maxSurvivingBytes,
    sizeProbes: res.sizeProbe.probes,
    direct2pRtt: res.direct2p,
    livekit2pRtt: res.livekit2p,
    delta2pP50Ms,
    delta2pP95Ms,
    mesh4pRtt: res.mesh4p,
    livekit4pRtt: res.livekit4p,
    delta4pP50Ms,
    delta4pP95Ms,
    thresholds: {
      minSurvivingMsgBytes: THRESH_MIN_MSG_BYTES,
      max2pSfuVsDirectRttDeltaMs: THRESH_2P_DELTA_MS,
      max4pSfuVsMeshRttDeltaMs: THRESH_4P_DELTA_MS,
    },
  };

  console.log('\n[G6 OPENORANGE + LIVEKIT SFU BENCHMARK RESULT]');
  console.log(JSON.stringify(summary, null, 2));

  assert.ok(sizePass, `G6 FAILED: maxSurvivingMsgBytes=${res.sizeProbe.maxSurvivingBytes} < ${THRESH_MIN_MSG_BYTES}`);
  assert.ok(rtt2pPass, `G6 FAILED: 2P SFU vs Direct RTT delta=${delta2pP50Ms}ms > ${THRESH_2P_DELTA_MS}ms`);
  assert.ok(rtt4pPass, `G6 FAILED: 4P SFU vs Mesh RTT delta=${delta4pP50Ms}ms > ${THRESH_4P_DELTA_MS}ms`);
  console.log(
    `PASS [G6 OpenOrange+LiveKit]: maxMsg=${res.sizeProbe.maxSurvivingBytes}B (>=65536B), 2P delta=${delta2pP50Ms}ms (<=20ms), 4P delta=${delta4pP50Ms}ms (<=5ms).`,
  );
} finally {
  await browser.close();
  server.close();
}
