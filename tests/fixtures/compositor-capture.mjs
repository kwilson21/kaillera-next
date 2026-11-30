import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { watchCompositedFrames } from '../composited-frames.mjs';

const [directory, mode] = process.argv.slice(2);
const roles = ['host', 'guest'];
const frames = [505, 506, 507, 508, 509, 510];
const corrected = [506, 507, 508, 509];
const pages = roles.map((role) => {
  const page = new EventEmitter();
  const session = new EventEmitter();
  let acknowledged = 0;
  session.send = async (name) => {
    if (name === 'Page.screencastFrameAck') {
      acknowledged++;
      if (mode === 'ack') throw new Error('Fixture ACK failed');
    }
    if (name === 'Page.stopScreencast' && mode === 'browser-stop') throw new Error('Fixture browser stopped');
  };
  session.detach = async () => {};
  page.context = () => ({ newCDPSession: async () => session });
  page.evaluate = async (fn) => {
    if (fn.name === 'installTag') return { viewport: [800, 500], crop: [0, 40, 800, 500] };
    return {
      startFrame: 504,
      endFrame: 510,
      predictions: 0,
      geometryChanged: false,
      timelineChanged: false,
      replayed: role === 'host' ? corrected : [],
      fighters: frames.map((f) => [f, role === 'host' && corrected.includes(f) ? 2 : 1, 1, 3, 4]),
    };
  };
  return { page, session, role, acknowledged: () => acknowledged };
});
const stop = await watchCompositedFrames(...pages.map(({ page }) => page));
for (const f of frames) {
  for (const { role, session } of pages) {
    if (f === 509 || (role === 'host' && f === 507) || (role === 'guest' && f === 508)) continue;
    const data = readFileSync(join(directory, `${role}-${f}.png`)).toString('base64');
    session.emit('Page.screencastFrame', { data, sessionId: f });
    if (f === 505) session.emit('Page.screencastFrame', { data, sessionId: f });
  }
  if (mode === 'paced') await wait(30);
}
if (mode === 'crash') pages[0].page.emit('crash');
const failures = {
  crash: /closed or crashed/,
  ack: /Fixture ACK failed/,
  'browser-stop': /Fixture browser stopped/,
  limit: /scratch or pending-write limit/,
  decoder: /decoder exited|EPIPE/,
  'disk-error': /EFBIG|file too large/i,
  spawn: /ENOENT/,
};
if (failures[mode]) {
  await assert.rejects(stop, failures[mode]);
} else {
  const result = await stop();
  assert.deepEqual(
    pages.map((s) => s.acknowledged()),
    [5, 5],
  );
  console.log(JSON.stringify(result));
}
assert.deepEqual(readdirSync(process.env.TMPDIR), ['unrelated-capture']);
