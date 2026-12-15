import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

const ROM = { name: 'ssb64.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(h.buildSyntheticZ64()) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wf = (p, fn, arg, timeout = 12_000) => p.waitForFunction(fn, arg, { timeout });
const click = (p, s) => p.locator(s).click();
const upRom = (p) => p.locator('#v2-rom-file-input').setInputFiles(ROM);

async function waitUntil(fn, ms = 12_000, msg = 'timeout') {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(msg);
}

async function mkRoom(baseUrl, roomName, extra = {}) {
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false, ...extra }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
}

async function waitPlay(page, ms = 15_000) {
  await waitUntil(
    async () => {
      const st = await page.evaluate(() => {
        if (document.getElementById('training-consent-dialog')?.hasAttribute('open')) return 'consent';
        const g = document.getElementById('gesture-prompt');
        if (g && !g.hidden && getComputedStyle(g).display !== 'none') return 'gesture';
        return !document.getElementById('game')?.hidden && document.getElementById('overlay')?.hidden ? 'ok' : 'wait';
      });
      if (st === 'ok') return true;
      const sel =
        st === 'consent'
          ? '#training-consent-dialog button[value="decline"]'
          : st === 'gesture'
            ? '#gesture-prompt'
            : '';
      if (sel) await click(page, sel).catch(() => {});
      return false;
    },
    ms,
    'waitPlay timed out',
  );
}

const slotReady = (p, s) =>
  wf(
    p,
    (i) => {
      const e = document.querySelector(`[data-slot="${i}"] .rom-status`);
      return e?.textContent === 'Ready' && e.classList.contains('ready');
    },
    s,
  );

const installDualPathObserver = () => {
  const OrigPc = globalThis.RTCPeerConnection;
  const OrigWs = globalThis.WebSocket;
  const OrigWorker = globalThis.Worker;
  globalThis.__knStats = [];
  globalThis.__knRtcSignals = [];
  globalThis.__knPcs = [];

  globalThis.Worker = class extends OrigWorker {
    constructor(u, o) {
      super(u, o);
      this.addEventListener('message', ({ data: d }) => {
        if (d?.kind === 'stats') {
          globalThis.__knStats.push(d.frame);
          if (globalThis.__knStats.length > 100) globalThis.__knStats.splice(0, 50);
        }
      });
    }
  };

  globalThis.WebSocket = class extends OrigWs {
    constructor(url, protocols) {
      super(url, protocols);
      this.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed?.type === 'rtc-signal') {
            globalThis.__knRtcSignals.push({ dir: 'rx', kind: parsed.signal?.kind ?? 'unknown' });
          }
        } catch {
          // ignore non-json
        }
      });
    }
    send(data) {
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data);
          if (parsed?.type === 'rtc-signal') {
            globalThis.__knRtcSignals.push({ dir: 'tx', kind: parsed.signal?.kind ?? 'unknown' });
          }
        } catch {
          // ignore
        }
      }
      return super.send(data);
    }
  };

  globalThis.RTCPeerConnection = class extends OrigPc {
    constructor(cfg) {
      super(cfg);
      const rec = {
        pc: this,
        dcs: [],
        direct: false,
      };
      globalThis.__knPcs.push(rec);
      const origCreateDc = this.createDataChannel.bind(this);
      this.createDataChannel = (label, opts) => {
        const dc = origCreateDc(label, opts);
        if (label === 'inputs' && opts?.negotiated !== true) {
          rec.direct = true;
        }
        rec.dcs.push({ label, negotiated: Boolean(opts?.negotiated), dc });
        return dc;
      };
      this.addEventListener('datachannel', (ev) => {
        if (ev.channel?.label === 'inputs') {
          rec.direct = true;
        }
        rec.dcs.push({ label: ev.channel?.label ?? '', negotiated: false, dc: ev.channel });
      });
    }
  };
};

