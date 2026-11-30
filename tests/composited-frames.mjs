// Local Chromium benchmark. Mark the same compositor surface that contains the
// game, so a screencast callback arriving a tick late cannot mislabel its image.
import { spawn } from 'node:child_process';
import { createWriteStream, rmSync } from 'node:fs';
import { once } from 'node:events';
import { mkdtemp, open, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

function installTag() {
  const canvas = document.querySelector('#game canvas');
  const core = window.EJS_emulator.gameManager.Module;
  const rect = canvas.getBoundingClientRect();
  const tag = document.createElement('canvas');
  tag.width = 26;
  tag.height = 1;
  tag.style.cssText =
    'position:fixed;left:0;top:0;width:312px;height:12px;image-rendering:pixelated;z-index:2147483647;pointer-events:none';
  document.body.append(tag);
  const ctx = tag.getContext('2d');
  const original = core._kn_post_tick;
  const predictions = core._kn_get_prediction_count();
  const startFrame = core._kn_get_frame();
  const replayed = new Set();
  const fighters = new Map();
  let geometryChanged = false;
  let timelineChanged = false;
  const setFrame = core._kn_set_frame;
  if (setFrame)
    core._kn_set_frame = function (...args) {
      timelineChanged = true;
      return setFrame.apply(this, args);
    };
  core._kn_post_tick = function (...args) {
    const frame = core._kn_get_frame();
    const replay = core._kn_get_replay_depth() > 0;
    const next = original.apply(this, args);
    const fighterHash = core._kn_hash_ft_buffer?.(next) >>> 0;
    const sample = fighters.get(next);
    if (sample) sample[1] = fighterHash;
    else if (!replay) fighters.set(next, [fighterHash, fighterHash]);
    if (replay) replayed.add(frame + 1);
    else {
      // Two framing bits surround the 24-bit completed emulated frame.
      const word = (next << 1) | 1;
      for (let i = 0; i < 26; i++) {
        ctx.fillStyle = word & (1 << i) ? 'white' : 'black';
        ctx.fillRect(i, 0, 1, 1);
      }
    }
    return next;
  };
  const observer = new ResizeObserver(() => {
    const current = canvas.getBoundingClientRect();
    geometryChanged ||= ['x', 'y', 'width', 'height'].some((k) => Math.abs(current[k] - rect[k]) > 0.5);
  });
  observer.observe(canvas);
  window.__knStopCompositorTag = () => {
    delete window.__knStopCompositorTag;
    observer.disconnect();
    tag.remove();
    core._kn_post_tick = original;
    if (setFrame) core._kn_set_frame = setFrame;
    return {
      startFrame,
      endFrame: core._kn_get_frame(),
      geometryChanged,
      timelineChanged,
      predictions: core._kn_get_prediction_count() - predictions,
      replayed: [...replayed],
      fighters: [...fighters].flatMap(([frame, [first, last]]) => {
        const final = window.__tp?.hashes[frame];
        return first && last && final?.[0] && final?.[2] ? [[frame, first, last, final[0], final[2]]] : [];
      }),
    };
  };
  return { viewport: [innerWidth, innerHeight], crop: [rect.left, rect.top, rect.right, rect.bottom] };
}

const MIB = 1024 * 1024;
const RESERVED_BYTES = 1024 * MIB;
const MAX_PENDING_BYTES = 32 * MIB;

async function decodeSpool(readFd, headers) {
  const decoder = spawn(
    process.env.KN_BENCH_PYTHON || 'python3',
    [fileURLToPath(new URL('./composited_frames.py', import.meta.url)), '--capture-fd'],
    { stdio: ['pipe', 'pipe', 'inherit', readFd] },
  );
  const closed = new Promise((resolve, reject) => {
    decoder.once('error', reject);
    decoder.stdin.once('error', reject);
    decoder.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`Compositor decoder exited with ${code}`)),
    );
  });
  let output = '';
  decoder.stdout.setEncoding('utf8').on('data', (text) => {
    output += text;
  });
  decoder.stdin.end(JSON.stringify(headers));
  try {
    await closed;
    return JSON.parse(output);
  } finally {
    if (decoder.exitCode === null && decoder.signalCode === null) decoder.kill();
  }
}

