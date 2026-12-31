/**
 * Authenticated Cloudflare Realtime Worker room provisioner for Gate G6 (ADR v3.1 D7, G6).
 *
 * Opens private unlisted V2 rooms on a live Worker (e.g. `kaillera-next-v2.cloudflare-rxi8d.workers.dev`),
 * joins `playerCount` player WebSockets with the Worker's own `Origin`, verifies `/api/v2/sfu/credentials`
 * returns `provider === 'cloudflare-realtime'`, and returns `{ roomId, tokens, iceServers, cleanup }`.
 *
 * Strictly zero external dependencies (uses Node `http`/`https`/`crypto`) and fail-closed on every step.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeClientFrame(opcode, payloadBuf) {
  const mask = randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65_536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function parseServerFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let hdr = 2;
    if (len === 126) {
      if (offset + 4 > buf.length) break;
      len = buf.readUInt16BE(offset + 2);
      hdr = 4;
    } else if (len === 127) {
      if (offset + 10 > buf.length) break;
      const bigLen = buf.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(16 * 1024 * 1024)) throw new Error('WebSocket frame exceeds 16 MiB bound');
      len = Number(bigLen);
      hdr = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + hdr + maskLen + len > buf.length) break;
    let payload = buf.subarray(offset + hdr + maskLen, offset + hdr + maskLen + len);
    if (masked) {
      const mask = buf.subarray(offset + hdr, offset + hdr + 4);
      const unmasked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
      payload = unmasked;
    }
    frames.push({ fin, opcode, payload });
    offset += hdr + maskLen + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function openRawWebSocket(wsUrl, origin, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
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
      },
      timeout: timeoutMs,
    });
    req.once('error', reject);
    req.once('timeout', () => req.destroy(new Error(`WS upgrade timed out after ${timeoutMs}ms`)));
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
      let fragChunks = [];
      let fragOpcode = 0;
      const waiters = [];
      const queue = [];
      let closedError = null;
      const failWaiters = (err) => {
        if (closedError) return;
        closedError = err;
        while (waiters.length > 0) waiters.shift().reject(err);
      };
      const pushText = (text) => {
        if (waiters.length > 0) waiters.shift().resolve(text);
        else queue.push(text);
      };
      const handleChunk = (chunk) => {
        try {
          buffer = Buffer.concat([buffer, chunk]);
          const { frames, rest } = parseServerFrames(buffer);
          buffer = Buffer.from(rest);
          for (const frame of frames) {
            if (frame.opcode === 0x8) {
              failWaiters(new Error('WebSocket closed by server'));
              socket.end();
              return;
            }
            if (frame.opcode === 0x9) {
              if (!socket.destroyed) socket.write(encodeClientFrame(0xa, frame.payload));
              continue;
            }
            if (frame.opcode === 0x1 || frame.opcode === 0x0) {
              if (frame.opcode === 0x1) fragChunks = [frame.payload];
              else fragChunks.push(frame.payload);
              fragOpcode = frame.opcode === 0x1 ? 0x1 : fragOpcode;
              if (frame.fin && fragOpcode === 0x1) {
                pushText(Buffer.concat(fragChunks).toString('utf8'));
                fragChunks = [];
                fragOpcode = 0;
              }
            }
          }
        } catch (err) {
          failWaiters(err instanceof Error ? err : new Error(String(err)));
          socket.destroy();
        }
      };
      socket.on('data', handleChunk);
      socket.on('error', (err) => failWaiters(err instanceof Error ? err : new Error(String(err))));
      socket.on('close', () => failWaiters(new Error('WebSocket closed')));
      if (buffer.length > 0) handleChunk(Buffer.alloc(0));
      resolve({
        sendJson(obj) {
          if (socket.destroyed) throw new Error('WebSocket already closed');
          socket.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
        },
        nextJson(deadlineMs) {
          if (queue.length > 0) return Promise.resolve(JSON.parse(queue.shift()));
          if (closedError) return Promise.reject(closedError);
          return new Promise((resMsg, rejMsg) => {
            const waiter = {
              resolve: (text) => {
                clearTimeout(timer);
                resMsg(JSON.parse(text));
              },
              reject: (err) => {
                clearTimeout(timer);
                rejMsg(err);
              },
            };
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(waiter);
              if (idx >= 0) waiters.splice(idx, 1);
              rejMsg(new Error(`WS message timed out after ${deadlineMs}ms`));
            }, deadlineMs);
            waiters.push(waiter);
          });
        },
        close() {
          if (!socket.destroyed) {
            try {
              socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
            } catch {
              // ignore write errors during teardown
            }
            socket.end();
            setTimeout(() => socket.destroy(), 250).unref();
          }
        },
      });
    });
    req.end();
  });
}

function normalizeWorkerBase(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`CF_REALTIME_WORKER_URL must use http:// or https:// (got "${rawUrl}").`);
  }
  return { baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''), origin: parsed.origin };
}

export async function provisionCfWorkerRoom(workerBaseUrl, playerCount, timeoutMs = 15_000) {
  const { baseUrl, origin } = normalizeWorkerBase(workerBaseUrl);
  const wsBase = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
  const createRes = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomName: `G6 CF Bench ${playerCount}P`,
      mode: 'rollback',
      listed: false,
      captureAllowed: false,
      sfuProvider: 'cloudflare-realtime',
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!createRes.ok) {
    throw new Error(`Worker room creation failed (HTTP ${createRes.status}): ${await createRes.text()}`);
  }
  const created = await createRes.json();
  const roomId = typeof created?.roomId === 'string' ? created.roomId : '';
  if (!roomId) throw new Error('Worker room creation response missing roomId');

  const sockets = [];
  const cleanup = async () => {
    for (const sock of sockets) {
      try {
        sock.sendJson({ type: 'leave' });
      } catch {
        // ignore send errors during teardown
      }
    }
    await new Promise((r) => setTimeout(r, 150));
    for (const sock of sockets) sock.close();
  };

  try {
    const tokens = Array.from({ length: playerCount }, () => '');
    const nonce = randomBytes(4).toString('hex');
    for (let i = 0; i < playerCount; i += 1) {
      const ws = await openRawWebSocket(`${wsBase}/api/v2/rooms/${encodeURIComponent(roomId)}/ws`, origin, timeoutMs);
      sockets.push(ws);
      ws.sendJson({
        type: 'join',
        wireVersion: 2,
        pid: `g6-cf-${nonce}-${i}`,
        name: `G6P${i}`,
        role: 'player',
        sfuOnlyPreferred: true,
        capabilities: ['sab', 'webgl2'],
      });
      const deadline = Date.now() + timeoutMs;
      let joined = null;
      while (!joined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out waiting for joined reply on slot ${i} (room ${roomId})`);
        const msg = await ws.nextJson(remaining);
        if (msg?.type === 'error') throw new Error(`Worker WS join error (room ${roomId}): ${JSON.stringify(msg)}`);
        if (msg?.type === 'joined') joined = msg;
      }
      if (typeof joined.slot !== 'number' || typeof joined.reconnectToken !== 'string') {
        throw new Error(`Worker joined reply missing slot/reconnectToken: ${JSON.stringify(joined)}`);
      }
      tokens[joined.slot] = joined.reconnectToken;
    }
    if (tokens.some((tok) => !tok)) {
      throw new Error(`Incomplete reconnectToken slots for room ${roomId}`);
    }

    const credRes = await fetch(`${baseUrl}/api/v2/sfu/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomId,
        reconnectToken: tokens[0],
        preferredProvider: 'cloudflare-realtime',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!credRes.ok) {
      throw new Error(`Worker SFU credentials failed (HTTP ${credRes.status}): ${await credRes.text()}`);
    }
    const grant = await credRes.json();
    if (grant?.provider !== 'cloudflare-realtime') {
      throw new Error(`Expected provider="cloudflare-realtime", got "${String(grant?.provider)}"`);
    }
    const iceServers = Array.isArray(grant?.iceServers) ? grant.iceServers : [];
    return { roomId, tokens, iceServers, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
