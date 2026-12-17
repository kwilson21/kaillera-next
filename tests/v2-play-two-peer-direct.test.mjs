import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';
import { WIRE_VERSION } from '../shared/constants.ts';
import { buildResponseHeaders } from '../worker/src/http/headers.ts';
import { createLocalWorkerHarness, createWorkerApp } from '../worker/src/index.ts';
import { SfuCredentialBroker } from '../worker/src/sfu/provider.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'two-peer-direct-secret-0123456789abcdef';
const withTimeout = (promise, ms, onTimeout) => {
  let timer;
  const dl = new Promise((r) => ((timer = setTimeout(() => (onTimeout?.(), r()), ms)), timer.unref()));
  return Promise.race([Promise.resolve(promise).catch(() => {}), dl]).finally(() => clearTimeout(timer));
};

/** Bundles the real Stage 2 S7 transport modules (no DOM stubs) for two real Chromium pages. */
async function startHarnessServer() {
  const contents = `
    export { RoomTransportCoordinator } from './web/transport/room-transport-coordinator.ts';
    export { ControlTransferManager } from './web/transport/control-transfer-manager.ts';
    export { computeSha256Hex } from './web/transport/resumable-transfer.ts';
    export { ControlMessageSchema } from './shared/protocol/control-schemas.ts';
    export { INPUT_WIRE_VERSION } from './shared/constants.ts';
    export { createInputDecodeContext, encodeInputPacket, decodeInputPacket } from './shared/protocol/wire-codec.ts';`;
  const built = await esbuild.build({
    stdin: { contents, resolveDir: ROOT, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  const jsText = built.outputFiles[0].text;
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><title>Two Peer Direct</title></head><body></body></html>';
  const sockets = new Set();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const isJs = pathname === '/harness.js';
    res.writeHead(200, {
      'Content-Type': `${isJs ? 'application/javascript' : 'text/html'}; charset=utf-8`,
      ...buildResponseHeaders(pathname, !isJs),
    });
    res.end(isJs ? jsText : html);
  });
  server.on('connection', (s) => (sockets.add(s), s.on('close', () => sockets.delete(s))));
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => {
          for (const s of sockets) s.destroy();
          server.closeAllConnections?.();
          return withTimeout(new Promise((r) => server.close(() => r())), 3_000);
        },
      }),
    ),
  );
}

/** Real RoomDO (authoritative `RoomView`) behind the in-process worker harness. */
async function createRoom() {
  let now = Date.now();
  const harness = createLocalWorkerHarness(SECRET, { nowMs: () => now, onRoomBroadcast: () => {} });
  const app = createWorkerApp({
    tokenSigningSecret: SECRET,
    ipHashSalt: `${SECRET}0123456789`,
    adminKey: SECRET,
    isProd: false,
    nowMs: () => now,
    rooms: harness.roomAdapter,
    lobby: harness.lobbyAdapter,
    krecBucket: harness.krecBucket,
    sfuBroker: new SfuCredentialBroker({
      primaryProvider: 'cloudflare-realtime',
      cfRealtimeEndpoint: 'https://rtc.live.cloudflare.com/v1',
      cfRealtimeAppId: 'app-direct',
      cfRealtimeApiToken: 'tok-direct',
      nowSec: () => Math.floor(now / 1000),
      cfRealtimeIssuer: async (r) => ({ endpointUrl: 'https://rtc.live.cloudflare.com/v1', token: `cf-${r.roomId}` }),
      fetchFn: async () => Response.json({}),
    }),
  });
  const res = await app.fetch(
    new Request('http://local.test/api/v2/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: 'Direct Arena', mode: 'rollback', listed: true }),
    }),
  );
  assert.equal(res.status, 201);
  const { roomId } = await res.json();
  const roomDo = harness.rooms.get(roomId);
  assert.ok(roomDo);
  return {
    join: async (connId, pid, name, sfuOnlyPreferred) => {
      const out = await roomDo.handleWsMessage(
        connId,
        JSON.stringify({
          type: 'join',
          wireVersion: WIRE_VERSION,
          pid,
          name,
          role: 'player',
          sfuOnlyPreferred,
          capabilities: [],
        }),
        (now = Math.max(now + 1, Date.now())),
      );
      assert.equal(out.reply?.type, 'joined');
    },
    getView: () => roomDo.getView((now = Math.max(now + 1, Date.now()))),
  };
}

const LAUNCH = {
  headless: true,
  timeout: 15_000,
  args: [
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
  ],
};

