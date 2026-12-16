import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createLocalWorkerHarness, createWorkerApp, resetIsolateCachesForTest } from '../../worker/src/index.ts';
import { createInMemoryR2Bucket } from '../../worker/src/http/worker-bindings.ts';
import { SfuCredentialBroker } from '../../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MIME = Object.fromEntries(
  '.html=text/html; charset=utf-8,.js=application/javascript; charset=utf-8,.mjs=application/javascript; charset=utf-8,.css=text/css; charset=utf-8,.wasm=application/wasm,.json=application/json; charset=utf-8,.svg=image/svg+xml,.png=image/png,.jpg=image/jpeg,.woff2=font/woff2'
    .split(',')
    .map((s) => {
      const i = s.indexOf('=');
      return [s.slice(0, i), s.slice(i + 1)];
    }),
);
export const DESKTOP_PROFILE = { viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false };
export const IPHONE_TOUCH_PROFILE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true,
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, onTo) => {
  let t;
  const dl = new Promise((r) => ((t = setTimeout(() => (onTo?.(), r()), ms)), t.unref()));
  return Promise.race([Promise.resolve(p).catch(() => {}), dl]).finally(() => clearTimeout(t));
};

export async function launchParityBrowser(extraArgs = []) {
  const gpu =
    process.platform === 'darwin'
      ? // Software OpenH264 avoids macOS VideoToolbox H.264 encode stall on headless/locked displays while keeping Metal WebGL2.
        ['--use-gl=angle', '--use-angle=metal', '--enable-webgl', '--disable-accelerated-video-encode']
      : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'];
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const exe = process.env.KN_CHROMIUM || process.env.KN_CHROME_PATH || (existsSync(mac) ? mac : '');
  const root = typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : [];
  const args = [
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--autoplay-policy=no-user-gesture-required',
    '--ignore-gpu-blocklist',
    ...gpu,
    ...root,
    ...extraArgs,
  ];
  const opts = { headless: true, timeout: 15_000, args };
  if (exe) opts.executablePath = exe;
  return chromium.launch(opts);
}

export async function createParityContext(browser, profile = 'desktop') {
  const context = await browser.newContext(profile === 'touch' ? IPHONE_TOUCH_PROFILE : DESKTOP_PROFILE);
  const checks = [];
  const openPage = async () => {
    const [page, errors, cspViolations] = [await context.newPage(), [], []];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.exposeFunction('__knCsp', (dir) => cspViolations.push(dir));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (ev) =>
        globalThis.__knCsp?.(`${ev.violatedDirective}:${ev.blockedURI}`),
      );
    });
    const getCsp = () => Promise.resolve([...cspViolations]);
    const assertClean = async (l = 'page') => assert.deepEqual([errors, cspViolations], [[], []], `${l} clean`);
    checks.push(assertClean);
    return { page, errors, cspViolations, getCspViolations: getCsp, assertClean };
  };
  const first = await openPage();
  return {
    context,
    ...first,
    openPage,
    assertAllClean: () => Promise.all(checks.map((fn, i) => fn(`page[${i}]`))),
    close: () => withTimeout(context.close(), 3_000),
  };
}
export const createDesktopContext = (browser) => createParityContext(browser, 'desktop');
export const createTouchContext = (browser) => createParityContext(browser, 'touch');

async function dispatchTouch(page, x0, y0, x1, y1, steps, stepDelayMs, holdEndMs, onHold) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
  const pt = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  try {
    await send('touchStart', pt(x0, y0));
    for (let i = 1; i <= steps; i += 1) {
      if (stepDelayMs > 0) await sleep(stepDelayMs);
      await send('touchMove', pt(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps));
    }
    if (holdEndMs > 0) await sleep(holdEndMs);
    if (onHold) await onHold();
    await send('touchEnd', []);
  } finally {
    await cdp.detach().catch(() => {});
  }
}
export const cdpTouchTap = (page, x, y, { holdMs = 80, onHold } = {}) =>
  dispatchTouch(page, x, y, x, y, 0, 0, holdMs, onHold);
export const cdpTouchDrag = (page, x0, y0, x1, y1, { steps = 6, stepDelayMs = 16, holdEndMs = 0, onHold } = {}) =>
  dispatchTouch(page, x0, y0, x1, y1, steps, stepDelayMs, holdEndMs, onHold);

