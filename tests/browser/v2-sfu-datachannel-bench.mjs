/**
 * Gate G6 Live SFU DataChannel Benchmark Runner (ADR v3.1 D7, G6).
 *
 * Benchmarks real browser WebRTC DataChannels across:
 *   1. 1v1 Direct WebRTC DataChannel (`ordered: false, maxRetransmits: 0`)
 *   2. 4P Full-Mesh WebRTC DataChannels (slot 0 <-> slots 1, 2, 3)
 *   3. SFU (`KN_G6_SFU=livekit` | `cloudflare-realtime` | `loopback`)
 *      - `livekit`: OpenOrange + LiveKit SFU (`livekit/livekit-server`, production `LiveKitAdapter` + `signLiveKitJwt`)
 *      - `cloudflare-realtime`: Cloudflare Realtime SFU (production `CfRealtimeAdapter` + either direct
 *        `SfuCredentialBroker.proxyCloudflareRealtime` or live Worker `/api/v2/sfu/cf/*` via `CF_REALTIME_WORKER_URL`)
 *      - Max surviving control-message size: valid `ControlMessageSchema` messages (`confirmed-hash` carrying a
 *        64 KiB `pageHashesB64`), byte-exact via SHA-256, asserted >= 65,536 bytes.
 *      - A real transfer through the production `ResumableTransferSender` / `ResumableTransferReceiver`
 *        (16 KiB chunks, `bufferedAmount` high/low-water backpressure, final SHA-256) over BOTH the SFU adapter and a
 *        real reliable DataChannel; every message is validated by `ControlMessageSchema` on send and receive.
 *      - 2P SFU vs 1v1 Direct RTT delta (asserts <= 20 ms)
 *      - 4P SFU vs 4P Mesh RTT delta (asserts <= 5 ms)
 *
 * Strictly fail-closed per K4: red if LIVEKIT_URL is unreachable, CF Realtime credentials/endpoint are missing or
 * invalid, an input is invalid, or any threshold fails.
 *
 * `KN_G6_SFU=loopback` swaps ONLY the SFU server for an in-page loopback relay of real PeerConnections
 * (tests/browser/lib-loopback-sfu.mjs) so the runner and its mutants can be exercised where no SFU is reachable.
 * Its numbers are NOT G6 evidence (see the banner it prints).
 *
 * Seeded K4 negative controls (`KN_G6_MUTANT`), each a real logic bug in the measured path (see v2-sfu-datachannel-bench-page.mjs):
 *   size | rtt | drop-chunk | corrupt-byte | skip-ack
 */
import assert from 'node:assert/strict';
import { SfuCredentialBroker, signLiveKitJwt } from '../../worker/src/sfu/provider.ts';
import { provisionCfWorkerRoom } from './lib-cf-worker-room.mjs';
import {
  failClosed,
  HTML_TYPE,
  JS_TYPE,
  launchGateChromium,
  readChoiceEnv,
  readMutantEnv,
  readNumberEnv,
  ROOT,
  startGateServer,
  withWatchdog,
} from './lib-gate-common.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import esbuild from 'esbuild';