async function openPeer(browser, contexts, baseUrl, slot, pid, relay) {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.exposeFunction('__bridge', (msg) => relay(slot, msg));
  await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 10_000 });
  await page.evaluate(
    async ({ slot, pid }) => {
      const mod = await import('/harness.js');
      let pcCount = 0;
      const RealPc = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = function CountingPc(cfg) {
        pcCount += 1;
        return new RealPc(cfg);
      };
      const inH = new Set();
      const ctrlH = new Set();
      const lowH = new Set();
      let buffered = 0;
      const sfu = {
        localSlot: slot,
        isConnected: () => true,
        getActivePath: () => 'sfu',
        getRttMs: () => 30,
        sendInputs: (p) => void globalThis.__bridge({ kind: 'inputs', data: Array.from(p) }),
        sendControl: (m) => {
          const msg = mod.ControlMessageSchema.parse(m);
          const isChunk = msg.type === 'transfer-chunk';
          if (isChunk) buffered += 16_384;
          void globalThis.__bridge({ kind: 'control', msg }).then(() => {
            if (!isChunk) return;
            buffered = Math.max(0, buffered - 16_384);
            if (buffered < 65_536) for (const h of [...lowH]) h();
          });
        },
        onInputs: (h) => (inH.add(h), () => inH.delete(h)),
        onControl: (h) => (ctrlH.add(h), () => ctrlH.delete(h)),
        switchPath() {},
        close() {},
      };
      const coord = new mod.RoomTransportCoordinator({ sfu });
      coord.attachSfuAdapter({
        getControlBufferedAmount: () => buffered,
        onControlBufferLow: (h) => (lowH.add(h), () => lowH.delete(h)),
      });
      const events = [];
      const inputs = [];
      const transfers = new mod.ControlTransferManager({
        transport: coord,
        buffer: coord,
        onEvent: (e) => events.push(e),
      });
      const decodeCtx = mod.createInputDecodeContext();
      coord.onInputs((from, payload) => inputs.push({ from, decoded: mod.decodeInputPacket(payload, decodeCtx) }));
      globalThis.__deliver = (m) => {
        const hs = m.kind === 'inputs' ? inH : ctrlH;
        for (const h of [...hs]) m.kind === 'inputs' ? h(m.from, new Uint8Array(m.data)) : h(m.from, m.msg);
      };
      globalThis.__kn = { mod, coord, transfers, events, inputs, pid, pcCount: () => pcCount };
    },
    { slot, pid },
  );
  return { page, errors };
}

