import assert from 'node:assert/strict';
import * as h from '../helpers/v2-parity-harness.mjs';

function buildLargeSyntheticZ64(bytesLen = 512 * 1024, title = 'SUPER SMASH BROS') {
  const base = h.buildSyntheticZ64(title);
  const out = new Uint8Array(bytesLen);
  out.set(base, 0);
  for (let i = base.length; i < bytesLen; i += 1) {
    out[i] = (i * 73 + 19) & 0xff;
  }
  return out;
}

const ROM_A_BYTES = buildLargeSyntheticZ64(512 * 1024, 'SMASH RESUME A');
const ROM_B_BYTES = buildLargeSyntheticZ64(64 * 1024, 'SMASH RESUME B');
const ROM_A = { name: 'smash-a.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(ROM_A_BYTES) };
const ROM_B = { name: 'smash-b.z64', mimeType: 'application/octet-stream', buffer: Buffer.from(ROM_B_BYTES) };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wf = (p, fn, arg, timeout = 15_000) => p.waitForFunction(fn, arg, { timeout });
const click = (p, s) => p.locator(s).click();
const upRom = (p, rom) => p.locator('#v2-rom-file-input').setInputFiles(rom);

async function waitUntil(fn, ms = 15_000, msg = 'timeout') {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await sleep(60);
  }
  throw new Error(msg);
}

