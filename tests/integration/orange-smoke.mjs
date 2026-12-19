/**
 * OpenOrange + LiveKit + MinIO local/CI self-host smoke test (ADR v3.1 D2, D4, D7, D16).
 * Verifies zero-Cloudflare room create -> WS join (with Origin header) -> LiveKit SFU +
 * fallback TURN credential issuance -> leave -> zero ghost rooms in GET /list.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { WIRE_VERSION } from '../../shared/constants.ts';

const LIVEKIT_URL = process.env.ORANGE_LIVEKIT_URL ?? 'http://127.0.0.1:7880';
const MINIO_HEALTH_URL = process.env.ORANGE_MINIO_URL ?? 'http://127.0.0.1:9000/minio/health/live';
const WORKER_URL = (process.env.ORANGE_WORKER_URL ?? '').replace(/\/+$/, '');
const TEST_ORIGIN = process.env.ORANGE_TEST_ORIGIN ?? 'https://backup.kaillera-next.thesuperhuman.us';
const TIMEOUT_MS = Number(process.env.ORANGE_SMOKE_TIMEOUT_MS ?? '15000');
const ARGS = new Set(process.argv.slice(2));
const REQUIRE_WORKER = ARGS.has('--require-worker');
const SKIP_INFRA = ARGS.has('--skip-infra');

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkEndpoint(name, url) {
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    throw new Error(`${name} (${url}) returned HTTP ${res.status}`);
  }
  console.log(`[orange-smoke] OK ${name}: HTTP ${res.status}`);
  return res;
}

function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    throw new Error('Smoke frame exceeds 65535 bytes');
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function encodeMaskedControlFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  if (payload.length > 125) throw new Error('RFC 6455 control frame payload exceeds 125 bytes');
  const mask = randomBytes(4);
  const header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function decodeServerFrames(buf, fragState) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const fin = (buf[offset] & 0x80) !== 0;
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let cursor = offset + 2;
    if (len === 126) {
      if (cursor + 2 > buf.length) break;
      len = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buf.length) break;
      const bigLen = buf.readBigUInt64BE(cursor);
      if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`WS frame exceeds MAX_SAFE_INTEGER: ${bigLen.toString()}`);
      }
      len = Number(bigLen);
      cursor += 8;
    }
    const maskBytes = masked ? 4 : 0;
    if (cursor + maskBytes + len > buf.length) break;
    const body = buf.subarray(cursor + maskBytes, cursor + maskBytes + len);
    if (opcode === 0x8) {
      messages.push({ type: 'close', data: '' });
    } else if (opcode === 0x9) {
      messages.push({ type: 'ping', data: Buffer.from(body) });
    } else if (opcode === 0x1) {
      if (fin) {
        messages.push({ type: 'text', data: body.toString('utf8') });
      } else {
        fragState.opcode = opcode;
        fragState.chunks = [Buffer.from(body)];
      }
    } else if (opcode === 0x0 && fragState.opcode === 0x1) {
      fragState.chunks.push(Buffer.from(body));
      if (fin) {
        messages.push({ type: 'text', data: Buffer.concat(fragState.chunks).toString('utf8') });
        fragState.opcode = 0;
        fragState.chunks = [];
      }
    }
    offset = cursor + maskBytes + len;
  }
  return { messages, rest: buf.subarray(offset) };
}

function openRawWebSocket(wsUrl, origin) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const mod = parsed.protocol === 'wss:' ? https : http;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'wss:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        Origin: origin,
        'X-Kn-Client-IP': '198.51.100.10',
      },
      timeout: TIMEOUT_MS,
    });
    req.once('error', reject);
    req.once('timeout', () => {
      req.destroy(new Error(`WS upgrade timed out after ${TIMEOUT_MS}ms`));
    });
    req.once('response', (res) => {
      res.resume();
      reject(new Error(`Expected HTTP 101 WS upgrade, got HTTP ${res.statusCode}`));
    });
    req.once('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        reject(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const fragState = { opcode: 0, chunks: [] };
      const waiters = [];
      const queue = [];
      let closedError = null;
      const failWaiters = (err) => {
        if (closedError) return;
        closedError = err;
        while (waiters.length > 0) {
          const w = waiters.shift();
          w.reject(err);
        }
      };
      const pushMessage = (text) => {
        if (waiters.length > 0) {
          const w = waiters.shift();
          w.resolve(text);
        } else {
          queue.push(text);
        }
      };
      socket.on('error', (err) => failWaiters(err instanceof Error ? err : new Error(String(err))));
      socket.on('close', () => failWaiters(new Error('WebSocket closed before expected message')));
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        let decoded;
        try {
          decoded = decodeServerFrames(buffer, fragState);
        } catch (err) {
          failWaiters(err instanceof Error ? err : new Error(String(err)));
          socket.destroy();
          return;
        }
        buffer = decoded.rest;
        for (const msg of decoded.messages) {
          if (msg.type === 'text') pushMessage(msg.data);
          else if (msg.type === 'ping') {
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeMaskedControlFrame(0x0a, msg.data));
            }
          } else if (msg.type === 'close') {
            failWaiters(new Error('WebSocket received close frame'));
          }
        }
      });
      resolve({
        sendJson(obj) {
          socket.write(encodeClientTextFrame(JSON.stringify(obj)));
        },
        nextJson(predicate, timeoutMs = TIMEOUT_MS) {
          return new Promise((resMsg, rejMsg) => {
            let settled = false;
            const settle = (fn, val) => {
              if (settled) return;
              settled = true;
              clearTimeout(deadline);
              fn(val);
            };
            const deadline = setTimeout(() => settle(rejMsg, new Error(`Timed out waiting for WS message`)), timeoutMs);
            const handleRaw = (raw) => {
              let parsedMsg;
              try {
                parsedMsg = JSON.parse(raw);
              } catch (err) {
                settle(rejMsg, new Error(`Invalid JSON from WS: ${err instanceof Error ? err.message : String(err)}`));
                return;
              }
              if (!predicate || predicate(parsedMsg)) {
                settle(resMsg, parsedMsg);
              } else {
                loop();
              }
            };
            const loop = () => {
              if (settled) return;
              if (queue.length > 0) {
                handleRaw(queue.shift());
                return;
              }
              if (closedError) {
                settle(rejMsg, closedError);
                return;
              }
              waiters.push({
                resolve: handleRaw,
                reject: (err) => settle(rejMsg, err),
              });
            };
            loop();
          });
        },
        close() {
          try {
            socket.write(encodeMaskedControlFrame(0x08));
          } catch {
            // Ignore close write errors.
          }
          socket.end();
        },
      });
    });
    req.end();
  });
}

async function runWorkerLifecycle(workerUrl) {
  const healthRes = await checkEndpoint('worker-health', `${workerUrl}/health`);
  const health = await healthRes.json();
  if (!health || health.ok !== true || health.engine !== 'v2') {
    throw new Error(`Unexpected /health payload: ${JSON.stringify(health)}`);
  }

  const listRes = await checkEndpoint('worker-list', `${workerUrl}/list`);
  const initialList = await listRes.json();
  if (!Array.isArray(initialList)) {
    throw new Error(`Expected array from /list, got ${typeof initialList}`);
  }

  await checkEndpoint('worker-coi-sw', `${workerUrl}/coi-sw.js`);

  const preflight = await fetchWithTimeout(`${workerUrl}/api/v2/rooms`, {
    method: 'OPTIONS',
    headers: { Origin: TEST_ORIGIN },
  });
  if (preflight.status !== 204 || preflight.headers.get('access-control-allow-origin') !== TEST_ORIGIN) {
    throw new Error(
      `CORS preflight failed: HTTP ${preflight.status}, ACAO=${preflight.headers.get('access-control-allow-origin')}`,
    );
  }
  console.log(`[orange-smoke] OK cors-preflight: ${TEST_ORIGIN}`);

  const createRes = await fetchWithTimeout(`${workerUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: TEST_ORIGIN,
      'X-Kn-Client-IP': '198.51.100.10',
    },
    body: JSON.stringify({
      roomName: 'Orange Smoke',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
    }),
  });
  if (createRes.status !== 201) {
    throw new Error(`POST /api/v2/rooms failed: HTTP ${createRes.status} ${await createRes.text()}`);
  }
  const created = await createRes.json();
  const roomId = created.roomId;
  if (typeof roomId !== 'string' || roomId.length < 4) {
    throw new Error(`Invalid roomId from POST /api/v2/rooms: ${JSON.stringify(created)}`);
  }
  console.log(`[orange-smoke] OK create-room: ${roomId}`);

  const wsUrl = `${workerUrl.replace(/^http/, 'ws')}/api/v2/rooms/${encodeURIComponent(roomId)}/ws`;
  const smokeRomSha = 'a'.repeat(64);
  const ws1 = await openRawWebSocket(wsUrl, TEST_ORIGIN);
  let ws2 = null;
  try {
    ws1.sendJson({
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'orange-smoke-p1',
      name: 'SmokeHost',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2', 'manual-resync'],
    });
    const joined1 = await ws1.nextJson((m) => m.type === 'joined' || m.type === 'error');
    if (joined1.type !== 'joined' || typeof joined1.reconnectToken !== 'string' || joined1.slot !== 0) {
      throw new Error(`Unexpected P1 WS join reply: ${JSON.stringify(joined1)}`);
    }
    console.log(`[orange-smoke] OK ws-join-p1: slot=${joined1.slot}`);

    ws1.sendJson({ type: 'rom-ready', ready: true, sha256: smokeRomSha, name: 'smoke.z64', size: 1024 });
    const rdy1 = await ws1.nextJson(
      (m) => (m.type === 'room-view' && m.view?.seats?.[0]?.romReady === true) || m.type === 'error',
    );
    if (rdy1.type !== 'room-view') throw new Error(`P1 rom-ready failed: ${JSON.stringify(rdy1)}`);

    ws2 = await openRawWebSocket(wsUrl, TEST_ORIGIN);
    ws2.sendJson({
      type: 'join',
      wireVersion: WIRE_VERSION,
      pid: 'orange-smoke-p2',
      name: 'SmokeGuest',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2', 'manual-resync'],
    });
    const joined2 = await ws2.nextJson((m) => m.type === 'joined' || m.type === 'error');
    if (joined2.type !== 'joined' || joined2.slot !== 1) {
      throw new Error(`Unexpected P2 WS join reply: ${JSON.stringify(joined2)}`);
    }
    console.log(`[orange-smoke] OK ws-join-p2: slot=${joined2.slot}`);

    ws2.sendJson({ type: 'rom-ready', ready: true, sha256: smokeRomSha, name: 'smoke.z64', size: 1024 });
    const rdy2 = await ws2.nextJson(
      (m) => (m.type === 'room-view' && m.view?.seats?.[1]?.romReady === true) || m.type === 'error',
    );
    if (rdy2.type !== 'room-view') throw new Error(`P2 rom-ready failed: ${JSON.stringify(rdy2)}`);

    ws1.sendJson({
      type: 'start-attempt',
      mode: 'rollback',
      delay: 2,
      romSha256: smokeRomSha,
      sessionSaveHash: null,
    });
    const started = await ws1.nextJson(
      (m) => (m.type === 'room-view' && m.view?.state === 'playing') || m.type === 'error',
    );
    if (started.type !== 'room-view') throw new Error(`start-attempt failed: ${JSON.stringify(started)}`);
    console.log('[orange-smoke] OK start-attempt: 2P playing');

    const sfuRes = await fetchWithTimeout(`${workerUrl}/api/v2/sfu/credentials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: TEST_ORIGIN,
        'X-Kn-Client-IP': '198.51.100.10',
      },
      body: JSON.stringify({ roomId, reconnectToken: joined1.reconnectToken }),
    });
    if (sfuRes.status !== 200) {
      throw new Error(`POST /api/v2/sfu/credentials failed: HTTP ${sfuRes.status} ${await sfuRes.text()}`);
    }
    const grant = await sfuRes.json();
    if (grant.provider !== 'livekit' || typeof grant.token !== 'string' || grant.token.split('.').length !== 3) {
      throw new Error(`Expected livekit JWT grant, got: ${JSON.stringify(grant)}`);
    }
    console.log('[orange-smoke] OK sfu-credentials: livekit JWT issued');

    const iceServers = Array.isArray(grant.iceServers) ? grant.iceServers : [];
    const hasTurn = iceServers.some((s) =>
      (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => typeof u === 'string' && /^turns?:/i.test(u)),
    );
    if (process.env.ORANGE_EXPECT_TURN === '1' && !hasTurn) {
      throw new Error(`Expected fallback TURN ICE server in grant: ${JSON.stringify(iceServers)}`);
    }
    if (hasTurn) console.log('[orange-smoke] OK turn-fallback: coturn HMAC TURN ICE server present');
  } finally {
    if (ws2) {
      try {
        ws2.sendJson({ type: 'leave' });
      } catch {
        // Ignore cleanup failure.
      }
      ws2.close();
    }
    try {
      ws1.sendJson({ type: 'leave' });
    } catch {
      // Ignore cleanup failure.
    }
    ws1.close();
  }

  let gone = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const afterRes = await fetchWithTimeout(`${workerUrl}/list`);
    const afterList = await afterRes.json();
    if (Array.isArray(afterList) && !afterList.some((r) => r.room_code === roomId)) {
      gone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!gone) {
    throw new Error(`Ghost room ${roomId} remained in /list after leave (waited 3s)`);
  }
  console.log(`[orange-smoke] OK room-cleanup: ${roomId} gone from /list`);
}

async function main() {
  if (!SKIP_INFRA) {
    await checkEndpoint('livekit', LIVEKIT_URL);
    await checkEndpoint('minio', MINIO_HEALTH_URL);
  }
  if (!WORKER_URL) {
    if (REQUIRE_WORKER) {
      throw new Error('ORANGE_WORKER_URL is required with --require-worker (K4 forbids silent skips)');
    }
    console.log('[orange-smoke] Infra healthy (worker lifecycle skipped because ORANGE_WORKER_URL is unset).');
    return;
  }
  await runWorkerLifecycle(WORKER_URL);
  console.log('[orange-smoke] All OpenOrange stack & lifecycle checks passed.');
}

main().catch((err) => {
  console.error('[orange-smoke] FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
