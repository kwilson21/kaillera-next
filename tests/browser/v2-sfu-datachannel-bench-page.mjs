/**
 * G6 browser-side bench (served as a module by tests/browser/v2-sfu-datachannel-bench.mjs).
 *
 * Exercises the production transport code, not a re-implementation of it:
 *   - `LiveKitAdapter` (web/transport/livekit-adapter.ts) or `CfRealtimeAdapter` (web/transport/cf-realtime-adapter.ts)
 *     for the SFU path, incl. LiveKit's 32 KiB control framing.
 *   - `ResumableTransferSender` / `ResumableTransferReceiver` (web/transport/resumable-transfer.ts) for the transfer,
 *     with the sender's own 16 KiB chunking and `bufferedAmount` high/low-water backpressure rules.
 *   - `ControlMessageSchema` (shared/protocol/control-schemas.ts) validating every control message sent and received.
 *
 * Seeded K4 mutants (`cfg.mutant`) are real logic bugs in the measured path:
 *   size          sender clamps the 64 KiB `pageHashesB64` field to 32 KiB before sending
 *   rtt           SFU echo responder really waits 30 ms before answering
 *   drop-chunk    the hop between the real sender and the transport silently loses chunk #5
 *   corrupt-byte  the hop flips one bit inside chunk #3 (receiver's SHA-256 check must catch it)
 *   skip-ack      the transfer receiver never acknowledges progress (sender must stall at the high-water mark)
 */
import {
  CfRealtimeAdapter,
  ControlMessageSchema,
  DEFAULT_HIGH_WATER_BYTES,
  DEFAULT_LOW_WATER_BYTES,
  DEFAULT_TRANSFER_CHUNK_BYTES,
  LiveKitAdapter,
  ResumableTransferReceiver,
  ResumableTransferSender,
  computeSha256Hex,
} from '/kn-transport.js';
import {
  createPcPair,
  getLoopbackHubStats,
  loopbackLiveKitLoader,
  pct,
  sleep,
  withTimeout,
} from '/lib-loopback-sfu.mjs';

const encoder = new TextEncoder();

const rttStats = (rtts) => ({ p50Ms: pct(rtts, 0.5), p95Ms: pct(rtts, 0.95), samples: rtts.length });