const LIVEKIT_URL = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ?? 'devkey';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ?? 'devsecret_devsecret_devsecret_32b';
const CF_REALTIME_ENDPOINT = process.env.CF_REALTIME_ENDPOINT ?? 'https://rtc.live.cloudflare.com/v1';
const CF_REALTIME_APP_ID = (process.env.CF_REALTIME_APP_ID ?? '').trim();
const CF_REALTIME_API_TOKEN = (process.env.CF_REALTIME_API_TOKEN ?? '').trim();
const CF_REALTIME_WORKER_URL = (process.env.CF_REALTIME_WORKER_URL ?? '').trim();
const PING_SAMPLES = readNumberEnv('KN_G6_SAMPLES', 60, 1);
const WATCHDOG_MS = readNumberEnv('KN_WATCHDOG_MS', 90_000, 1000);
// The floor must sit well above the sender's 256 KiB high-water mark: a payload that never exceeds it can finish
// without ever pausing, and the transfer check requires at least one backpressure pause.
const TRANSFER_BYTES = readNumberEnv('KN_G6_TRANSFER_BYTES', 2 * 1024 * 1024, 16 * 65_536);
const TRANSFER_TIMEOUT_MS = readNumberEnv('KN_G6_TRANSFER_TIMEOUT_MS', 20_000, 1000);
const SFU_BACKEND = readChoiceEnv('KN_G6_SFU', ['livekit', 'cloudflare-realtime', 'loopback'], 'livekit');
const MUTANT = readMutantEnv('KN_G6_MUTANT', ['size', 'rtt', 'drop-chunk', 'corrupt-byte', 'skip-ack']);
const LOOPBACK = SFU_BACKEND === 'loopback';
const IS_CF = SFU_BACKEND === 'cloudflare-realtime';
const IS_LIVEKIT = SFU_BACKEND === 'livekit';
const LOOPBACK_MAX_PACKET_BYTES = 64_000; // LiveKit's reliable data packet cap, enforced by the loopback hub

const THRESH_MIN_MSG_BYTES = 65_536;
const THRESH_2P_DELTA_MS = 20.0;
const THRESH_4P_DELTA_MS = 5.0;
const LIVEKIT_HEALTH_TIMEOUT_MS = 10_000;
const CF_HTTP_TIMEOUT_MS = 15_000;
const MAX_CF_PROXY_BODY_BYTES = 512 * 1024;