test(
  'real 2-page Chromium: RoomDO 2P promotes to direct-1v1 (KN inputs direct, SHA-verified transfer over SFU control); sfuOnly allocates zero PCs',
  { timeout: 60_000 },
  async (t) => {
    let srv = null,
      browserServer = null,
      browser = null;
    const contexts = [];
    t.after(async () => {
      while (contexts.length > 0) await withTimeout(contexts.pop().close(), 3_000);
      const [b, bs] = [browser, browserServer];
      browser = browserServer = null;
      if (b || bs) {
        await withTimeout(Promise.all([b?.close(), bs?.close()]), 5_000, () => {
          try {
            bs?.process()?.kill('SIGKILL');
          } catch {}
        });
      }
      await srv?.close();
    });
    srv = await startHarnessServer();
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const executablePath = process.env.KN_CHROMIUM || (existsSync(macChrome) ? macChrome : undefined);
    if (executablePath) LAUNCH.executablePath = executablePath;
    browserServer = await chromium.launchServer(LAUNCH);
    browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: 15_000 });

    const runScenario = async (bobSfuOnly) => {
      const room = await createRoom();
      await room.join('c-alice', 'p-alice', 'Alice', false);
      await room.join('c-bob', 'p-bob', 'Bob', bobSfuOnly);
      const counts = { inputs: 0, chunks: 0 };
      const peers = [];
      const relay = async (fromSlot, msg) => {
        if (msg.kind === 'inputs') counts.inputs += 1;
        if (msg.kind === 'control' && msg.msg.type === 'transfer-chunk') counts.chunks += 1;
        const dest = peers[1 - fromSlot];
        await dest?.page.evaluate((m) => globalThis.__deliver(m), { ...msg, from: fromSlot });
      };
      peers[0] = await openPeer(browser, contexts, srv.baseUrl, 0, 'p-alice', relay);
      peers[1] = await openPeer(browser, contexts, srv.baseUrl, 1, 'p-bob', relay);
      const view = await room.getView();
      assert.equal(view?.seats[0]?.pid, 'p-alice');
      assert.equal(view?.seats[1]?.sfuOnlyPreferred, bobSfuOnly);
      // Non-initiator first so the slot-0 offer always finds a listening controller.
      for (const i of [1, 0]) {
        await peers[i].page.evaluate((v) => {
          globalThis.__kn.coord.syncRoomView(v, globalThis.__kn.pid);
          globalThis.__kn.transfers.syncRoomView(v);
        }, view);
      }
      return { view, peers, counts };
    };

    // (a)+(b)+(c): real Chromium-to-Chromium direct promotion.
    const direct = await runScenario(false);
    const [alice, bob] = direct.peers;
    for (const p of direct.peers) {
      await p.page.waitForFunction(() => globalThis.__kn.coord.getActivePath() === 'direct-1v1', undefined, {
        timeout: 15_000,
      });
    }
    assert.deepEqual(
      await Promise.all(direct.peers.map((p) => p.page.evaluate(() => globalThis.__kn.coord.getDirectState()?.phase))),
      ['direct-connected', 'direct-connected'],
    );

    const sent = await alice.page.evaluate(() => {
      const { mod, coord } = globalThis.__kn;
      const frames = Array.from({ length: 3 }, (_, i) => ({
        buttons: 0x8000 >> i,
        lx: 10 - i,
        ly: -5,
        cx: 0,
        cy: 127,
      }));
      coord.sendInputs(
        mod.encodeInputPacket({
          version: mod.INPUT_WIRE_VERSION,
          attemptId: 1,
          slot: 0,
          startFrame: 7,
          ackFrame: 4,
          frames,
        }),
        1,
      );
      return frames.length;
    });
    await bob.page.waitForFunction(() => globalThis.__kn.inputs.length >= 1, undefined, { timeout: 10_000 });
    const rx = await bob.page.evaluate(() => globalThis.__kn.inputs[0]);
    assert.ok(rx.decoded.ok, 'KN packet decodes on the receiver');
    assert.deepEqual(
      [rx.from, rx.decoded.packet.slot, rx.decoded.packet.startFrame, rx.decoded.packet.frames.length],
      [0, 0, 7, sent],
    );
    assert.equal(direct.counts.inputs, 0, 'direct-1v1 carried the inputs: zero SFU input relays');

    const total = 300 * 1024;
    const sha = await bob.page.evaluate(async (len) => {
      const payload = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 0xff);
      const hash = await globalThis.__kn.mod.computeSha256Hex(payload);
      globalThis.__kn.transfers.expectReceive({
        transferId: 'rom1',
        senderSlot: 0,
        totalBytes: len,
        expectedSha256: hash,
      });
      return hash;
    }, total);
    const progress = await alice.page.evaluate(
      async ({ len, hash }) => {
        const payload = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 0xff);
        return globalThis.__kn.transfers.startSend({
          transferId: 'rom1',
          recipientSlot: 1,
          payload,
          payloadSha256: hash,
        });
      },
      { len: total, hash: sha },
    );
    assert.equal(progress.pausedForBackpressure, true, 'first window pauses at the 256 KiB high-water mark');
    await bob.page.waitForFunction(() => globalThis.__kn.events.some((e) => e.type === 'received'), undefined, {
      timeout: 15_000,
    });
    const verified = await bob.page.evaluate(async () => {
      const ev = globalThis.__kn.events.find((e) => e.type === 'received');
      return { sha: await globalThis.__kn.mod.computeSha256Hex(ev.payload), bytes: ev.payload.byteLength };
    });
    assert.deepEqual([verified.sha, verified.bytes], [sha, total]);
    assert.ok(
      direct.counts.chunks >= 19,
      `multi-chunk transfer rode the SFU control channel (${direct.counts.chunks})`,
    );
    assert.deepEqual([alice.errors, bob.errors], [[], []], 'no console/page errors in the direct scenario');

    // (d): sfuOnlyPreferred on either peer => zero direct RTCPeerConnections, inputs keep flowing over the SFU.
    const sfuOnly = await runScenario(true);
    for (const p of sfuOnly.peers) await p.page.evaluate(() => globalThis.__kn.coord.tick(Date.now()));
    assert.deepEqual(
      await Promise.all(
        sfuOnly.peers.map((p) =>
          p.page.evaluate(() => [
            globalThis.__kn.pcCount(),
            globalThis.__kn.coord.getActivePath(),
            globalThis.__kn.coord.getDirectState(),
          ]),
        ),
      ),
      [
        [0, 'sfu', null],
        [0, 'sfu', null],
      ],
      'sfuOnly: no direct controller and zero RTCPeerConnections on either page',
    );
    await sfuOnly.peers[0].page.evaluate(() => {
      const { mod, coord } = globalThis.__kn;
      coord.sendInputs(
        mod.encodeInputPacket({
          version: mod.INPUT_WIRE_VERSION,
          attemptId: 1,
          slot: 0,
          startFrame: 1,
          ackFrame: 0,
          frames: [{ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 }],
        }),
        1,
      );
    });
    await sfuOnly.peers[1].page.waitForFunction(() => globalThis.__kn.inputs.length >= 1, undefined, {
      timeout: 10_000,
    });
    assert.equal(sfuOnly.counts.inputs, 1, 'sfuOnly: inputs relayed over the SFU');
  },
);