async function mkRoom(baseUrl, roomName) {
  const res = await fetch(`${baseUrl}/api/v2/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomName, mode: 'rollback', listed: false }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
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

const installControlObserver = (mode) => {
  const OrigPc = globalThis.RTCPeerConnection;
  const origBufDesc = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'bufferedAmount');
  const origSend = RTCDataChannel.prototype.send;
  globalThis.__knTransfer = {
    mode,
    chunkTxOffsets: [],
    chunkRxOffsets: [],
    romRequests: [],
    cancelTxReasons: [],
    backpressureTriggered: false,
    backpressurePaused: false,
    sentDuringBackpressure: 0,
    chunksAtPauseStart: null,
    chunksBeforeResume: null,
    fakeBuffered: 0,
    dropChunksAfter: -1,
    holdAfterChunks: -1,
    heldSends: [],
    controlDc: null,
  };

  const isControl = (label) => typeof label === 'string' && (label === 'control' || label.startsWith('control-'));

  if (origBufDesc?.get) {
    Object.defineProperty(RTCDataChannel.prototype, 'bufferedAmount', {
      configurable: true,
      get() {
        const real = origBufDesc.get.call(this);
        if (isControl(this.label) && globalThis.__knTransfer.fakeBuffered > 0) {
          return Math.max(real, globalThis.__knTransfer.fakeBuffered);
        }
        return real;
      },
    });
  }

  const decodeControlPayload = (raw) => {
    if (typeof raw === 'string') {
      const envelope = JSON.parse(raw);
      return {
        fromSlot: envelope?.fromSlot ?? 0,
        version: 3,
        isBinary: false,
        hasEnvelope: Boolean(envelope?.message),
        message: envelope?.message ?? envelope,
      };
    }
    const bytes =
      raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : null;
    if (!bytes || bytes.byteLength < 4) return null;
    if (bytes[0] === 0x7b) {
      const envelope = JSON.parse(new TextDecoder().decode(bytes));
      return {
        fromSlot: envelope?.fromSlot ?? 0,
        version: 3,
        isBinary: false,
        hasEnvelope: Boolean(envelope?.message),
        message: envelope?.message ?? envelope,
      };
    }
    if (bytes[0] !== 0x4b || bytes[1] !== 0x43) return null;
    const version = bytes[2];
    const fromSlot = (bytes[3] >>> 6) & 0x03;
    const opcode = bytes[3] & 0x3f;
    if (opcode === 0x3f) {
      return {
        fromSlot,
        version,
        isBinary: true,
        hasEnvelope: false,
        message: JSON.parse(new TextDecoder().decode(bytes.subarray(4))),
      };
    }
    if (opcode === 0x03 && bytes.byteLength >= 50) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const attemptId = dv.getUint32(4, false);
      const recipient = bytes[8];
      const offset = dv.getUint32(9, false);
      const idLen = bytes[45];
      const transferId = new TextDecoder().decode(bytes.subarray(46, 46 + idLen));
      return {
        fromSlot,
        version,
        isBinary: true,
        hasEnvelope: false,
        message: { type: 'transfer-chunk', attemptId, recipient, offset, transferId },
      };
    }
    return null;
  };

  const encodeCancelEventData = (decoded, cancelPayload) => {
    if (!decoded.isBinary) {
      return JSON.stringify(
        decoded.hasEnvelope ? { fromSlot: decoded.fromSlot, message: cancelPayload } : cancelPayload,
      );
    }
    const body = new TextEncoder().encode(JSON.stringify(cancelPayload));
    const packet = new Uint8Array(4 + body.byteLength);
    packet[0] = 0x4b;
    packet[1] = 0x43;
    packet[2] = decoded.version;
    packet[3] = ((decoded.fromSlot & 0x03) << 6) | 0x3f;
    packet.set(body, 4);
    return packet.buffer;
  };

  const wrapControlDc = (dc) => {
    if (!dc || !isControl(dc.label) || dc.__knWrapped) return;
    dc.__knWrapped = true;
    globalThis.__knTransfer.controlDc = dc;
    const origAdd = dc.addEventListener.bind(dc);
    const rxListeners = new Set();
    let onMsgHandler = null;

    const interceptMsg = (ev) => {
      const st = globalThis.__knTransfer;
      try {
        const decoded = decodeControlPayload(ev.data);
        const msg = decoded?.message;
        if (msg?.type === 'rom-request') st.romRequests.push(msg.offset);
        if (msg?.type === 'transfer-chunk') {
          st.chunkRxOffsets.push(msg.offset);
          if (st.dropChunksAfter >= 0 && st.chunkRxOffsets.length > st.dropChunksAfter) {
            if (st.dropChunksAfter === st.chunkRxOffsets.length - 1) {
              // Inject one transient error cancel to simulate link drop mid-transfer, then pause further chunks.
              const cancelPayload = {
                type: 'transfer-cancel',
                transferId: msg.transferId,
                attemptId: msg.attemptId,
                reason: 'error',
              };
              const synthetic = new MessageEvent('message', {
                data: encodeCancelEventData(decoded, cancelPayload),
              });
              if (typeof onMsgHandler === 'function') onMsgHandler.call(dc, synthetic);
              for (const fn of rxListeners) fn.call(dc, synthetic);
            }
            return false;
          }
        }
      } catch {
        // ignore
      }
      return true;
    };

    Object.defineProperty(dc, 'onmessage', {
      configurable: true,
      get() {
        return onMsgHandler;
      },
      set(fn) {
        onMsgHandler = fn;
      },
    });
    origAdd('message', function wrappedOnMessage(ev) {
      if (!interceptMsg(ev)) return;
      if (typeof onMsgHandler === 'function') onMsgHandler.call(this, ev);
      for (const fn of rxListeners) fn.call(this, ev);
    });

    dc.addEventListener = (type, listener, opts) => {
      if (type !== 'message' || typeof listener !== 'function') {
        return origAdd(type, listener, opts);
      }
      rxListeners.add(listener);
      return undefined;
    };
  };

  RTCDataChannel.prototype.send = function sendPatched(data) {
    const st = globalThis.__knTransfer;
    if (isControl(this.label)) {
      try {
        const msg = decodeControlPayload(data)?.message;
        if (msg?.type === 'rom-request') st.romRequests.push(msg.offset);
        if (msg?.type === 'transfer-cancel') st.cancelTxReasons.push(msg.reason);
        if (msg?.type === 'transfer-chunk') {
          if (st.fakeBuffered > 0) st.sentDuringBackpressure += 1;
          st.chunkTxOffsets.push(msg.offset);
          if (st.mode === 'backpressure' && st.chunkTxOffsets.length === 4 && !st.backpressureTriggered) {
            st.backpressureTriggered = true;
            st.backpressurePaused = true;
            st.fakeBuffered = 320 * 1024;
            st.chunksAtPauseStart = st.chunkTxOffsets.length;
            setTimeout(() => {
              st.chunksBeforeResume = st.chunkTxOffsets.length;
              st.fakeBuffered = 0;
              this.dispatchEvent(new Event('bufferedamountlow'));
            }, 120);
          }
          if (st.holdAfterChunks >= 0 && st.chunkTxOffsets.length > st.holdAfterChunks) {
            st.heldSends.push(() => origSend.call(this, data));
            return;
          }
        }
      } catch {
        // ignore
      }
    }
    return origSend.call(this, data);
  };

  globalThis.RTCPeerConnection = class extends OrigPc {
    constructor(cfg) {
      super(cfg);
      const origCreateDc = this.createDataChannel.bind(this);
      this.createDataChannel = (label, opts) => {
        const dc = origCreateDc(label, opts);
        wrapControlDc(dc);
        return dc;
      };
      this.addEventListener('datachannel', (ev) => wrapControlDc(ev.channel));
    }
  };
};

async function enableHostRomSharing(hostPage) {
  const adv = hostPage.locator('#host-controls details.advanced-options');
  if ((await adv.getAttribute('open')) === null) {
    await adv.locator('summary').click();
  }
  await wf(hostPage, () => {
    const cb = document.getElementById('opt-rom-sharing');
    return cb instanceof HTMLInputElement && !cb.disabled;
  });
  await click(hostPage, '#opt-rom-sharing');
  await wf(hostPage, () => !document.getElementById('rom-sharing-disclaimer')?.hidden);
}

async function setupRoomWithHostAndGuest(browser, relay, roomName, hostMode, guestMode) {
  const srv = await h.startParityServer({ relay });
  const [host, guest] = [await h.createDesktopContext(browser), await h.createDesktopContext(browser)];
  await Promise.all([
    host.page.addInitScript(installControlObserver, hostMode),
    guest.page.addInitScript(installControlObserver, guestMode),
  ]);
  const roomId = await mkRoom(srv.baseUrl, roomName);
  await host.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-host&name=Alice`, { waitUntil: 'load' });
  await waitUntil(async () => (await srv.getView(roomId))?.seats[0]?.pid === 'p-host');
  await guest.page.goto(`${srv.baseUrl}/play?room=${roomId}&pid=p-guest&name=Bob`, { waitUntil: 'load' });
  await waitUntil(async () => {
    const v = await srv.getView(roomId);
    return v?.seats[0]?.pid === 'p-host' && v?.seats[1]?.pid === 'p-guest';
  });
  return { srv, roomId, host, guest };
}