function isLocalHttpEndpoint(rawUrl) {
  const host = new URL(rawUrl).hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

let cfBroker = null;
let cfWorkerBaseUrl = '';
if (LOOPBACK) {
  console.error(
    '*** KN_G6_SFU=loopback: NO real SFU is involved. This run exercises the runner and its mutants only; ' +
      'its numbers are NOT G6 evidence. ***',
  );
} else if (IS_CF) {
  const hasAnyDirectCred = Boolean(CF_REALTIME_APP_ID || CF_REALTIME_API_TOKEN);
  if (hasAnyDirectCred || !CF_REALTIME_WORKER_URL) {
    if (!CF_REALTIME_APP_ID || !CF_REALTIME_API_TOKEN) {
      failClosed(
        'Cloudflare Realtime SFU requires CF_REALTIME_APP_ID and CF_REALTIME_API_TOKEN (or CF_REALTIME_WORKER_URL).',
      );
    }
    let parsedEndpoint;
    try {
      parsedEndpoint = new URL(CF_REALTIME_ENDPOINT);
    } catch {
      failClosed(`CF_REALTIME_ENDPOINT is not a valid URL (got "${CF_REALTIME_ENDPOINT}").`);
    }
    if (parsedEndpoint.protocol !== 'https:' && parsedEndpoint.protocol !== 'http:') {
      failClosed(`CF_REALTIME_ENDPOINT must use http:// or https:// (got "${CF_REALTIME_ENDPOINT}").`);
    }
    cfBroker = new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: CF_REALTIME_ENDPOINT,
      cfRealtimeAppId: CF_REALTIME_APP_ID,
      cfRealtimeApiToken: CF_REALTIME_API_TOKEN,
      fetchFn: (input, init) => {
        const timeoutSig = AbortSignal.timeout(CF_HTTP_TIMEOUT_MS);
        const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSig]) : timeoutSig;
        return fetch(input, { ...init, signal });
      },
    });
  } else {
    let parsedWorker;
    try {
      parsedWorker = new URL(CF_REALTIME_WORKER_URL);
    } catch {
      failClosed(`CF_REALTIME_WORKER_URL is not a valid URL (got "${CF_REALTIME_WORKER_URL}").`);
    }
    if (parsedWorker.protocol !== 'https:' && parsedWorker.protocol !== 'http:') {
      failClosed(`CF_REALTIME_WORKER_URL must use http:// or https:// (got "${CF_REALTIME_WORKER_URL}").`);
    }
    cfWorkerBaseUrl = parsedWorker.origin + parsedWorker.pathname.replace(/\/+$/, '');
  }
} else {
  // Verify the LiveKit HTTP endpoint is reachable before launching browsers (fail-closed K4).
  // A server that accepts the connection but never answers must fail closed, not hang the runner (AGENTS.md:24).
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

// One bundle so the page, the adapter and the transfer code share a single `ControlMessageSchema` instance.
const transportBundleJs = (
  await esbuild.build({
    stdin: {
      contents: `
        export { CfRealtimeAdapter } from './web/transport/cf-realtime-adapter.ts';
        export { LiveKitAdapter } from './web/transport/livekit-adapter.ts';
        export {
          ResumableTransferReceiver,
          ResumableTransferSender,
          computeSha256Hex,
          DEFAULT_HIGH_WATER_BYTES,
          DEFAULT_LOW_WATER_BYTES,
          DEFAULT_TRANSFER_CHUNK_BYTES,
        } from './web/transport/resumable-transfer.ts';
        export { ControlMessageSchema } from './shared/protocol/control-schemas.ts';
      `,
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  })
).outputFiles[0].text;

const HTML_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>G6 SFU DataChannel Bench</title></head>
<body><script type="module" src="/v2-sfu-datachannel-bench-page.mjs"></script></body>
</html>`;

async function handleCfProxy(req, res, urlPath) {
  if ((!cfBroker && !cfWorkerBaseUrl) || !urlPath.startsWith('/cf-sfu/')) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  if (req.method !== 'POST' && req.method !== 'PUT') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }
  const subpath = urlPath.slice('/cf-sfu/'.length);
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_CF_PROXY_BODY_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Request body too large' }));
      return;
    }
    chunks.push(chunk);
  }
  const bodyText = Buffer.concat(chunks).toString('utf8');
  try {
    let upstream;
    if (cfWorkerBaseUrl) {
      const headers = { 'Content-Type': req.headers['content-type'] ?? 'application/json' };
      if (typeof req.headers.authorization === 'string' && req.headers.authorization.length > 0) {
        headers.Authorization = req.headers.authorization;
      }
      upstream = await fetch(`${cfWorkerBaseUrl}/api/v2/sfu/cf/${subpath}`, {
        method: req.method,
        headers,
        body: bodyText,
        signal: AbortSignal.timeout(CF_HTTP_TIMEOUT_MS),
      });
    } else {
      upstream = await cfBroker.proxyCloudflareRealtime(subpath, bodyText);
    }
    const respText = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
    });
    res.end(respText);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: `Cloudflare Realtime proxy error: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
  }
}

const read = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');
const server = await startGateServer(
  {
    '/': { type: HTML_TYPE, body: HTML_PAGE },
    '/kn-transport.js': { type: JS_TYPE, body: transportBundleJs },
    '/lib-loopback-sfu.mjs': { type: JS_TYPE, body: read('tests/browser/lib-loopback-sfu.mjs') },
    '/v2-sfu-datachannel-bench-page.mjs': {
      type: JS_TYPE,
      body: read('tests/browser/v2-sfu-datachannel-bench-page.mjs'),
    },
  },
  { isolation: false, onUnhandled: IS_CF ? handleCfProxy : undefined },
);

async function mintTokens(roomId, count) {
  if (IS_CF) return Array.from({ length: count }, () => '');
  const nowSec = Math.floor(Date.now() / 1000);
  const out = [];
  for (let slot = 0; slot < count; slot += 1) {
    out.push(
      await signLiveKitJwt({
        apiKey: LIVEKIT_API_KEY,
        apiSecret: LIVEKIT_API_SECRET,
        req: { roomId, attemptId: 1, slot, role: slot === 0 ? 'host' : 'player' },
        perms: { canPublishMedia: slot === 0, canSendInputs: true },
        nowSec,
        expSec: nowSec + 600,
      }),
    );
  }
  return out;
}

