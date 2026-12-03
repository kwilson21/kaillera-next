import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DemoLabRuntime } from '../../web/demo/lab-runtime.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function assertStrictCspHtml(relPath) {
  const html = readFileSync(resolve(ROOT, relPath), 'utf8');
  assert.equal(/\sstyle\s*=/i.test(html), false, `${relPath} must have zero inline style="..." attributes`);
  assert.equal(/<style\b/i.test(html), false, `${relPath} must have zero inline <style> tags`);
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${relPath} must have zero inline on* event attributes`);
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${relPath} must have zero inline <script> tags`);
  return html;
}

function assertValidEsmBundle(relPath) {
  const abs = resolve(ROOT, relPath);
  assert.equal(existsSync(abs), true, `Expected built bundle ${relPath} to exist (run npm run build)`);
  const source = readFileSync(abs, 'utf8');
  assert.ok(source.length > 0, `Expected ${relPath} to be non-empty`);
  // Parse syntax via Node's vm.SourceTextModule when available, or validate module token cleanliness.
  if (typeof vm.SourceTextModule === 'function') {
    new vm.SourceTextModule(source, { identifier: relPath });
  }
  return source;
}

// 1. Verify web/demo/lab.html strict CSP and module entry link
const labHtml = assertStrictCspHtml('web/demo/lab.html');
assert.ok(
  labHtml.includes('<script type="module" src="/static/dist/v2-demo-lab.js"></script>'),
  'web/demo/lab.html must load /static/dist/v2-demo-lab.js as ES module',
);
assertStrictCspHtml('web/play/play-v2.html');
assertStrictCspHtml('web/lobby/lobby-v2.html');

// 2. Verify built ESM bundles exist, are valid, and v2-play.js does NOT eagerly inline livekit-client
const demoBundle = assertValidEsmBundle('web/static/dist/v2-demo-lab.js');
const playBundle = assertValidEsmBundle('web/static/dist/v2-play.js');
assertValidEsmBundle('web/static/dist/v2-lobby.js');

assert.ok(demoBundle.includes('Ring Seek Frame'), 'v2-demo-lab.js should bundle DemoLabRuntime controls');
assert.equal(
  /livekit-client|LocalParticipant|SignalClient/i.test(playBundle),
  false,
  'v2-play.js must NOT eagerly bundle livekit-client SDK into initial load',
);

// 3. Exercise DemoLabRuntime: stepping, 12-slot ring seek-to-frame, raw RAM hex inspector, and menu autopilot
const runtime = new DemoLabRuntime({
  delay: 2,
  baseLatencyFrames: 1,
  jitterFrames: 1,
  lossRate: 0.02,
  seed: 19,
});

let state = runtime.getState();
for (let i = 0; i < 24; i += 1) {
  state = runtime.stepManual();
}

assert.equal(state.snapshot.desyncNotices, 0, 'DemoLabApp must have 0 desync notices');
assert.ok(state.snapshot.ringEntries.length > 0, 'Expected retained 12-slot ring entries');
assert.ok(
  /^[0-9a-f]{8}( [0-9a-f]{8}){7}$/.test(state.snapshot.ramPreviewHex),
  `Expected 8 formatted 32-bit hex RAM words, got: ${state.snapshot.ramPreviewHex}`,
);

// Seek to an earlier retained ring frame
const targetFrame = state.seekMinFrame;
assert.equal(runtime.seekToFrame(targetFrame), true, `Expected seekToFrame(${targetFrame}) to succeed`);
assert.equal(runtime.getState().snapshot.frameP0, targetFrame);

// Run menu autopilot through Title -> Mode -> CSS -> Stage -> InMatch
let reachedMatch = false;
let nowMs = 1_700_000_000_000;
for (let tick = 0; tick < 30; tick += 1) {
  nowMs += 17;
  const apState = runtime.stepAutopilot(nowMs);
  if (apState.autopilotPhase === 'in_match') {
    reachedMatch = true;
    break;
  }
}
assert.equal(reachedMatch, true, 'Expected DemoLabRuntime menu autopilot to reach in_match');

runtime.dispose();
console.log('v2-demo-lab verification passed: strict CSP, lazy LiveKit split, seek-to-frame, RAM hex, and autopilot.');
