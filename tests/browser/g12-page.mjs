/**
 * G12 browser-side bench (served as a module by tests/browser/v2-real-rom-g12.mjs).
 *
 * Part 1: host capture overhead. The real ROM runs in tests/browser/g12-worker.mjs; `_kn_host_rb_step` is timed with
 *         streaming capture OFF vs ON (`canvas.captureStream(60)` -> live WebRTC publisher -> receiver `<video>`), and
 *         the receiver must decode >= 30 distinct non-black frames.
 * Part 2: 2P streaming input-to-photon latency, Direct (1v1 WebRTC) vs SFU. A guest control packet flips the host
 *         canvas colour; the pulse is timed until the guest `<video>` shows the new colour.
 *
 * Seeded K4 mutants (`cfg.mutant`) are real logic bugs in the measured path:
 *   frozen    ON windows run inside one non-yielding task, so the captured stream stops presenting new frames
 *   overhead  ON windows burn 5 ms of CPU per frame inside the timed `_kn_host_rb_step` section
 *   latency   the host's SFU-path input handler really waits 40 ms before applying the input
 */
import { createLoopbackMediaRelay, LoopbackSfuHub } from '/lib-loopback-sfu.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(3));
};
const latencyStats = (latencies) => ({
  p50Ms: pct(latencies, 0.5),
  p95Ms: pct(latencies, 0.95),
  samples: latencies.length,
});

const ON_BURN_MS = 5;
const SFU_HANDLER_DELAY_MS = 40;

function callWorker(worker, msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      if (ev.data?.ok === false) reject(new Error(ev.data.error));
      else resolve(ev.data);
    };
    const onErr = (e) => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      reject(new Error(e.message || String(e)));
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    worker.postMessage(msg, transfer);
  });
}

async function connectPeers(pcTx, pcRx) {
  pcTx.onicecandidate = (e) => {
    if (e.candidate) pcRx.addIceCandidate(e.candidate);
  };
  pcRx.onicecandidate = (e) => {
    if (e.candidate) pcTx.addIceCandidate(e.candidate);
  };
}

async function negotiate(pcTx, pcRx) {
  const offer = await pcTx.createOffer();
  await pcTx.setLocalDescription(offer);
  await pcRx.setRemoteDescription(offer);
  const answer = await pcRx.createAnswer();
  await pcRx.setLocalDescription(answer);
  await pcTx.setRemoteDescription(answer);
}

async function measureHostCaptureOverhead(cfg) {
  const canvas = document.getElementById('game');
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker('/g12-worker.mjs', { type: 'module' });
  await callWorker(worker, { cmd: 'init', canvas: offscreen, warmupFrames: cfg.warmupFrames }, [offscreen]);

  const half = Math.max(60, Math.floor(cfg.captureFrames / 2));
  const offWindow = { cmd: 'run-window', frames: half, mode: 'paced', burnMs: 0 };
  const onWindow = {
    cmd: 'run-window',
    frames: half,
    mode: cfg.mutant === 'frozen' ? 'burst' : 'paced',
    burnMs: cfg.mutant === 'overhead' ? ON_BURN_MS : 0,
  };

  // Interleave OFF/ON/ON/OFF (half-window each) to cancel thermal drift.
  const offA = (await callWorker(worker, offWindow)).stepMs;

  // Turn ON live captureStream(60) + live WebRTC MediaStream publish -> decode into <video>.
  const stream = canvas.captureStream(60);
  const pcTx = new RTCPeerConnection({ iceServers: [] });
  const pcRx = new RTCPeerConnection({ iceServers: [] });
  await connectPeers(pcTx, pcRx);

  const video = document.getElementById('recvCap');
  const trackReady = new Promise((resolve) => {
    pcRx.ontrack = (ev) => {
      video.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
      video.play().then(resolve, resolve);
    };
  });
  for (const track of stream.getTracks()) pcTx.addTrack(track, stream);
  await negotiate(pcTx, pcRx);
  await trackReady;

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = 64;
  probeCanvas.height = 48;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  const distinctHashes = new Set();
  let counting = true;
  const sampleVideo = () => {
    if (!counting) return;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      probeCtx.drawImage(video, 0, 0, 64, 48);
      const px = probeCtx.getImageData(0, 0, 64, 48).data;
      let nonZero = 0;
      let h = 2166136261;
      for (let i = 0; i < px.length; i += 16) {
        const r = px[i];
        const g = px[i + 1];
        const b = px[i + 2];
        if (r > 4 || g > 4 || b > 4) nonZero = 1;
        h ^= (r << 16) | (g << 8) | b;
        h = Math.imul(h, 16777619) >>> 0;
      }
      if (nonZero) distinctHashes.add(h);
    }
    if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(sampleVideo);
    else requestAnimationFrame(sampleVideo);
  };
  sampleVideo();

  const onA = (await callWorker(worker, onWindow)).stepMs;
  const onB = (await callWorker(worker, onWindow)).stepMs;

  counting = false;
  for (const t of stream.getTracks()) t.stop();
  pcTx.close();
  pcRx.close();
  video.srcObject = null;

  const offB = (await callWorker(worker, offWindow)).stepMs;
  await callWorker(worker, { cmd: 'destroy' });
  worker.terminate();

  const offAll = [...offA, ...offB];
  const onAll = [...onA, ...onB];
  return {
    captureOffP50Ms: pct(offAll, 0.5),
    captureOffP95Ms: pct(offAll, 0.95),
    captureOnP50Ms: pct(onAll, 0.5),
    captureOnP95Ms: pct(onAll, 0.95),
    overheadP50Ms: Number((pct(onAll, 0.5) - pct(offAll, 0.5)).toFixed(3)),
    overheadP95Ms: Number((pct(onAll, 0.95) - pct(offAll, 0.95)).toFixed(3)),
    decodedNonBlackFrames: distinctHashes.size,
    samplesPerMode: offAll.length,
  };
}