const buildTestCoreWorker = (mutant) => `const MUTANT = ${JSON.stringify(mutant)};
let gen = 0, canvas = null, ctx = null, sab = null, attemptId = 0, slot = 0, delay = 2, players = 1, frame = 0, paused = false, stopped = false, timer = null;
const readSab = () => { if (!sab) return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }; for (let i = 0; i < 64; i += 1) { const s1 = Atomics.load(sab, 0); if (s1 & 1) continue; const [h, lx, ly, cx, cy] = [Atomics.load(sab, 1) & 0xffff, Atomics.load(sab, 3), Atomics.load(sab, 4), Atomics.load(sab, 5), Atomics.load(sab, 6)]; if (Atomics.load(sab, 0) !== s1) continue; const [lat, lc] = [Atomics.exchange(sab, 2, 0) & 0xffff, Atomics.exchange(sab, 8, 0)]; return { buttons: (h | lat) & 0xffff, lx: MUTANT === 'zero-stick' ? 0 : lx, ly: MUTANT === 'zero-stick' ? 0 : ly, cx: cx === 0 && (lc & 0x10000) ? ((lc & 0xff) << 24) >> 24 : cx, cy: cy === 0 && (lc & 0x20000) ? (((lc >>> 8) & 0xff) << 24) >> 24 : cy }; } return { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 }; };
const draw = () => { if (!ctx || !canvas) return; ctx.fillStyle = 'hsl(' + ((frame * 7) % 360) + ',75%,45%)'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#fff'; ctx.fillRect((frame * 9) % Math.max(1, canvas.width - 80), (frame * 5) % Math.max(1, canvas.height - 80), 80, 80); };
const step = () => { timer = null; if (stopped || paused) return; frame += 1; draw(); postMessage({ kind: 'local-input', generation: gen, attemptId, slot, startFrame: frame + delay, ackFrame: frame, frames: [readSab()] }); if (frame % 15 === 0) { const hash = (frame * 2654435761) >>> 0; postMessage({ kind: 'stats', generation: gen, frame, rollbacks: 0, fps: 60, confirmedFrame: frame, confirmedHash: hash }); if (players > 1) postMessage({ kind: 'confirmed-hash', generation: gen, attemptId, frame, hash }); } timer = setTimeout(step, 16); };
self.onmessage = async ({ data: m }) => {
  if (m.kind === 'boot') { [gen, canvas, attemptId, slot, delay] = [m.generation, m.canvas, m.attemptId, m.localSlot, m.delayFrames || 0]; players = ((m.activeSlotMask & 1) + ((m.activeSlotMask >> 1) & 1) + ((m.activeSlotMask >> 2) & 1) + ((m.activeSlotMask >> 3) & 1)) || 1; sab = m.inputSab ? new Int32Array(m.inputSab, 0, 9) : null; ctx = canvas.getContext('2d'); draw(); postMessage({ kind: 'ready', generation: gen, frame: 0, numPlayers: players, activeSlotMask: m.activeSlotMask }); timer = setTimeout(step, 16); }
  else if (m.generation === gen) { if (m.kind === 'pause') { paused = true; clearTimeout(timer); timer = null; } else if (m.kind === 'resume') { if (!stopped) { paused = false; if (!timer) timer = setTimeout(step, 16); } } else if (m.kind === 'capture-frame') { try { const c = new OffscreenCanvas(Math.max(1, Math.min(m.maxWidth || 640, 640)), Math.max(1, Math.min(m.maxHeight || 480, 480))); c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height); const jpegBytes = await (await c.convertToBlob({ type: 'image/jpeg', quality: Math.min(0.7, m.quality || 0.7) })).arrayBuffer(); postMessage({ kind: 'captured-frame', generation: gen, requestId: m.requestId, frame, jpegBytes }, [jpegBytes]); } catch { postMessage({ kind: 'captured-frame', generation: gen, requestId: m.requestId, frame, jpegBytes: null }); } } else if (m.kind === 'export-checkpoint-snapshot') { const snap = new Uint8Array(16); new DataView(snap.buffer).setInt32(8, frame, true); postMessage({ kind: 'checkpoint-snapshot-exported', generation: gen, requestId: m.requestId, frame, snapshotBytes: snap }, [snap.buffer]); } else if (m.kind === 'install-resync-snapshot') postMessage({ kind: 'resync-snapshot-installed', generation: gen, requestId: m.requestId, frame: m.targetFrame ?? frame, ok: true }); else if (m.kind === 'sample-render-hash') postMessage({ kind: 'render-hash', generation: gen, requestId: m.requestId, hash: (frame ^ 0x12345678) >>> 0 }); else if (m.kind === 'query-frontier') postMessage({ kind: 'frontier', generation: gen, requestId: m.requestId, departedSlot: m.departedSlot, highestContiguousFrame: frame }); else if (m.kind === 'stop') { stopped = true; clearTimeout(timer); timer = null; postMessage({ kind: 'stopped', generation: gen, contextLost: false }); } }
};`;