/** Deterministic PRNG (xorshift32) so payloads are reproducible across runs. */
function randomBytes(length, seed) {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function randomBase64Text(chars, seed) {
  let binary = '';
  for (const b of randomBytes(Math.ceil((chars * 3) / 4) + 3, seed)) binary += String.fromCharCode(b);
  return btoa(binary).slice(0, chars);
}

const rawLengthOfBase64 = (b64) => (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

function flipOneBit(b64) {
  const bytes = atob(b64);
  const middle = bytes.length >> 1;
  return btoa(bytes.slice(0, middle) + String.fromCharCode(bytes.charCodeAt(middle) ^ 0x01) + bytes.slice(middle + 1));
}

// ---------------------------------------------------------------------------------------------------------------------
// RTT: direct DataChannel, 4P mesh, SFU adapter
// ---------------------------------------------------------------------------------------------------------------------

const LOSSY = { label: 'inputs', init: { ordered: false, maxRetransmits: 0 } };

async function measureDirectRtt(samples) {
  const pair = await createPcPair([LOSSY]);
  try {
    pair.b.inputs.onmessage = (ev) => pair.b.inputs.send(ev.data);
    const rtts = [];
    for (let i = 0; i < samples; i += 1) {
      const payload = new Uint8Array(48);
      new DataView(payload.buffer).setUint32(0, i, true);
      const t0 = performance.now();
      await withTimeout(
        new Promise((resolve) => {
          pair.a.inputs.onmessage = (ev) => {
            if (new DataView(ev.data).getUint32(0, true) === i) resolve();
          };
          pair.a.inputs.send(payload);
        }),
        5000,
        `Direct RTT sample ${i}`,
      );
      rtts.push(performance.now() - t0);
    }
    return rttStats(rtts);
  } finally {
    pair.close();
  }
}

async function measureMesh4pRtt(samples) {
  // 4-player full mesh: slot 0 connected directly to slots 1, 2, 3 (plus background cross-links 1-2, 1-3, 2-3).
  const pairs = [];
  const starFrom0 = [];
  for (let i = 0; i < 4; i += 1) {
    for (let j = i + 1; j < 4; j += 1) {
      const pair = await createPcPair([LOSSY]);
      pairs.push(pair);
      if (i === 0) {
        pair.b.inputs.onmessage = (ev) => pair.b.inputs.send(ev.data);
        starFrom0.push(pair);
      }
    }
  }
  try {
    const rtts = [];
    for (let s = 0; s < samples; s += 1) {
      const payload = new Uint8Array(48);
      new DataView(payload.buffer).setUint32(0, s, true);
      const t0 = performance.now();
      await withTimeout(
        Promise.all(
          starFrom0.map(
            (pair) =>
              new Promise((resolve) => {
                pair.a.inputs.onmessage = (ev) => {
                  if (new DataView(ev.data).getUint32(0, true) === s) resolve();
                };
                pair.a.inputs.send(payload);
              }),
          ),
        ),
        5000,
        `4P mesh RTT sample ${s}`,
      );
      rtts.push(performance.now() - t0);
    }
    return rttStats(rtts);
  } finally {
    for (const pair of pairs) pair.close();
  }
}

const PING_MAGIC = 0x474e4950; // 'PING' LE (bytes 0..3; avoids matching INPUT_WIRE_VERSION=3 in peekInputSlot)

async function waitCfChannelsOpen(adapters, syncErrors, timeoutMs = 15_000) {
  await withTimeout(
    (async () => {
      for (;;) {
        if (syncErrors.length > 0) throw new Error(`CF Realtime remote sync error: ${syncErrors[0]}`);
        if (
          adapters.every((a) => {
            const diag = a.getDiagnostics();
            return diag.state === 'connected' && diag.inputsChannelOpen && diag.controlChannelOpen;
          })
        ) {
          return;
        }
        await sleep(25);
      }
    })(),
    timeoutMs,
    'Cloudflare Realtime local DataChannels open',
  );
}

async function connectAdapters(cfg, roomId, tokens) {
  if (cfg.sfuBackend === 'cloudflare-realtime') {
    const syncErrors = [];
    const adapters = [];
    try {
      for (let slot = 0; slot < tokens.length; slot += 1) {
        const adapter = new CfRealtimeAdapter({
          localSlot: slot,
          onRemoteSyncError: (msg) => syncErrors.push(msg),
        });
        await adapter.connect({
          provider: 'cloudflare-realtime',
          endpointUrl: cfg.cfProxyUrl,
          sessionId: roomId,
          token: tokens[slot] || 'g6-bench-proxy',
          role: 'player',
          expiresAtMs: Date.now() + 600_000,
          iceServers: cfg.cfIceServers,
        });
        adapters.push(adapter);
      }
      const peers = adapters.map((a, slot) => {
        const sessionId = a.getDiagnostics().sessionId;
        if (!sessionId) throw new Error(`CfRealtimeAdapter slot ${slot} missing sessionId after connect`);
        return { slot, sessionId };
      });
      await Promise.all(adapters.map((a) => a.syncRemotePeers(peers)));
      await waitCfChannelsOpen(adapters, syncErrors);
      return adapters;
    } catch (err) {
      for (const a of adapters) a.disconnect();
      throw err;
    }
  }

  const adapters = [];
  try {
    for (let slot = 0; slot < tokens.length; slot += 1) {
      const adapter = new LiveKitAdapter(
        cfg.loopback
          ? { localSlot: slot, loadLiveKit: loopbackLiveKitLoader(cfg.loopbackMaxPacketBytes) }
          : { localSlot: slot },
      );
      await adapter.connect({
        provider: 'livekit',
        endpointUrl: cfg.loopback ? `loopback://${roomId}` : cfg.livekitUrl,
        sessionId: roomId,
        token: tokens[slot],
        role: 'player',
        expiresAtMs: Date.now() + 600_000,
      });
      adapters.push(adapter);
    }
    // Wait briefly for SFU participant discovery / DataChannel establishment across peers.
    await sleep(800);
    return adapters;
  } catch (err) {
    for (const a of adapters) a.disconnect();
    throw err;
  }
}

async function measureSfuRtt(cfg, roomId, tokens) {
  const adapters = await connectAdapters(cfg, roomId, tokens);
  const peerCount = adapters.length - 1;
  const echoDelayMs = cfg.mutant === 'rtt' ? 30 : 0; // seeded bug: responder really waits before echoing
  try {
    for (let slot = 1; slot < adapters.length; slot += 1) {
      adapters[slot].onInputs((fromSlot, payload) => {
        // Only echo slot 0's probes; ignore peer echoes to avoid broadcast amplification storms.
        if (fromSlot !== 0) return;
        const echo = new Uint8Array(payload.byteLength);
        echo.set(payload);
        echo[8] = slot; // Tag responder slot
        if (echoDelayMs > 0) setTimeout(() => adapters[slot].sendInputs(echo), echoDelayMs);
        else adapters[slot].sendInputs(echo);
      });
    }

    // Warmup handshake until all remote slots are receiving and echoing.
    const warmDeadline = performance.now() + 12_000;
    let warmed = false;
    while (!warmed && performance.now() < warmDeadline) {
      const seen = new Set();
      const unsub = adapters[0].onInputs((_from, data) => {
        if (data.byteLength < 12) return;
        const view = new DataView(data.buffer, data.byteOffset);
        if (view.getUint32(0, true) === PING_MAGIC && view.getUint32(4, true) === 0xffffffff) {
          seen.add(data[8]);
        }
      });
      const probe = new Uint8Array(16);
      const pv = new DataView(probe.buffer);
      pv.setUint32(0, PING_MAGIC, true);
      pv.setUint32(4, 0xffffffff, true);
      adapters[0].sendInputs(probe);
      await sleep(250);
      unsub();
      if (seen.size >= peerCount) warmed = true;
    }
    if (!warmed) throw new Error('SFU DataChannel peers did not establish echo within 12s');

    const rtts = [];
    for (let i = 0; i < cfg.samples; i += 1) {
      const payload = new Uint8Array(48);
      const pv = new DataView(payload.buffer);
      pv.setUint32(0, PING_MAGIC, true);
      pv.setUint32(4, i + 1, true);
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        const seen = new Set();
        const timer = setTimeout(() => {
          unsub();
          reject(new Error(`SFU RTT timeout at sample ${i} (seen=${seen.size}/${peerCount})`));
        }, 5000);
        const unsub = adapters[0].onInputs((_from, data) => {
          if (data.byteLength < 12) return;
          const dv = new DataView(data.buffer, data.byteOffset);
          if (dv.getUint32(0, true) === PING_MAGIC && dv.getUint32(4, true) === i + 1) {
            seen.add(data[8]);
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
    return rttStats(rtts);
  } finally {
    for (const a of adapters) a.disconnect();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Control plane: max surviving message size, then a real resumable transfer
// ---------------------------------------------------------------------------------------------------------------------

/** Valid `confirmed-hash` control messages whose `pageHashesB64` field is 16 / 32 / 64 KiB (the schema maximum). */
async function probeControlSize(cfg, adapters) {
  const probes = [];
  for (const chars of [16_384, 32_768, 65_536]) {
    const field = randomBase64Text(chars, chars);
    const message = {
      type: 'confirmed-hash',
      attemptId: 1,
      slot: 0,
      frame: chars,
      rdramHash: 0xdeadbeef,
      cpuHash: 0x12345678,
      pageHashesB64: field,
    };
    ControlMessageSchema.parse(message); // the probe itself must be a valid control message
    const wireBytes = encoder.encode(JSON.stringify({ fromSlot: 0, message })).byteLength;
    const sent = cfg.mutant === 'size' ? { ...message, pageHashesB64: field.slice(0, 32_768) } : message;

    let ok = false;
    let error = null;
    try {
      const received = new Promise((resolve) => {
        const unsub = adapters[1].onControl((_from, msg) => {
          if (msg.type === 'confirmed-hash' && msg.frame === chars) {
            unsub();
            resolve(msg);
          }
        });
      });
      adapters[0].sendControl(sent, 1);
      const got = ControlMessageSchema.parse(await withTimeout(received, 8000, `${wireBytes}B control message`));
      const sameSha =
        (await computeSha256Hex(encoder.encode(got.pageHashesB64))) === (await computeSha256Hex(encoder.encode(field)));
      ok = got.pageHashesB64 === field && sameSha;
      if (!ok) error = `payload mismatch (received ${got.pageHashesB64.length} of ${chars} chars)`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    probes.push({ fieldChars: chars, wireBytes, ok, error });
  }
  const maxSurvivingMsgBytes = probes.reduce((max, p) => (p.ok ? Math.max(max, p.wireBytes) : max), 0);
  return { maxSurvivingMsgBytes, probes };
}

/** The hop between the real sender and the transport; carries the seeded 'drop-chunk' / 'corrupt-byte' bugs. */
function seededHop(inner, mutant, metrics) {
  let chunkNo = -1;
  return {
    getBufferedAmount: () => inner.getBufferedAmount(),
    sendControl(message, targetSlot) {
      if (message.type !== 'transfer-chunk') {
        inner.sendControl(message, targetSlot);
        return;
      }
      chunkNo += 1;
      metrics.chunksOffered += 1;
      if (mutant === 'drop-chunk' && chunkNo === 5) return;
      const out =
        mutant === 'corrupt-byte' && chunkNo === 3 ? { ...message, dataB64: flipOneBit(message.dataB64) } : message;
      inner.sendControl(out, targetSlot);
      metrics.maxBufferedObserved = Math.max(metrics.maxBufferedObserved, inner.getBufferedAmount());
    },
  };
}

/** Drives the REAL sender with its own backpressure contract until the receiver settles or the deadline passes. */
async function driveTransfer({ label, payload, sink, subscribe, mutant, timeoutMs, afterIngest }) {
  const payloadSha256 = await computeSha256Hex(payload);
  const transferId = `g6-${label}`;
  const metrics = { chunksOffered: 0, maxBufferedObserved: 0, pauses: 0 };
  const hop = seededHop(sink, mutant, metrics);
  const sender = new ResumableTransferSender({
    transferId,
    attemptId: 1,
    recipientSlot: 1,
    payload,
    payloadSha256,
    sink: hop,
  });
  const receiver = new ResumableTransferReceiver({
    transferId,
    totalBytes: payload.byteLength,
    expectedSha256: payloadSha256,
    stallDeadlineMs: timeoutMs,
  });

  let settle;
  const settled = new Promise((resolve) => {
    settle = resolve;
  });
  subscribe(async (rawMessage) => {
    const message = ControlMessageSchema.parse(rawMessage);
    const result = await receiver.ingest(message, Date.now());
    afterIngest?.(receiver);
    if (result.status !== 'in-progress') settle(result);
  });

  const t0 = performance.now();
  const pump = (async () => {
    for (;;) {
      const progress = sender.pump();
      if (progress.complete || progress.cancelled) return progress;
      if (progress.pausedForBackpressure) {
        metrics.pauses += 1;
        while (sink.getBufferedAmount() > DEFAULT_LOW_WATER_BYTES) {
          if (performance.now() - t0 > timeoutMs) return progress;
          await sleep(1);
        }
      }
      if (performance.now() - t0 > timeoutMs) return progress;
    }
  })();
  const timedOut = sleep(timeoutMs).then(() => ({ status: 'timeout' }));
  const [, result] = await Promise.all([pump, Promise.race([settled, timedOut])]);
  const elapsedMs = performance.now() - t0;

  let byteExact = false;
  let shaOk = false;
  if (result.status === 'complete' && result.payload) {
    shaOk = (await computeSha256Hex(result.payload)) === payloadSha256;
    byteExact = result.payload.byteLength === payload.byteLength && result.payload.every((b, i) => b === payload[i]);
  }
  return {
    label,
    status: result.status,
    payloadBytes: payload.byteLength,
    receivedBytes: result.receivedBytes ?? receiver.getNextExpectedOffset(),
    chunkBytes: DEFAULT_TRANSFER_CHUNK_BYTES,
    highWaterBytes: DEFAULT_HIGH_WATER_BYTES,
    lowWaterBytes: DEFAULT_LOW_WATER_BYTES,
    chunksOffered: metrics.chunksOffered,
    pauses: metrics.pauses,
    maxBufferedObserved: metrics.maxBufferedObserved,
    byteExact,
    shaOk,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    throughputMiBps: Number((payload.byteLength / 1048576 / (elapsedMs / 1000)).toFixed(2)),
  };
}

/** Transfer through the production adapter. The adapter has no bufferedAmount, so the window is sent - acked bytes. */
async function transferOverSfu(cfg, adapters, payload) {
  const ACK_MAGIC = 0x4b41434b;
  const inFlight = { sentRaw: 0, ackedRaw: 0 };
  adapters[0].onInputs((_from, data) => {
    if (data.byteLength < 8) return;
    const view = new DataView(data.buffer, data.byteOffset);
    if (view.getUint32(0, true) === ACK_MAGIC) inFlight.ackedRaw = Math.max(inFlight.ackedRaw, view.getUint32(4, true));
  });
  const sendAck = (receiver) => {
    if (cfg.mutant === 'skip-ack') return; // seeded bug: the receiver never reports progress
    const ack = new Uint8Array(8);
    new DataView(ack.buffer).setUint32(0, ACK_MAGIC, true);
    new DataView(ack.buffer).setUint32(4, receiver.getNextExpectedOffset(), true);
    adapters[1].sendInputs(ack);
  };
  let latestReceiver = null;
  const reAck = setInterval(() => latestReceiver && sendAck(latestReceiver), 50); // acks ride the lossy channel
  try {
    return await driveTransfer({
      label: 'sfu',
      payload,
      mutant: cfg.mutant,
      timeoutMs: cfg.transferTimeoutMs,
      sink: {
        getBufferedAmount: () => inFlight.sentRaw - inFlight.ackedRaw,
        sendControl(message, targetSlot) {
          adapters[0].sendControl(message, targetSlot);
          if (message.type === 'transfer-chunk') inFlight.sentRaw += rawLengthOfBase64(message.dataB64);
        },
      },
      subscribe: (handler) => adapters[1].onControl((_from, message) => void handler(message)),
      afterIngest: (receiver) => {
        latestReceiver = receiver;
        sendAck(receiver);
      },
    });
  } finally {
    clearInterval(reAck);
  }
}

/** Transfer over a real reliable DataChannel: the sender's backpressure reads the channel's own `bufferedAmount`. */
async function transferOverDirect(cfg, payload) {
  const pair = await createPcPair([{ label: 'control', init: { ordered: true } }]);
  const tx = pair.a.control;
  tx.bufferedAmountLowThreshold = DEFAULT_LOW_WATER_BYTES;
  try {
    return await driveTransfer({
      label: 'direct',
      payload,
      mutant: cfg.mutant,
      timeoutMs: cfg.transferTimeoutMs,
      sink: {
        getBufferedAmount: () => tx.bufferedAmount,
        sendControl(message) {
          tx.send(JSON.stringify({ fromSlot: 0, message: ControlMessageSchema.parse(message) }));
        },
      },
      subscribe: (handler) => {
        pair.b.control.onmessage = (ev) => void handler(JSON.parse(ev.data).message);
      },
    });
  } finally {
    pair.close();
  }
}

async function waitControlAndInputsReady(a0, a1) {
  const deadline = performance.now() + 12_000;
  let ctrlReady = false;
  let inputsReady = false;
  const unsubCtrl = a1.onControl((_from, msg) => {
    if (msg.type === 'gap-ask' && msg.attemptId === 1 && msg.targetSlot === 1 && msg.fromFrame === 0) {
      ctrlReady = true;
    }
  });
  const unsubIn = a0.onInputs((_from, data) => {
    if (data.byteLength < 8) return;
    const dv = new DataView(data.buffer, data.byteOffset);
    if (dv.getUint32(0, true) === PING_MAGIC && dv.getUint32(4, true) === 0xfffffffe) inputsReady = true;
  });
  const ping = new Uint8Array(8);
  const pv = new DataView(ping.buffer);
  pv.setUint32(0, PING_MAGIC, true);
  pv.setUint32(4, 0xfffffffe, true);
  try {
    while ((!ctrlReady || !inputsReady) && performance.now() < deadline) {
      if (!ctrlReady) a0.sendControl({ type: 'gap-ask', attemptId: 1, targetSlot: 1, fromFrame: 0, toFrame: 0 }, 1);
      if (!inputsReady) a1.sendInputs(ping);
      await sleep(150);
    }
    if (!ctrlReady || !inputsReady) {
      throw new Error(`SFU control/inputs readiness timed out (ctrl=${ctrlReady}, inputs=${inputsReady})`);
    }
  } finally {
    unsubCtrl();
    unsubIn();
  }
}

async function measureControlPlane(cfg) {
  const payload = randomBytes(cfg.transferBytes, 0x6b6e);
  const adapters = await connectAdapters(cfg, cfg.roomSize, cfg.tokensSize);
  try {
    await waitControlAndInputsReady(adapters[0], adapters[1]);
    const size = await probeControlSize(cfg, adapters);
    const sfuTransfer = await transferOverSfu(cfg, adapters, payload);
    return { size, sfuTransfer, directTransfer: await transferOverDirect(cfg, payload) };
  } finally {
    for (const a of adapters) a.disconnect();
  }
}

globalThis.runG6Bench = async (cfg) => {
  const direct2p = await measureDirectRtt(cfg.samples);
  const mesh4p = await measureMesh4pRtt(cfg.samples);
  const sfu2p = await measureSfuRtt(cfg, cfg.room2p, cfg.tokens2p);
  const sfu4p = await measureSfuRtt(cfg, cfg.room4p, cfg.tokens4p);
  const control = await measureControlPlane(cfg);
  return { direct2p, mesh4p, sfu2p, sfu4p, control, loopbackHubs: cfg.loopback ? getLoopbackHubStats() : [] };
};