const readNetState = (page) =>
  page.evaluate(() => {
    const pcs = globalThis.__knPcs ?? [];
    const sfuPcs = pcs.filter((entry) => !entry.direct);
    const directPcs = pcs.filter((entry) => entry.direct);
    const activeDirect = directPcs.filter((entry) => entry.pc.signalingState !== 'closed');
    const openDirectDcs = activeDirect.flatMap((entry) =>
      entry.dcs.filter((d) => d.label === 'inputs' && d.dc.readyState === 'open'),
    );
    return {
      sfuCount: sfuPcs.length,
      sfuConnected: sfuPcs.some(
        (entry) => entry.pc.connectionState === 'connected' || entry.pc.iceConnectionState === 'connected',
      ),
      directCreated: directPcs.length,
      directActive: activeDirect.length,
      directConnected: activeDirect.some(
        (entry) =>
          (entry.pc.connectionState === 'connected' || entry.pc.iceConnectionState === 'connected') &&
          entry.dcs.some((d) => d.label === 'inputs' && d.dc.readyState === 'open'),
      ),
      openDirectDcCount: openDirectDcs.length,
      rtcSignals: globalThis.__knRtcSignals.length,
      statsCount: globalThis.__knStats.length,
      lastStatFrame: globalThis.__knStats.at(-1) ?? 0,
    };
  });