const wsFrame = (op, d) => {
  const n = d.byteLength;
  return Buffer.concat([Buffer.from(n < 126 ? [0x80 | op, n] : [0x80 | op, 126, n >> 8, n & 0xff]), d]);
};
function decodeWsFrames(buf) {
  const frames = [];
  for (let off = 0, b0, b1, len, pos, mLen, data; off + 2 <= buf.length; off = pos + mLen + len) {
    [b0, b1, len, pos] = [buf[off], buf[off + 1], buf[off + 1] & 0x7f, off + 2];
    if (len === 126) {
      if (pos + 2 > buf.length) return { frames, rest: Buffer.from(buf.subarray(off)) };
      [len, pos] = [buf.readUInt16BE(pos), pos + 2];
    }
    mLen = (b1 & 0x80) !== 0 ? 4 : 0;
    if ((b1 & 0x7f) === 127 || pos + mLen + len > buf.length) return { frames, rest: Buffer.from(buf.subarray(off)) };
    data = Buffer.from(buf.subarray(pos + mLen, pos + mLen + len));
    if (mLen) for (let i = 0; i < data.length; i += 1) data[i] ^= buf[pos + (i & 3)];
    frames.push({ opcode: b0 & 0x0f, data });
  }
  return { frames, rest: Buffer.alloc(0) };
}