export async function watchCompositedFrames(host, guest) {
  const limitMiB = Number(process.env.KN_COMPOSITOR_SCRATCH_MIB ?? 1024);
  if (!Number.isSafeInteger(limitMiB) || limitMiB < 1 || !Number.isSafeInteger(limitMiB * MIB)) {
    throw new Error('KN_COMPOSITOR_SCRATCH_MIB must be a positive integer');
  }
  const disk = await statfs(tmpdir());
  const initialFreeBytes = disk.bavail * disk.bsize;
  const scratchLimitBytes = Math.min(limitMiB * MIB, initialFreeBytes - RESERVED_BYTES);
  if (scratchLimitBytes <= 0) throw new Error('Compositor scratch needs 1 GiB of free space in reserve');
  const directory = await mkdtemp(join(tmpdir(), 'kn-composited-'));
  let directoryPresent = true;
  const removeOnExit = () => {
    if (directoryPresent) rmSync(directory, { recursive: true, force: true });
  };
  process.once('exit', removeOnExit);
  const path = join(directory, 'frames.bin');
  const spool = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const sessions = [];
  const tagged = [];
  const pages = [host, guest];
  const roles = ['host', 'guest'];
  const headers = {};
  const received = [0, 0];
  let scratchBytes = 0;
  let peakPendingBytes = 0;
  let reader;
  let failure;
  let cleaning;
  let stopped = false;
  let setupComplete = false;
  const flushed = finished(spool).catch((err) => {
    fail(err);
  });
  const onClose = () => fail(new Error('Compositor page closed or crashed during capture'));
  function cleanup() {
    if (cleaning) return cleaning;
    cleaning = Promise.resolve().then(async () => {
      for (const page of pages) {
        page.off('close', onClose);
        page.off('crash', onClose);
      }
      spool.destroy();
      await flushed;
      await reader?.close();
      try {
        await Promise.allSettled(sessions.map((s) => s.detach()));
        await Promise.allSettled(tagged.map((page) => page.evaluate(() => window.__knStopCompositorTag?.())));
      } finally {
        if (directoryPresent) await rm(directory, { recursive: true, force: true });
        process.off('exit', removeOnExit);
      }
    });
    return cleaning;
  }
  function fail(err) {
    failure ??= err;
    if (setupComplete) cleanup().catch(() => {});
  }
  try {
    await once(spool, 'open');
    // Independent file positions let the decoder start at byte zero. On POSIX
    // the last open descriptor releases the scratch space even after SIGKILL.
    reader = await open(path, 'r');
    if (process.platform !== 'win32') {
      await rm(directory, { recursive: true });
      directoryPresent = false;
      process.off('exit', removeOnExit);
    }
    for (const [index, page] of pages.entries()) {
      const role = roles[index];
      page.once('close', onClose);
      page.once('crash', onClose);
      headers[role] = { geometry: await page.evaluate(installTag) };
      tagged.push(page);
      const session = await page.context().newCDPSession(page);
      sessions.push(session);
      session.on('Page.screencastFrame', ({ data, sessionId }) => {
        session.send('Page.screencastFrameAck', { sessionId }).catch((err) => {
          if (!stopped) fail(err);
        });
        if (failure) return;
        const bytes = Buffer.byteLength(data, 'base64') + 5;
        if (scratchBytes + bytes > scratchLimitBytes || spool.writableLength + bytes > MAX_PENDING_BYTES) {
          fail(new Error('Compositor capture exceeded its scratch or pending-write limit'));
          return;
        }
        const png = Buffer.from(data, 'base64');
        const header = Buffer.allocUnsafe(5);
        header[0] = index;
        header.writeUInt32BE(png.length, 1);
        spool.write(header);
        spool.write(png);
        received[index]++;
        scratchBytes += header.length + png.length;
        peakPendingBytes = Math.max(peakPendingBytes, spool.writableLength);
      });
      await session.send('Page.startScreencast', { format: 'png', maxWidth: 550, maxHeight: 450, everyNthFrame: 1 });
      if (failure) throw failure;
    }
    setupComplete = true;
  } catch (err) {
    const reason = failure ?? err;
    await cleanup();
    throw reason;
  }
  return async () => {
    try {
      if (failure) throw failure;
      await Promise.all(sessions.map((s) => s.send('Page.stopScreencast')));
      stopped = true;
      const stats = await Promise.all(pages.map((page) => page.evaluate(() => window.__knStopCompositorTag())));
      for (const [index, role] of roles.entries()) {
        headers[role].stats = { ...stats[index], dropped: 0, received: received[index] };
      }
      spool.end();
      await flushed;
      if (failure) throw failure;
      const result = await decodeSpool(reader.fd, headers);
      if (failure) throw failure;
      result.capture = {
        scratchBytes,
        scratchLimitBytes,
        initialFreeBytes,
        reservedFreeBytes: RESERVED_BYTES,
        peakPendingBytes,
        pendingLimitBytes: MAX_PENDING_BYTES,
      };
      return result;
    } finally {
      await cleanup();
    }
  };
}
