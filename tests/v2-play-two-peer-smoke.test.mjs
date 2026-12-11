import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createLocalWorkerHarness, createWorkerApp } from '../worker/src/index.ts';
import { buildResponseHeaders } from '../worker/src/http/headers.ts';
import { SfuCredentialBroker } from '../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const wsFrame = (op, data) =>
  Buffer.concat([
    data.byteLength < 126
      ? Buffer.from([0x80 | op, data.byteLength])
      : Buffer.from([0x80 | op, 126, data.byteLength >> 8, data.byteLength & 0xff]),
    data,
  ]);

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const dl = new Promise((r) => ((timer = setTimeout(() => (onTimeout?.(), r()), ms)), timer.unref()));
  return Promise.race([Promise.resolve(promise).catch(() => {}), dl]).finally(() => clearTimeout(timer));
}

function decodeWsFrames(buf) {
  const frames = [];
  for (let off = 0; off + 2 <= buf.length;) {
    const [b0, b1] = [buf[off], buf[off + 1]];
    let [len, pos] = [b1 & 0x7f, off + 2];
    if (len === 126) {
      if (pos + 2 > buf.length) return { frames, rest: Buffer.from(buf.subarray(off)) };
      len = buf.readUInt16BE(pos);
      pos += 2;
    }
    const mLen = (b1 & 0x80) !== 0 ? 4 : 0;
    if (len === 127 || pos + mLen + len > buf.length) return { frames, rest: Buffer.from(buf.subarray(off)) };
    const data = Buffer.from(buf.subarray(pos + mLen, pos + mLen + len));
    if (mLen) for (let i = 0; i < data.length; i += 1) data[i] ^= buf[pos + (i & 3)];
    frames.push({ opcode: b0 & 0x0f, data });
    off = pos + mLen + len;
  }
  return { frames, rest: Buffer.alloc(0) };
}