function makeAssetFetcher(useRealCore, workerJs) {
  const [webDist, coreDist] = [resolve(ROOT, 'web/dist'), resolve(ROOT, 'core/dist')];
  return async (req) => {
    const p = new URL(req.url).pathname;
    if (!useRealCore && p === '/workers/v2-core-worker.js')
      return new Response(req.method === 'HEAD' ? null : workerJs, {
        status: 200,
        headers: { 'Content-Type': MIME['.js'] },
      });
    let disk = resolve(webDist, p.replace(/^\/+/, ''));
    if (!disk.startsWith(`${webDist}/`) && disk !== webDist) return new Response('Forbidden', { status: 403 });
    const coreFile = p.startsWith('/core/') ? resolve(coreDist, p.slice(6)) : '';
    if (useRealCore && !existsSync(disk) && coreFile.startsWith(`${coreDist}/`)) disk = coreFile;
    try {
      const body = req.method === 'HEAD' ? null : readFileSync(disk);
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': MIME[extname(disk)] ?? 'application/octet-stream' },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  };
}

function wrapSqliteAsD1(db) {
  const toRow = (raw) => {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' || typeof v === 'number' || v === null || v instanceof Uint8Array) out[k] = v;
    }
    return out;
  };
  return {
    prepare(query) {
      let bound = [];
      const stmt = {
        bind: (...values) => ((bound = values), stmt),
        all: async () => ({
          results: db
            .prepare(query)
            .all(...bound)
            .map(toRow),
        }),
        run: async () => (db.prepare(query).run(...bound), { success: true }),
      };
      return stmt;
    },
  };
}

function openMigratedParityDb() {
  const db = new DatabaseSync(':memory:');
  for (const dir of ['server/migrations', 'worker/migrations']) {
    const entries = readdirSync(resolve(ROOT, dir)).sort();
    for (const f of entries) {
      if (!f.endsWith('.sql')) continue;
      db.exec(readFileSync(resolve(ROOT, dir, f), 'utf8'));
    }
  }
  return db;
}

export async function startParityServer({ useRealCore = false, mutant = '', relay = null } = {}) {
  resetIsolateCachesForTest();
  let [now, cfSeq, dcSeq, nextConnId, port, activeRelay, seq] = [Date.now(), 0, 10, 1, 0, relay, Promise.resolve()];
  const [secret, conns, sockets] = ['parity-harness-secret-0123456789abcdef', new Map(), new Set()];
  const cfBase = 'https://rtc.live.cloudflare.com/v1';
  const tick = () => (now = Math.max(now + 1, Date.now()));
  const sendJson = (sock, msg) =>
    msg && !sock.destroyed && sock.writable && sock.write(wsFrame(0x1, Buffer.from(JSON.stringify(msg))));
  const broadcast = (roomId, msgs) => msgs.forEach((m) => conns.get(roomId)?.forEach((c) => sendJson(c.socket, m)));
  const unicast = (roomId, items) =>
    items?.forEach((u) =>
      conns.get(roomId)?.forEach((c) => c.connId === u.connectionId && sendJson(c.socket, u.payload)),
    );
  const harness = createLocalWorkerHarness(secret, {
    nowMs: () => now,
    onRoomBroadcast: (r, ev) => broadcast(r, [ev]),
  });
  const sqliteDb = openMigratedParityDb();
  const db = wrapSqliteAsD1(sqliteDb);
  const ogPreviewsBucket = createInMemoryR2Bucket(() => now);
  const fallbackSfu = async (u, init) => {
    if (String(u).endsWith('/sessions/new')) return Response.json({ sessionId: `cf-parity-${++cfSeq}` });
    if (!String(u).endsWith('/datachannels/new'))
      return Response.json({ sessionDescription: { type: 'answer', sdp: 'v=0\r\n' } });
    const dcs = JSON.parse(String(init?.body ?? '{}')).dataChannels ?? [];
    return Response.json({ dataChannels: dcs.map((c) => Object.assign({}, c, { id: dcSeq++ })) });
  };
  const sfuBroker = new SfuCredentialBroker({
    primaryProvider: 'cloudflare-realtime',
    cfRealtimeEndpoint: cfBase,
    cfRealtimeAppId: 'app-parity',
    cfRealtimeApiToken: 'tok-parity',
    nowSec: () => Math.floor(now / 1000),
    cfRealtimeIssuer: async (r) => ({
      endpointUrl: `${cfBase}/apps/app-parity/sessions/new`,
      token: `cf-${r.roomId}-${r.slot}`,
    }),
    fetchFn: (u, init) => (activeRelay ? activeRelay.fetch(u, init) : fallbackSfu(u, init)),
    cfRealtimeSessionCloser: (sid) => activeRelay?.closeSession?.(sid),
  });
  const app = createWorkerApp({
    tokenSigningSecret: secret,
    ipHashSalt: `${secret}0123456789`,
    adminKey: secret,
    isProd: false,
    nowMs: () => now,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    db,
    krecBucket: harness.krecBucket,
    ogPreviewsBucket,
    sfuBroker,
    assetsFetcher: makeAssetFetcher(useRealCore, useRealCore ? '' : buildTestCoreWorker(mutant)),
  });
  const enqueue = (fn) => ((seq = seq.then(fn, fn).catch(() => {})), seq);
  const closeConn = (id, e) =>
    !e.closed &&
    ((e.closed = true),
    enqueue(async () =>
      broadcast(id, (await harness.rooms.get(id)?.handleSocketClose(e.connId, tick()))?.broadcasts ?? []),
    ));
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${port}`}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
    const r = await app.fetch(new Request(reqUrl.toString(), { method: req.method, headers: req.headers, body }));
    res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s))));
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const m = /^\/(?:api\/v2\/rooms|ws)\/([A-Za-z0-9]+)(?:\/ws)?$/.exec(path);
    const [key, roomDo] = [req.headers['sec-websocket-key'], m ? harness.rooms.get(m[1]) : undefined];
    if (!m || !roomDo || typeof key !== 'string') return socket.destroy();
    const roomId = m[1];
    const acc = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`,
    );
    const entry = { connId: `c-${nextConnId++}`, socket, buf: Buffer.alloc(0), closed: false };
    if (!conns.has(roomId)) conns.set(roomId, new Set());
    conns.get(roomId).add(entry);
    const onData = (chunk) => {
      const parsed = decodeWsFrames(Buffer.concat([entry.buf, chunk]));
      entry.buf = parsed.rest;
      for (const f of parsed.frames) {
        if (f.opcode === 0x9) socket.write(wsFrame(0xa, f.data));
        else if (f.opcode === 0x8) socket.end(wsFrame(0x8, Buffer.alloc(0)));
        else if (f.opcode === 0x1)
          void enqueue(async () => {
            const out = await roomDo.handleWsMessage(entry.connId, f.data.toString('utf8'), tick());
            if (out.reply) sendJson(socket, out.reply);
            broadcast(roomId, out.broadcasts);
            unicast(roomId, out.unicasts);
          });
      }
    };
    if (head?.length) onData(head);
    socket.on('data', onData);
    socket.on('close', () => (conns.get(roomId)?.delete(entry), void closeConn(roomId, entry)));
  });
  const close = async () => {
    for (const set of conns.values()) for (const c of set) c.socket.destroy();
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    await withTimeout(new Promise((r) => server.close(() => r())), 3_000);
    sqliteDb.close();
    resetIsolateCachesForTest();
  };
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      port = addr.port;
      done({
        baseUrl: `http://127.0.0.1:${port}`,
        harness,
        ogPreviewsBucket,
        getView: (id) => harness.rooms.get(id)?.getView(now) ?? Promise.resolve(null),
        attachRelay: (r) => (activeRelay = r),
        close,
      });
    }),
  );
}