async function main() {
  let browser = null;
  let relay = null;

  try {
    browser = await h.launchParityBrowser();
    relay = await h.createLoopbackRelay(browser);

    // 1. Chunked transfer over control DC + bufferedAmount backpressure + SHA-256 verification.
    {
      const { srv, host, guest } = await setupRoomWithHostAndGuest(
        browser,
        relay,
        'TransferBackpressure',
        'backpressure',
        'normal',
      );
      try {
        await upRom(host.page, ROM_A);
        await slotReady(host.page, 0);
        await enableHostRomSharing(host.page);

        await wf(guest.page, () => !document.getElementById('rom-sharing-prompt')?.hidden);
        await click(guest.page, '#rom-accept-btn');

        await slotReady(guest.page, 1);
        await wf(host.page, () => !document.getElementById('start-btn')?.disabled);

        const hostTx = await host.page.evaluate(() => ({
          backpressurePaused: globalThis.__knTransfer.backpressurePaused,
          chunksAtPauseStart: globalThis.__knTransfer.chunksAtPauseStart,
          chunksBeforeResume: globalThis.__knTransfer.chunksBeforeResume,
          sentDuringBackpressure: globalThis.__knTransfer.sentDuringBackpressure,
          chunkCount: globalThis.__knTransfer.chunkTxOffsets.length,
          firstOffset: globalThis.__knTransfer.chunkTxOffsets[0],
        }));
        assert.equal(hostTx.backpressurePaused, true, 'Expected bufferedAmount backpressure to engage');
        assert.equal(hostTx.chunksAtPauseStart, 4, 'Expected backpressure to engage after 4 chunks');
        assert.equal(
          hostTx.sentDuringBackpressure,
          0,
          'Sender transmitted chunks while bufferedAmount exceeded backpressure threshold',
        );
        assert.equal(
          hostTx.chunksBeforeResume,
          4,
          'Chunk count advanced during backpressure pause before bufferedamountlow',
        );
        assert.equal(hostTx.chunkCount, 32, 'Expected 512 KiB ROM to send 32 x 16 KiB chunks');
        assert.equal(hostTx.firstOffset, 0);

        const guestRx = await guest.page.evaluate(() => ({
          chunks: globalThis.__knTransfer.chunkRxOffsets.length,
          requests: globalThis.__knTransfer.romRequests,
        }));
        assert.equal(guestRx.chunks, 32);
        assert.deepEqual(guestRx.requests, [0]);

        await Promise.all([host.assertAllClean(), guest.assertAllClean()]);
        console.log('[v2-resumable-transfer] PASS scenario 1: control DC 512 KiB transfer, backpressure & SHA-256.');
      } finally {
        await Promise.all([host.close(), guest.close()]);
        await srv.close();
      }
    }

    // 2. Cancel on ROM change mid-transfer.
    {
      const { srv, host, guest } = await setupRoomWithHostAndGuest(browser, relay, 'TransferCancel', 'hold', 'normal');
      try {
        await host.page.evaluate(() => {
          globalThis.__knTransfer.holdAfterChunks = 3;
        });
        await upRom(host.page, ROM_A);
        await slotReady(host.page, 0);
        await enableHostRomSharing(host.page);

        await wf(guest.page, () => !document.getElementById('rom-sharing-prompt')?.hidden);
        await click(guest.page, '#rom-accept-btn');
        await wf(guest.page, () => globalThis.__knTransfer.chunkRxOffsets.length >= 3);
        await wf(guest.page, () => !document.getElementById('rom-transfer-progress')?.hidden);

        // Host swaps to ROM B while ROM A is paused mid-transfer -> cancels ROM A transfer.
        await upRom(host.page, ROM_B);
        await wf(host.page, () => globalThis.__knTransfer.cancelTxReasons.includes('rom-changed'), undefined, 10_000);
        await wf(
          guest.page,
          () => Boolean(document.getElementById('rom-transfer-progress')?.hidden),
          undefined,
          10_000,
        );
        const guestStatus = await guest.page.locator('[data-slot="1"] .rom-status').textContent();
        assert.equal(guestStatus, 'No ROM', 'Cancelled transfer must not mark guest ready');

        await Promise.all([host.assertAllClean(), guest.assertAllClean()]);
        console.log('[v2-resumable-transfer] PASS scenario 2: cancel on ROM change.');
      } finally {
        await Promise.all([host.close(), guest.close()]);
        await srv.close();
      }
    }

    // 3. Resume from partial offset after mid-transfer disconnect/interruption.
    {
      const { srv, host, guest } = await setupRoomWithHostAndGuest(
        browser,
        relay,
        'TransferResume',
        'normal',
        'interrupt',
      );
      try {
        await guest.page.evaluate(() => {
          globalThis.__knTransfer.dropChunksAfter = 8; // 8 * 16 KiB = 131072 bytes
        });
        await upRom(host.page, ROM_A);
        await slotReady(host.page, 0);
        await enableHostRomSharing(host.page);

        await wf(guest.page, () => !document.getElementById('rom-sharing-prompt')?.hidden);
        await click(guest.page, '#rom-accept-btn');

        // Wait until interruption pauses transfer and schedules backoff retry.
        await wf(
          guest.page,
          () => (document.getElementById('rom-progress-text')?.textContent ?? '').includes('retrying'),
          undefined,
          10_000,
        );

        // Clear the link drop so 1s backoff resume succeeds from offset 131072.
        await guest.page.evaluate(() => {
          globalThis.__knTransfer.dropChunksAfter = -1;
        });

        await slotReady(guest.page, 1);
        const reqs = await guest.page.evaluate(() => globalThis.__knTransfer.romRequests);
        assert.equal(reqs[0], 0);
        assert.ok(reqs.includes(8 * 16_384), `Expected resume request at 131072, got ${JSON.stringify(reqs)}`);

        await Promise.all([host.assertAllClean(), guest.assertAllClean()]);
        console.log('[v2-resumable-transfer] PASS scenario 3: resume from partial offset after disconnect.');
      } finally {
        await Promise.all([host.close(), guest.close()]);
        await srv.close();
      }
    }
  } finally {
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
  console.error('[v2-resumable-transfer] FAILED:', err);
  process.exit(1);
});