function createTwoPeerServer() {
  let now = Date.now();
  let cfSeq = 0;
  let dcSeq = 10;
  const secret = 'two-peer-smoke-secret-0123456789abcdef';
  const conns = new Map();
  const guestJoins = [];
  const sendJson = (sock, msg) =>
    !sock.destroyed && sock.writable && sock.write(wsFrame(0x1, Buffer.from(JSON.stringify(msg))));
  const broadcast = (roomId, msgs) => msgs.forEach((m) => conns.get(roomId)?.forEach((c) => sendJson(c.socket, m)));
  const harness = createLocalWorkerHarness(secret, {
    nowMs: () => now,
    onRoomBroadcast: (roomId, ev) => broadcast(roomId, [ev]),
  });
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
    cfRealtimeAppId: 'app-smoke',
    cfRealtimeApiToken: 'tok-smoke',
    nowSec: () => Math.floor(now / 1000),
    cfRealtimeIssuer: async (r) => ({
      endpointUrl: 'https://rtc.live.cloudflare.com/v1/apps/app-smoke/sessions/new',
      token: `cf-${r.roomId}-${r.slot}`,
    }),
    fetchFn: async (i, init) => {
      if (String(i).endsWith('/sessions/new')) return Response.json({ sessionId: `cf-smoke-${++cfSeq}` });
      if (String(i).endsWith('/datachannels/new')) {
        const reqDcs = JSON.parse(String(init?.body ?? '{}')).dataChannels ?? [];
        return Response.json({
          dataChannels: reqDcs.map((ch) => {
            const row = { location: ch.location, dataChannelName: ch.dataChannelName, id: dcSeq++ };
            if (ch.sessionId) row.sessionId = ch.sessionId;
            return row;
          }),
        });
      }
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0\r\n' } });
    },
  });
  const app = createWorkerApp({
    tokenSigningSecret: secret,
    ipHashSalt: `${secret}0123456789`,
    adminKey: secret,
    isProd: false,
    nowMs: () => now,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    krecBucket: harness.krecBucket,
    sfuBroker,
  });

  let seq = Promise.resolve();
  let nextConnId = 1;
  const enqueueRoom = (fn) => ((seq = seq.then(fn, fn).catch(() => {})), seq);
  const closeConn = (roomId, connId) =>
    enqueueRoom(async () => {
      const roomDo = harness.rooms.get(roomId);
      if (roomDo)
        broadcast(roomId, (await roomDo.handleSocketClose(connId, (now = Math.max(now + 1, Date.now())))).broadcasts);
    });

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;
    if (path.startsWith('/api/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
      const r = await app.fetch(new Request(reqUrl.toString(), { method: req.method, headers: req.headers, body }));
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    const disk = resolve(ROOT, path.startsWith('/workers/') ? `web/static/dist/${path.slice(9)}` : `web${path}`);
    if (!disk.startsWith(resolve(ROOT, 'web'))) return res.writeHead(403).end();
    try {
      const body = readFileSync(disk);
      const ext = extname(disk);
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        ...buildResponseHeaders(path, ext === '.html'),
      });
      return res.end(body);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      return res.end('not found');
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const m = /^\/api\/v2\/rooms\/([A-Za-z0-9]+)\/ws$/.exec(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    const key = req.headers['sec-websocket-key'];
    const roomDo = m ? harness.rooms.get(m[1]) : undefined;
    if (!m || !roomDo || typeof key !== 'string') return socket.destroy();
    const roomId = m[1];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const entry = { connId: `c-${nextConnId++}`, pid: null, socket, buf: Buffer.alloc(0), manualClose: false };
    if (!conns.has(roomId)) conns.set(roomId, new Set());
    conns.get(roomId).add(entry);
    const onData = (chunk) => {
      const parsed = decodeWsFrames(Buffer.concat([entry.buf, chunk]));
      entry.buf = parsed.rest;
      for (const f of parsed.frames) {
        if (f.opcode === 0x9) socket.write(wsFrame(0xa, f.data));
        else if (f.opcode === 0x8) socket.end(wsFrame(0x8, Buffer.alloc(0)));
        else if (f.opcode === 0x1) {
          const text = f.data.toString('utf8');
          const msg = JSON.parse(text);
          if (msg.type === 'join') entry.pid = msg.pid;
          void enqueueRoom(async () => {
            const out = await roomDo.handleWsMessage(entry.connId, text, (now = Math.max(now + 1, Date.now())));
            if (msg.type === 'join' && msg.pid === 'p-bob') {
              guestJoins.push({ token: msg.reconnectToken ?? null, ok: out.ok && out.reply?.type === 'joined' });
            }
            sendJson(socket, out.reply);
            broadcast(roomId, out.broadcasts);
          });
        }
      }
    };
    if (head?.length) onData(head);
    socket.on('data', onData);
    socket.on(
      'close',
      () => (conns.get(roomId)?.delete(entry), !entry.manualClose && void closeConn(roomId, entry.connId)),
    );
  });

  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      done({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        guestJoins,
        getView: (roomId) => harness.rooms.get(roomId)?.getView(now) ?? Promise.resolve(null),
        forceCloseGuest1012: async (roomId) => {
          const target = [...(conns.get(roomId) ?? [])].find((c) => c.pid === 'p-bob');
          assert.ok(target, 'expected active Bob WS before 1012 close');
          target.manualClose = true;
          conns.get(roomId)?.delete(target);
          target.socket.end(wsFrame(0x8, Buffer.from([0x03, 0xf4])));
          await closeConn(roomId, target.connId);
        },
        close: () => {
          for (const set of conns.values()) for (const c of set) c.socket.destroy();
          server.closeAllConnections?.();
          return withTimeout(new Promise((r) => server.close(() => r())), 3_000);
        },
      });
    }),
  );
}