async function main() {
  let browser = null;
  let relay = null;
  const contexts = [];
  const servers = [];

  try {
    browser = await h.launchParityBrowser();
    relay = await h.createLoopbackRelay(browser);

    // 1. Privacy opt-in: P2 passes ?sfuOnly=1 -> SFU connects, ZERO rtc-signal and ZERO direct PC created.
    {
      const srv = await h.startParityServer({ relay });
      servers.push(srv);
      const [p1, p2] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
      contexts.push(p1, p2);
      await Promise.all([
        p1.page.addInitScript(installDualPathObserver),
        p2.page.addInitScript(installDualPathObserver),
      ]);

      const roomId = await mkRoom(srv.baseUrl, 'DualPathPrivacy');
      await p1.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p1&name=Alice`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[0]?.pid === 'p1');
      await p2.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p2&name=Bob&sfuOnly=1`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[1]?.sfuOnlyPreferred === true);

      await waitUntil(async () => {
        const [s1, s2] = [await readNetState(p1.page), await readNetState(p2.page)];
        return s1.sfuConnected && s2.sfuConnected;
      }, 10_000);
      await sleep(400);

      const [s1, s2] = [await readNetState(p1.page), await readNetState(p2.page)];
      assert.equal(s1.directCreated, 0, 'SFU-only peer must suppress direct PC on P1');
      assert.equal(s2.directCreated, 0, 'SFU-only peer must suppress direct PC on P2');
      assert.equal(s1.rtcSignals, 0, 'SFU-only peer must emit zero rtc-signal messages');
      assert.equal(s2.rtcSignals, 0, 'SFU-only peer must receive zero rtc-signal messages');

      await p1.assertAllClean();
      await p2.assertAllClean();
      await Promise.all([p1.close(), p2.close()]);
      await srv.close();
      console.log('[v2-dual-path] PASS scenario 1: SFU-only opt-in suppresses direct fast-path & rtc-signal.');
    }

    // 2. 2P SFU-first -> 1v1 direct fast-path -> 3rd player late join fallback -> direct ICE disconnect fallback.
    {
      const srv = await h.startParityServer({ relay });
      servers.push(srv);
      const [p1, p2] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
      contexts.push(p1, p2);
      await Promise.all([
        p1.page.addInitScript(installDualPathObserver),
        p2.page.addInitScript(installDualPathObserver),
      ]);

      const roomId = await mkRoom(srv.baseUrl, 'DualPathLive');
      await p1.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p1&name=Alice`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[0]?.pid === 'p1');
      await p2.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p2&name=Bob`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[1]?.pid === 'p2');

      // Wait for SFU + 1v1 Direct fast-path to negotiate & open `inputs` DataChannel on both peers.
      await waitUntil(
        async () => {
          const [s1, s2] = [await readNetState(p1.page), await readNetState(p2.page)];
          return s1.sfuConnected && s2.sfuConnected && s1.directConnected && s2.directConnected;
        },
        12_000,
        'Expected 2P direct-1v1 DataChannel to open after SFU',
      );
      const before3p = await readNetState(p1.page);
      assert.ok(before3p.rtcSignals > 0, 'Expected rtc-signal offer/answer/ice relay');

      // Start 2P match and verify frames advance on direct path.
      await upRom(p1.page);
      await slotReady(p1.page, 0);
      await upRom(p2.page);
      await slotReady(p2.page, 1);
      await wf(p1.page, () => !document.getElementById('start-btn')?.disabled);
      await click(p1.page, '#start-btn');
      await Promise.all([waitPlay(p1.page), waitPlay(p2.page)]);
      await wf(p1.page, () => globalThis.__knStats.length >= 3);

      // 3rd player late join -> direct path tears down & falls back to SFU cleanly!
      const p3 = await h.createDesktopContext(browser);
      contexts.push(p3);
      await p3.page.addInitScript(installDualPathObserver);
      await p3.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p3&name=Carol`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[2]?.pid === 'p3');

      await waitUntil(
        async () => {
          const [s1, s2] = [await readNetState(p1.page), await readNetState(p2.page)];
          return s1.directActive === 0 && s2.directActive === 0 && s1.sfuConnected && s2.sfuConnected;
        },
        10_000,
        'Expected 3rd player join to close direct-1v1 and fall back to SFU',
      );

      // Match continues advancing on SFU after fallback.
      const prevFrame = (await readNetState(p1.page)).lastStatFrame;
      await wf(p1.page, (f) => (globalThis.__knStats.at(-1) ?? 0) > f, prevFrame, 8_000);

      await Promise.all([p1.assertAllClean(), p2.assertAllClean(), p3.assertAllClean()]);
      await Promise.all([p1.close(), p2.close(), p3.close()]);
      await srv.close();
      console.log('[v2-dual-path] PASS scenario 2: 2P SFU -> 1v1 direct -> 3rd-player SFU fallback.');
    }

    // 3. Direct ICE/channel disconnect fallback to SFU.
    {
      const srv = await h.startParityServer({ relay });
      servers.push(srv);
      const [p1, p2] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
      contexts.push(p1, p2);
      await Promise.all([
        p1.page.addInitScript(installDualPathObserver),
        p2.page.addInitScript(installDualPathObserver),
      ]);

      const roomId = await mkRoom(srv.baseUrl, 'DualPathIceFallback');
      await p1.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p1&name=Alice`, { waitUntil: 'load' });
      await waitUntil(async () => (await srv.getView(roomId))?.seats[0]?.pid === 'p1');
      await p2.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p2&name=Bob`, { waitUntil: 'load' });
      await waitUntil(async () => {
        const [s1, s2] = [await readNetState(p1.page), await readNetState(p2.page)];
        return s1.directConnected && s2.directConnected;
      }, 12_000);

      // Simulate ICE/channel failure on P1's direct RTCPeerConnection.
      await p1.page.evaluate(() => {
        for (const entry of globalThis.__knPcs ?? []) {
          if (!entry.direct) continue;
          for (const item of entry.dcs) {
            if (item.label === 'inputs') item.dc.close();
          }
        }
      });

      await waitUntil(
        async () => {
          const s1 = await readNetState(p1.page);
          return s1.directActive === 0 && s1.sfuConnected;
        },
        10_000,
        'Expected direct ICE/channel disconnect to tear down direct path and keep SFU connected',
      );

      await Promise.all([p1.assertAllClean(), p2.assertAllClean()]);
      await Promise.all([p1.close(), p2.close()]);
      await srv.close();
      console.log('[v2-dual-path] PASS scenario 3: direct disconnect falls back to SFU cleanly.');
    }
  } finally {
    await Promise.allSettled(contexts.map((c) => c.close()));
    await Promise.allSettled(servers.map((s) => s.close()));
    await relay?.close();
    if (browser) {
      let timer = null;
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => ((timer = setTimeout(r, 5_000)), timer.unref?.())),
      ]).finally(() => clearTimeout(timer));
    }
  }
}

main().catch((err) => {
  console.error('[v2-dual-path] FAILED:', err);
  process.exit(1);
});