const RELAY_PAGE_SCRIPT = `(() => {
  const sessions = new Map(), dcOpts = (n, id) => n === 'inputs' ? { negotiated: true, id, ordered: false, maxRetransmits: 0 } : { negotiated: true, id, ordered: true };
  let [seq, nextDcId, blockFallback] = [0, 2, false];
  const waitIce = (pc, ms = 5000) => pc.iceGatheringState === 'complete' ? Promise.resolve() : new Promise((res) => { const t = setTimeout(() => { pc.removeEventListener('icegatheringstatechange', done); res(); }, ms); const done = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', done); clearTimeout(t); res(); } }; pc.addEventListener('icegatheringstatechange', done); });
  globalThis.__knRelay = { setBlock: (v) => { blockFallback = Boolean(v); }, closeSession: (sid) => { const s = sessions.get(sid); if (s) { s.pc.close(); sessions.delete(sid); } }, handle: async (subpath, _m, bodyText) => { const clean = subpath.replace(/^\\/+/, ''), body = bodyText?.trim() ? JSON.parse(bodyText) : {};
    if (clean === 'sessions/new') { const [sid, pc] = ['cf-relay-' + (++seq), new RTCPeerConnection({ iceServers: [] })], s = { sid, pc, stream: new MediaStream(), byMid: new Map(), byKind: new Map(), published: new Map(), localDcs: new Map(), dcSubs: new Map() }; pc.ontrack = (ev) => { for (const old of s.stream.getTracks()) if (old.kind === ev.track.kind) s.stream.removeTrack(old); s.stream.addTrack(ev.track); if (ev.transceiver?.mid) s.byMid.set(ev.transceiver.mid, ev.track); s.byKind.set(ev.track.kind, ev.track); }; sessions.set(sid, s); if (!body.sessionDescription?.sdp) return { status: 200, body: { sessionId: sid } }; await pc.setRemoteDescription(body.sessionDescription); await pc.setLocalDescription(await pc.createAnswer()); await waitIce(pc); return { status: 200, body: { sessionId: sid, sessionDescription: { type: 'answer', sdp: pc.localDescription.sdp } } }; }
    const m = /^sessions\\/([^/]+)\\/(datachannels\\/new|tracks\\/new|renegotiate)$/.exec(clean), s = m ? sessions.get(m[1]) : null; if (!s) return { status: 404, body: { error: 'Unknown relay session' } };
    if (m[2] === 'datachannels/new') { const out = []; for (const ch of body.dataChannels ?? []) { const id = nextDcId; nextDcId += 2; if (ch.location === 'local') { const dc = s.pc.createDataChannel(ch.dataChannelName, dcOpts(ch.dataChannelName, id)); dc.binaryType = 'arraybuffer'; dc.onmessage = (ev) => { for (const sub of s.dcSubs.get(ch.dataChannelName) ?? []) if (sub.readyState === 'open') sub.send(ev.data); }; s.localDcs.set(ch.dataChannelName, dc); out.push({ location: 'local', dataChannelName: ch.dataChannelName, id }); } else { const pub = sessions.get(ch.sessionId); if (!pub?.localDcs.has(ch.dataChannelName)) { out.push({ location: 'remote', sessionId: ch.sessionId, dataChannelName: ch.dataChannelName, errorCode: 'track_not_found', errorDescription: 'Not ready' }); continue; } const rdc = s.pc.createDataChannel(ch.dataChannelName + '-p', dcOpts(ch.dataChannelName, id)); rdc.binaryType = 'arraybuffer'; if (!pub.dcSubs.has(ch.dataChannelName)) pub.dcSubs.set(ch.dataChannelName, new Set()); pub.dcSubs.get(ch.dataChannelName).add(rdc); out.push({ location: 'remote', sessionId: ch.sessionId, dataChannelName: ch.dataChannelName, id }); } } return { status: 200, body: { dataChannels: out } }; }
    if (m[2] === 'tracks/new') { const reqTracks = body.tracks ?? []; if (body.sessionDescription?.sdp) { await s.pc.setRemoteDescription(body.sessionDescription); await s.pc.setLocalDescription(await s.pc.createAnswer()); await waitIce(s.pc); const tracks = reqTracks.map((t) => { const tr = (t.mid && s.byMid.get(t.mid)) || s.byKind.get(t.trackName.includes('audio') ? 'audio' : 'video') || null; if (tr) s.published.set(t.trackName, { trackName: t.trackName, mid: t.mid, track: tr, stream: s.stream }); return { location: 'local', mid: t.mid, trackName: t.trackName }; }); return { status: 200, body: { requiresImmediateRenegotiation: false, sessionDescription: { type: 'answer', sdp: s.pc.localDescription.sdp }, tracks } }; } if (blockFallback) return { status: 200, body: { tracks: reqTracks.map((t) => ({ location: 'remote', trackName: t.trackName, errorCode: 'blocked_by_mutant', errorDescription: 'Blocked' })) } }; const resolved = reqTracks.map((t) => ({ t, pub: sessions.get(t.sessionId)?.published.get(t.trackName) ?? null })), missing = resolved.filter((r) => !r.pub || r.pub.track.readyState === 'ended'); if (missing.length > 0) return { status: 200, body: { tracks: missing.map((r) => ({ location: 'remote', trackName: r.t.trackName, errorCode: 'track_not_found', errorDescription: 'Track not published' })) } }; const added = resolved.map((r) => ({ name: r.t.trackName, tr: s.pc.addTransceiver(r.pub.track, { direction: 'sendonly', streams: [r.pub.stream] }) })); await s.pc.setLocalDescription(await s.pc.createOffer()); await waitIce(s.pc); const outTracks = added.map((a) => ({ location: 'remote', trackName: a.name, mid: a.tr.mid ?? undefined })); return { status: 200, body: { requiresImmediateRenegotiation: true, sessionDescription: { type: 'offer', sdp: s.pc.localDescription.sdp }, tracks: outTracks } }; }
    await s.pc.setRemoteDescription(body.sessionDescription); if (body.sessionDescription?.type === 'offer') { await s.pc.setLocalDescription(await s.pc.createAnswer()); await waitIce(s.pc); return { status: 200, body: { sessionDescription: { type: 'answer', sdp: s.pc.localDescription.sdp } } }; } return { status: 200, body: {} }; } }; })();`;