function startColorHostLoop(canvas) {
  const ctx = canvas.getContext('2d');
  let targetRed = 20;
  let running = true;
  let tick = 0;
  const draw = () => {
    if (!running) return;
    // Render full-frame high-contrast color state + subtle counter stripe so encoder stays at live 60 Hz.
    ctx.fillStyle = `rgb(${targetRed}, 30, 30)`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = `rgb(20, ${(tick * 17) % 240}, 220)`;
    ctx.fillRect(canvas.width - 32, canvas.height - 32, 32, 32);
    tick += 1;
    setTimeout(draw, 16);
  };
  draw();
  return {
    setRed(r) {
      targetRed = r;
      ctx.fillStyle = `rgb(${targetRed}, 30, 30)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    },
    stop() {
      running = false;
    },
  };
}

function waitForVideoRed(video, probeCtx, wantHigh, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + timeoutMs;
    const check = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        probeCtx.drawImage(video, 0, 0, 16, 16);
        const px = probeCtx.getImageData(4, 4, 4, 4).data;
        let sumR = 0;
        for (let i = 0; i < px.length; i += 4) sumR += px[i];
        const avgR = sumR / (px.length / 4);
        if ((wantHigh && avgR > 165) || (!wantHigh && avgR < 85)) {
          resolve(performance.now());
          return;
        }
      }
      if (performance.now() > deadline) {
        reject(new Error(`Timed out waiting for decoded video color flip (wantHigh=${wantHigh})`));
        return;
      }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

async function timePulses({ pulses, video, sendPulse }) {
  const probe = document.createElement('canvas');
  probe.width = 16;
  probe.height = 16;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  await waitForVideoRed(video, probeCtx, false);
  const latencies = [];
  for (let i = 0; i < pulses; i += 1) {
    const wantHigh = i % 2 === 0;
    const t0 = performance.now();
    await sendPulse(wantHigh);
    const tPhoton = await waitForVideoRed(video, probeCtx, wantHigh);
    latencies.push(tPhoton - t0);
    await sleep(40);
  }
  return latencyStats(latencies);
}

async function measureDirectStreamingLatency(cfg) {
  const canvas = document.getElementById('latSrc');
  const video = document.getElementById('latDst');
  const hostLoop = startColorHostLoop(canvas);
  const stream = canvas.captureStream(60);

  const pcHost = new RTCPeerConnection({ iceServers: [] });
  const pcGuest = new RTCPeerConnection({ iceServers: [] });
  await connectPeers(pcHost, pcGuest);
  const dcHost = pcHost.createDataChannel('inputs', { ordered: false, maxRetransmits: 0 });
  const dcGuestReady = new Promise((resolve) => {
    pcGuest.ondatachannel = (ev) => resolve(ev.channel);
  });
  const videoReady = new Promise((resolve) => {
    pcGuest.ontrack = (ev) => {
      video.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
      video.play().then(resolve, resolve);
    };
  });
  for (const t of stream.getTracks()) pcHost.addTrack(t, stream);
  await negotiate(pcHost, pcGuest);

  const dcGuest = await dcGuestReady;
  await Promise.all([
    videoReady,
    dcGuest.readyState === 'open' ? Promise.resolve() : new Promise((r) => (dcGuest.onopen = r)),
  ]);
  dcHost.onmessage = (ev) => hostLoop.setRed(Number(ev.data) > 0 ? 235 : 20);

  try {
    return await timePulses({
      pulses: cfg.pulses,
      video,
      sendPulse: async (high) => dcGuest.send(high ? '1' : '0'),
    });
  } finally {
    hostLoop.stop();
    for (const t of stream.getTracks()) t.stop();
    dcHost.close();
    dcGuest.close();
    pcHost.close();
    pcGuest.close();
    video.srcObject = null;
  }
}

/** SFU session: host publishes `track`; the guest's `<video>` plays it; guest -> host control bytes. */
async function openSfuSession(cfg, track, video) {
  if (cfg.loopback) {
    const hub = new LoopbackSfuHub(64_000);
    const host = await hub.join();
    const guest = await hub.join();
    const relay = await createLoopbackMediaRelay(track);
    video.srcObject = new MediaStream([relay.guestTrack]);
    await video.play().catch(() => {});
    return {
      onHostData: (cb) => {
        host.channels.lossy.onmessage = (ev) => cb(new Uint8Array(ev.data));
      },
      guestSend: async (bytes) => guest.channels.lossy.send(bytes),
      async close() {
        relay.close();
        hub.leave(host.id);
        hub.leave(guest.id);
      },
    };
  }

  const lk = await import('/livekit-sdk.js');
  const hostRoom = new lk.Room();
  const guestRoom = new lk.Room();
  const videoReady = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('LiveKit guest video track timeout')), 12_000);
    guestRoom.on(lk.RoomEvent.TrackSubscribed, (remote) => {
      if (remote.kind === lk.Track.Kind.Video) {
        clearTimeout(t);
        remote.attach(video);
        video.play().then(resolve, resolve);
      }
    });
  });
  await hostRoom.connect(cfg.livekitUrl, cfg.hostToken);
  await guestRoom.connect(cfg.livekitUrl, cfg.guestToken);
  await hostRoom.localParticipant.publishTrack(track, {
    name: 'game-video',
    simulcast: false,
    videoEncoding: { maxBitrate: 4_000_000, maxFramerate: 60 },
  });
  await videoReady;
  await sleep(400);
  return {
    onHostData: (cb) => hostRoom.on(lk.RoomEvent.DataReceived, (payload) => cb(payload)),
    guestSend: (bytes) => guestRoom.localParticipant.publishData(bytes, { reliable: false, topic: 'inputs' }),
    async close() {
      await hostRoom.disconnect();
      await guestRoom.disconnect();
    },
  };
}

async function measureSfuStreamingLatency(cfg) {
  const canvas = document.getElementById('latSrc');
  const video = document.getElementById('latDst');
  const hostLoop = startColorHostLoop(canvas);
  const stream = canvas.captureStream(60);
  const [videoTrack] = stream.getVideoTracks();
  const delayMs = cfg.mutant === 'latency' ? SFU_HANDLER_DELAY_MS : 0; // seeded bug: host input handler waits
  let session = null;
  try {
    session = await openSfuSession(cfg, videoTrack, video);
    session.onHostData((payload) => {
      const apply = () => hostLoop.setRed(payload[0] > 0 ? 235 : 20);
      if (delayMs > 0) setTimeout(apply, delayMs);
      else apply();
    });
    return await timePulses({
      pulses: cfg.pulses,
      video,
      sendPulse: (high) => session.guestSend(new Uint8Array([high ? 1 : 0])),
    });
  } finally {
    hostLoop.stop();
    for (const t of stream.getTracks()) t.stop();
    await session?.close();
    video.srcObject = null;
  }
}

globalThis.runG12Bench = async (cfg) => {
  const captureOverhead = await measureHostCaptureOverhead(cfg);
  const directStreaming = await measureDirectStreamingLatency(cfg);
  const sfuStreaming = await measureSfuStreamingLatency(cfg);
  return { captureOverhead, directStreaming, sfuStreaming };
};
