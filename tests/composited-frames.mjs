// Local Chromium benchmark. Mark the same compositor surface that contains the
// game, so a screencast callback arriving a tick late cannot mislabel its image.
import { spawn } from 'node:child_process';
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

export async function watchCompositedFrames(host, guest) {
  const decoder = spawn(
    process.env.KN_BENCH_PYTHON || 'python3',
    [fileURLToPath(new URL('./composited_frames.py', import.meta.url))],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  let output = '';
  decoder.stdout.setEncoding('utf8').on('data', (text) => {
    output += text;
  });
  let failure;
  decoder.stdin.on('error', (err) => {
    failure = err;
  });
  const closed = new Promise((resolve) => {
    decoder.on('error', (err) => {
      failure = err;
    });
    decoder.once('close', resolve);
  });
  const sessions = [];
  const pages = [host, guest];
  async function cleanup() {
    decoder.stdin.end();
    await Promise.allSettled(sessions.map(({ session }) => session.detach()));
    await Promise.allSettled(pages.map((page) => page.evaluate(() => window.__knStopCompositorTag?.())));
  }
  try {
    for (const [index, page] of pages.entries()) {
      const role = index ? 'guest' : 'host';
      const geometry = await page.evaluate(installTag);
      decoder.stdin.write(JSON.stringify({ role, geometry }) + '\n');
      const session = await page.context().newCDPSession(page);
      let dropped = 0;
      sessions.push({ session, dropped: () => dropped });
      session.on('Page.screencastFrame', ({ data, sessionId }) => {
        if (failure || !decoder.stdin.writable || decoder.stdin.writableLength >= 2 * 1024 * 1024) dropped++;
        else decoder.stdin.write(JSON.stringify({ role, data }) + '\n');
        session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      });
      await session.send('Page.startScreencast', { format: 'png', maxWidth: 550, maxHeight: 450, everyNthFrame: 1 });
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  return async () => {
    try {
      await Promise.all(sessions.map(({ session }) => session.send('Page.stopScreencast')));
      for (const [index, page] of [host, guest].entries()) {
        const stats = await page.evaluate(() => window.__knStopCompositorTag());
        stats.dropped = sessions[index].dropped();
        decoder.stdin.write(JSON.stringify({ role: index ? 'guest' : 'host', stats }) + '\n');
      }
      decoder.stdin.end();
      const code = await closed;
      if (failure || code !== 0) throw failure ?? new Error('Compositor frame decoder exited with ' + code);
      return JSON.parse(output);
    } finally {
      await cleanup();
    }
  };
}