export async function createLoopbackRelay(browser, { blockClassicAudioOnlyFallback = false } = {}) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.setContent('<!doctype html><html><meta charset="utf-8"></html>');
  await page.evaluate(RELAY_PAGE_SCRIPT);
  if (blockClassicAudioOnlyFallback) await page.evaluate(() => globalThis.__knRelay.setBlock(true));
  let closed = false;
  const evalR = (fn, arg) =>
    closed || page.isClosed() ? Promise.resolve(null) : page.evaluate(fn, arg).catch(() => null);
  const fetch = async (url, init) => {
    const raw = String(url);
    const sp = raw.includes('/sessions/') ? raw.slice(raw.indexOf('/sessions/') + 1) : raw;
    const res = await evalR(
      ([p, m, b]) => globalThis.__knRelay.handle(p, m, b),
      [sp, init?.method ?? 'POST', typeof init?.body === 'string' ? init.body : ''],
    );
    return res
      ? Response.json(res.body, { status: res.status })
      : Response.json({ error: 'Relay closed' }, { status: 503 });
  };
  return {
    fetch,
    closeSession: (sid) => evalR((id) => globalThis.__knRelay.closeSession(id), sid),
    setBlockClassicAudioOnlyFallback: (v) => evalR((val) => globalThis.__knRelay.setBlock(val), v),
    close: () => ((closed = true), withTimeout(ctx.close(), 3_000)),
  };
}

export function buildSyntheticZ64(title = 'SUPER SMASH BROS') {
  const b = new Uint8Array(64 * 1024);
  b.set([0x80, 0x37, 0x12, 0x40], 0);
  b.fill(0x20, 0x20, 0x34);
  for (let i = 0, s = title.slice(0, 20); i < s.length; i += 1) b[0x20 + i] = s.charCodeAt(i) & 0x7f;
  b.set([0x4e, 0x41, 0x4c, 0x45], 0x3b);
  for (let i = 0x40; i < b.length; i += 1) b[i] = (i * 31 + 7) & 0xff;
  return b;
}