test(
  'real 2-page RoomDO Playwright smoke: room creation, 2P lobby parity, and 1012 token reconnect',
  { timeout: 25_000 },
  async (t) => {
    let srv = null,
      browserServer = null,
      browser = null;
    const contexts = [];
    t.after(async () => {
      while (contexts.length > 0) await withTimeout(contexts.pop().close(), 3_000);
      const [b, bs] = [browser, browserServer];
      browser = browserServer = null;
      if (b || bs)
        await withTimeout(Promise.all([b?.close(), bs?.close()]), 5_000, () => {
          try {
            bs?.process()?.kill('SIGKILL');
          } catch {}
        });
      await srv?.close();
    });

    srv = await createTwoPeerServer();
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = process.env.KN_CHROMIUM || (existsSync(macChrome) ? macChrome : undefined);
    const launchOpts = {
      headless: true,
      timeout: 15_000,
      args: process.platform === 'linux' ? ['--disable-dev-shm-usage'] : [],
    };
    if (executablePath) launchOpts.executablePath = executablePath;
    browserServer = await chromium.launchServer(launchOpts);
    browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: 15_000 });

    const roomBody = JSON.stringify({ roomName: 'Two Peer Arena', mode: 'rollback', listed: true });
    const createRes = await fetch(`${srv.baseUrl}/api/v2/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: roomBody,
    });
    assert.equal(createRes.status, 201);
    const { roomId } = await createRes.json();

    const openPeer = async (pid, name) => {
      const ctx = await browser.newContext();
      contexts.push(ctx);
      const page = await ctx.newPage();
      const errors = [];
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      page.on('pageerror', (err) => errors.push(String(err)));
      await page.addInitScript(() => {
        globalThis.__knCspViolations = [];
        document.addEventListener('securitypolicyviolation', (ev) =>
          globalThis.__knCspViolations.push(`${ev.violatedDirective}:${ev.blockedURI}`),
        );
      });
      await page.goto(`${srv.baseUrl}/play/play-v2.html?room=${roomId}&pid=${pid}&name=${name}`, {
        waitUntil: 'load',
        timeout: 10_000,
      });
      return { page, errors };
    };
    const waitBoth = (fn) =>
      Promise.all([host.page, guest.page].map((p) => p.waitForFunction(fn, undefined, { timeout: 10_000 })));
    const snapPeer = () => {
      const hc = document.getElementById('host-controls');
      const hcShown = Boolean(
        hc && !hc.hidden && !hc.classList.contains('hidden') && getComputedStyle(hc).display !== 'none',
      );
      const slots = [0, 1, 2, 3].map((i) => ({
        name: document.querySelector(`#player-list [data-slot="${i}"] .name`)?.textContent ?? '',
        text: document.querySelector(`#player-list [data-slot="${i}"]`)?.textContent ?? '',
      }));
      return {
        room: document.getElementById('room-display')?.textContent ?? '',
        hcShown,
        slots,
        csp: [...globalThis.__knCspViolations],
      };
    };

    const host = await openPeer('p-alice', 'Alice');
    await host.page.waitForFunction(
      (id) =>
        document.getElementById('room-display')?.textContent === id &&
        document.querySelector('#player-list [data-slot="0"] .name')?.textContent?.includes('Alice'),
      roomId,
      { timeout: 10_000 },
    );
    const guest = await openPeer('p-bob', 'Bob');
    await waitBoth(
      () =>
        document.querySelector('#player-list [data-slot="0"] .name')?.textContent?.includes('Alice') &&
        document.querySelector('#player-list [data-slot="1"] .name')?.textContent?.includes('Bob'),
    );
    const [h1, g1] = [await host.page.evaluate(snapPeer), await guest.page.evaluate(snapPeer)];
    assert.deepEqual([h1.room, h1.hcShown, g1.room, g1.hcShown], [roomId, true, roomId, false]);

    await srv.forceCloseGuest1012(roomId);
    for (const end = Date.now() + 8_000; srv.guestJoins.length < 2 && Date.now() < end;)
      await new Promise((r) => setTimeout(r, 50));
    const reJoin = srv.guestJoins[1];
    assert.ok(reJoin?.ok && typeof reJoin.token === 'string' && reJoin.token.length > 20, '1012 reconnect accepted');
    const serverView = await srv.getView(roomId);
    assert.equal(serverView?.seats[1]?.pid, 'p-bob');
    assert.equal(serverView?.seats[1]?.connected, true);
    await waitBoth(
      () =>
        document.querySelector('#player-list [data-slot="1"] .name')?.textContent?.includes('Bob') &&
        !document.querySelector('#player-list [data-slot="1"]')?.textContent?.includes('Disconnected') &&
        !document.querySelector('#player-list [data-slot="1"]')?.className.includes('disconnected') &&
        !document.querySelector('#player-list [data-slot="2"] .name')?.textContent?.includes('Bob'),
    );
    const [h2, g2] = [await host.page.evaluate(snapPeer), await guest.page.evaluate(snapPeer)];
    assert.ok(
      h2.slots[0].name.includes('Alice') && h2.slots[1].name.includes('Bob') && g2.slots[1].name.includes('Bob'),
    );
    assert.equal(h2.slots[1].text.includes('Disconnected') || g2.slots[1].text.includes('Disconnected'), false);
    assert.equal(h2.slots[2].name.includes('Bob') || h2.slots[3].name.includes('Bob'), false);
    assert.deepEqual([host.errors, guest.errors, h2.csp, g2.csp], [[], [], [], []]);
  },
);