const suffix = Date.now().toString(36).toUpperCase().slice(-6);
const transferPass = (t) =>
  t.status === 'complete' &&
  t.shaOk &&
  t.byteExact &&
  t.receivedBytes === t.payloadBytes &&
  t.pauses >= 1 && // the real sender's bufferedAmount high-water backpressure must have engaged
  t.maxBufferedObserved <= t.highWaterBytes + 32_768; // ... and held (never more than one max chunk past high-water)

const providerName = IS_CF ? 'cloudflare-realtime' : 'openorange-livekit';

let browser;
let failure = null;
const roomCleanups = [];
try {
  let room2p = `G62P${suffix}`;
  let room4p = `G64P${suffix}`;
  let roomSize = `G6SZ${suffix}`;
  let tokens2p;
  let tokens4p;
  let tokensSize;
  let cfIceServers =
    IS_CF && !isLocalHttpEndpoint(CF_REALTIME_ENDPOINT) ? [{ urls: 'stun:stun.cloudflare.com:3478' }] : [];
  if (cfWorkerBaseUrl) {
    const [pSize, p2p, p4p] = await Promise.all([
      provisionCfWorkerRoom(cfWorkerBaseUrl, 2),
      provisionCfWorkerRoom(cfWorkerBaseUrl, 2),
      provisionCfWorkerRoom(cfWorkerBaseUrl, 4),
    ]);
    roomCleanups.push(pSize.cleanup, p2p.cleanup, p4p.cleanup);
    roomSize = pSize.roomId;
    room2p = p2p.roomId;
    room4p = p4p.roomId;
    tokensSize = pSize.tokens;
    tokens2p = p2p.tokens;
    tokens4p = p4p.tokens;
    if (p2p.iceServers.length > 0) cfIceServers = p2p.iceServers;
    else if (!isLocalHttpEndpoint(cfWorkerBaseUrl)) cfIceServers = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    else cfIceServers = [];
  } else {
    [tokens2p, tokens4p, tokensSize] = await Promise.all([
      mintTokens(room2p, 2),
      mintTokens(room4p, 4),
      mintTokens(roomSize, 2),
    ]);
  }
  browser = await launchGateChromium();
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[G6 pageerror]', e.message));
  await page.goto(`${server.baseUrl}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof globalThis.runG6Bench === 'function', null, { timeout: 15_000 });
  const res = await withWatchdog(
    page.evaluate((cfg) => globalThis.runG6Bench(cfg), {
      sfuBackend: SFU_BACKEND,
      livekitUrl: LIVEKIT_URL,
      cfProxyUrl: IS_CF ? `${server.baseUrl}/cf-sfu` : null,
      cfIceServers,
      loopback: LOOPBACK,
      loopbackMaxPacketBytes: LOOPBACK_MAX_PACKET_BYTES,
      mutant: MUTANT,
      samples: PING_SAMPLES,
      transferBytes: TRANSFER_BYTES,
      transferTimeoutMs: TRANSFER_TIMEOUT_MS,
      room2p,
      room4p,
      roomSize,
      tokens2p,
      tokens4p,
      tokensSize,
    }),
    WATCHDOG_MS,
    'G6',
  );

  const { size, sfuTransfer, directTransfer } = res.control;
  const delta2pP50Ms = Number((res.sfu2p.p50Ms - res.direct2p.p50Ms).toFixed(3));
  const delta2pP95Ms = Number((res.sfu2p.p95Ms - res.direct2p.p95Ms).toFixed(3));
  const delta4pP50Ms = Number((res.sfu4p.p50Ms - res.mesh4p.p50Ms).toFixed(3));
  const delta4pP95Ms = Number((res.sfu4p.p95Ms - res.mesh4p.p95Ms).toFixed(3));

  const sizePass = size.maxSurvivingMsgBytes >= THRESH_MIN_MSG_BYTES;
  const rtt2pPass = delta2pP50Ms <= THRESH_2P_DELTA_MS;
  const rtt4pPass = delta4pP50Ms <= THRESH_4P_DELTA_MS;
  const sfuTransferPass = transferPass(sfuTransfer);
  const directTransferPass = transferPass(directTransfer);

  const summary = {
    ok: sizePass && rtt2pPass && rtt4pPass && sfuTransferPass && directTransferPass,
    provider: providerName,
    sfuBackend: SFU_BACKEND,
    notGateEvidence: LOOPBACK,
    mutant: MUTANT || null,
    livekitUrl: IS_LIVEKIT ? LIVEKIT_URL : null,
    cfRealtimeEndpoint: IS_CF ? cfWorkerBaseUrl || CF_REALTIME_ENDPOINT : null,
    maxSurvivingMsgBytes: size.maxSurvivingMsgBytes,
    sizeProbes: size.probes,
    sfuTransfer,
    directTransfer,
    direct2pRtt: res.direct2p,
    sfu2pRtt: res.sfu2p,
    delta2pP50Ms,
    delta2pP95Ms,
    mesh4pRtt: res.mesh4p,
    sfu4pRtt: res.sfu4p,
    delta4pP50Ms,
    delta4pP95Ms,
    loopbackHubs: res.loopbackHubs,
    thresholds: {
      minSurvivingMsgBytes: THRESH_MIN_MSG_BYTES,
      max2pSfuVsDirectRttDeltaMs: THRESH_2P_DELTA_MS,
      max4pSfuVsMeshRttDeltaMs: THRESH_4P_DELTA_MS,
    },
  };

  console.log(`\n[G6 ${providerName.toUpperCase()} SFU BENCHMARK RESULT]`);
  console.log(JSON.stringify(summary, null, 2));

  // Evaluate every assertion (not just the first) so a red run names each violated threshold.
  const violations = [];
  if (!sizePass) violations.push(`maxSurvivingMsgBytes=${size.maxSurvivingMsgBytes} < ${THRESH_MIN_MSG_BYTES}`);
  for (const [name, t, pass] of [
    ['SFU', sfuTransfer, sfuTransferPass],
    ['direct DataChannel', directTransfer, directTransferPass],
  ]) {
    if (!pass) {
      violations.push(
        `${name} resumable transfer ${t.status} (received ${t.receivedBytes}/${t.payloadBytes} B, shaOk=${t.shaOk}, byteExact=${t.byteExact}, pauses=${t.pauses}, maxBuffered=${t.maxBufferedObserved})`,
      );
    }
  }
  if (!rtt2pPass) violations.push(`2P SFU vs Direct RTT delta=${delta2pP50Ms}ms > ${THRESH_2P_DELTA_MS}ms`);
  if (!rtt4pPass) violations.push(`4P SFU vs Mesh RTT delta=${delta4pP50Ms}ms > ${THRESH_4P_DELTA_MS}ms`);
  assert.equal(violations.length, 0, `G6 FAILED: ${violations.join('; ')}`);
  const label = LOOPBACK
    ? 'G6 LOOPBACK STAND-IN, NOT GATE EVIDENCE'
    : IS_CF
      ? 'G6 Cloudflare-Realtime'
      : 'G6 OpenOrange+LiveKit';
  console.log(
    `PASS [${label}]: maxMsg=${size.maxSurvivingMsgBytes}B (>=65536B), transfer ${sfuTransfer.payloadBytes}B sfu=${sfuTransfer.throughputMiBps}MiB/s direct=${directTransfer.throughputMiBps}MiB/s sha-exact, 2P delta=${delta2pP50Ms}ms (<=20ms), 4P delta=${delta4pP50Ms}ms (<=5ms).`,
  );
} catch (err) {
  failure = err;
  console.error(
    `G6 FAILED${MUTANT ? ` (seeded mutant "${MUTANT}")` : ''}: ${err instanceof Error ? err.message : String(err)}`,
  );
} finally {
  if (browser) await browser.close();
  await Promise.allSettled(roomCleanups.map((fn) => fn()));
  server.close();
}
process.exit(failure ? 1 : 0);
