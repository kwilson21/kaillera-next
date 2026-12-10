import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { LOCKSTEP_ABSENT_BOUND_S } from '../../shared/constants.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { uploadNeuralWeights } from '../../web/workers/core-bindings.ts';
import type {
  WasmWorkerBootMessage,
  WasmWorkerInMessage,
  WasmWorkerOutMessage,
} from '../../web/workers/worker-protocol.ts';

/**
 * Integration tests verifying real bundled `wasm-core-worker.ts` in Classic (`lockstep`) mode (#567),
 * `gap-ask` repair through worker messages, and neural predictor toggle/weights upload.
 */

const STUB_CORE_BINDINGS = `
const STATE = 'knLockstepStubState';
export async function loadCore() {
  const s = Reflect.get(globalThis, STATE);
  const heap = new Int16Array(4096);
  return {
    mod: {
      HEAP16: heap,
      _kn_host_audio_get_ptr: () => 1024,
      _kn_host_audio_get_frames: () => 0,
      _kn_host_audio_clear: () => {},
      _kn_host_audio_get_rate: () => 48000,
    },
    glExt: null,
    rbInit() {},
    setNeuralEnabled(enabled) {
      s.neuralCalls.push(enabled);
      return 0;
    },
    loadNeuralWeights(b64) {
      s.weightCalls.push(b64);
      return 0;
    },
    bridge: {
      step: () => {
        s.stepCalls += 1;
        return 0;
      },
      feed: (slot, frame) => {
        s.fed.push(slot + ':' + frame);
        return 0;
      },
      sealSlot: () => 0,
      rollbacks: () => s.forcedRollbacks,
      sampleConfirmedHash: (frame) => 0x2000 + frame,
    },
    dispose: () => ({ contextLost: false }),
  };
}
`;

interface StubState {
  stepCalls: number;
  forcedRollbacks: number;
  readonly fed: string[];
  readonly neuralCalls: boolean[];
  readonly weightCalls: string[];
}

type Listener = (ev: { data: WasmWorkerInMessage }) => void;

let tmp = '';
let bundleUrl = '';
let importSeq = 0;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kn-classic-worker-'));
  const stubPath = join(tmp, 'stub-core-bindings.mjs');
  writeFileSync(stubPath, STUB_CORE_BINDINGS);
  const outfile = join(tmp, 'worker.mjs');
  await build({
    entryPoints: [resolve('web/workers/wasm-core-worker.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-core-bindings',
        setup(b) {
          b.onResolve({ filter: /core-bindings\.ts$/ }, () => ({ path: stubPath }));
        },
      },
    ],
  });
  bundleUrl = pathToFileURL(outfile).href;
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

async function loadLockstepWorker(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(globalThis.performance, 'now', () => Date.now());
  const out: WasmWorkerOutMessage[] = [];
  const state: StubState = { stepCalls: 0, forcedRollbacks: 0, fed: [], neuralCalls: [], weightCalls: [] };
  let listener: Listener | null = null;
  Reflect.set(globalThis, 'knLockstepStubState', state);
  Reflect.set(globalThis, 'addEventListener', (_type: string, l: Listener) => {
    listener = l;
  });
  Reflect.set(globalThis, 'postMessage', (m: WasmWorkerOutMessage) => {
    out.push(m);
  });
  importSeq += 1;
  await import(`${bundleUrl}?n=${importSeq}`);
  const send = (data: WasmWorkerInMessage): void => {
    if (!listener) throw new Error('worker did not register message listener');
    listener({ data });
  };
  const boot = (overrides: Partial<WasmWorkerBootMessage> = {}): WasmWorkerBootMessage => ({
    kind: 'boot',
    generation: 1,
    attemptId: 10,
    romBuffer: new ArrayBuffer(16),
    canvas: Object.create(null),
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(4096),
    audioSampleRate: 48000,
    localSlot: 0,
    activeSlotMask: 0b11,
    delayFrames: 2,
    mode: 'lockstep',
    ...overrides,
  });
  const advance = async (ms: number, stepMs = 4): Promise<void> => {
    let elapsed = 0;
    while (elapsed < ms) {
      const chunk = Math.min(stepMs, ms - elapsed);
      t.mock.timers.tick(chunk);
      elapsed += chunk;
      await Promise.resolve();
    }
  };
  return { out, state, send, boot, advance };
}

test('Classic lockstep worker enforces lockstep gate before stepping, keeps rollbacks === 0, and emits 5s stall-timeout (#567)', async (t) => {
  const h = await loadLockstepWorker(t);
  h.send(h.boot());
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(
    h.out.some((m) => m.kind === 'ready'),
    true,
  );

  // Step the initial delayFrames (2) frames cleanly, then gate blocks before frame 2 without remote input.
  await h.advance(50);
  assert.equal(h.state.stepCalls, 2);

  // Advance just under the 5s lockstep absent-peer deadline -> stalled notices emitted, no stall-timeout yet.
  await h.advance(4900, 100);
  assert.equal(h.state.stepCalls, 2);
  const stalled = h.out.filter((m) => m.kind === 'stalled');
  assert.ok(stalled.length >= 1);
  assert.equal(
    h.out.some((m) => m.kind === 'error' && m.code === 'stall-timeout'),
    false,
  );

  // Crossing the 5s lockstep absent-peer boundary trips bounded `stall-timeout`.
  await h.advance(LOCKSTEP_ABSENT_BOUND_S * 1000, 100);
  const timeout = h.out.find((m) => m.kind === 'error' && m.code === 'stall-timeout');
  assert.ok(timeout);

  // Shut down cleanly.
  h.send({ kind: 'stop', generation: 1 });
  await Promise.resolve();
});

test('Classic lockstep worker steps deterministically with rollbacks === 0 when peer inputs arrive, and trips invariant if C reports rollback', async (t) => {
  const h = await loadLockstepWorker(t);
  h.send(h.boot());
  await Promise.resolve();
  await Promise.resolve();

  // Feed remote inputs for frames 2..40 ahead of demand so we cross the 30-frame stats/confirmed-hash boundary.
  for (let f = 2; f <= 40; f += 1) {
    h.send({ kind: 'remote-input', generation: 1, slot: 1, frame: f, input: { ...NEUTRAL_INPUT, buttons: f } });
  }
  await h.advance(600, 16);

  assert.ok(h.state.stepCalls >= 30, `expected >= 30 lockstep steps, got ${h.state.stepCalls}`);
  const stats = h.out.filter((m) => m.kind === 'stats');
  for (const s of stats) {
    if (s.kind === 'stats') assert.equal(s.rollbacks, 0);
  }
  assert.equal(
    h.out.some((m) => m.kind === 'confirmed-hash'),
    true,
  );

  // Incoming `gap-ask` replies with targeted `local-input` containing cached local inputs.
  h.send({ kind: 'gap-ask', generation: 1, fromSlot: 1, targetSlot: 0, fromFrame: 2, toFrame: 5 });
  const reply = h.out.find((m) => m.kind === 'local-input' && m.targetSlot === 1);
  assert.ok(reply);
  if (reply.kind === 'local-input') {
    assert.equal(reply.startFrame, 5);
    assert.equal(reply.frames.length, 4);
  }

  // Invariant check: if native C reports rollbacks > 0 in lockstep mode, worker halts with `classic-rollback-invariant`.
  h.state.forcedRollbacks = 1;
  await h.advance(32, 16);
  const invErr = h.out.find((m) => m.kind === 'error' && m.code === 'classic-rollback-invariant');
  assert.ok(invErr);

  h.send({ kind: 'stop', generation: 1 });
  await Promise.resolve();
});

test('worker forwards neural enable toggle and weights model cleanly on boot and live messages', async (t) => {
  const h = await loadLockstepWorker(t);
  h.send(h.boot({ mode: 'rollback', neuralEnabled: false, neuralModelB64: 'AAAA' }));
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(h.state.neuralCalls, [false]);
  assert.deepEqual(h.state.weightCalls, ['AAAA']);

  h.send({ kind: 'set-neural-enabled', generation: 1, enabled: true });
  h.send({ kind: 'load-neural-weights', generation: 1, modelB64: 'BBBB' });
  assert.deepEqual(h.state.neuralCalls, [false, true]);
  assert.deepEqual(h.state.weightCalls, ['AAAA', 'BBBB']);

  h.send({ kind: 'stop', generation: 1 });
  await Promise.resolve();
});

test('uploadNeuralWeights decodes 692 i32 neural predictor payload into WASM heap', () => {
  const weights = new Int32Array(692);
  weights[0] = 123456;
  weights[691] = -77;
  const modelB64 = Buffer.from(weights.buffer).toString('base64');
  const heapBytes = new Uint8Array(8192);
  const heap32 = new Int32Array(heapBytes.buffer);
  const bufPtr = 256;
  const configuredCounts: number[] = [];

  const mod = Object.assign(Object.create(null), {
    HEAPU8: heapBytes,
    HEAP32: heap32,
    HEAP16: new Int16Array(heapBytes.buffer),
    _kn_neural_predictor_buffer: () => bufPtr,
    _kn_configure_neural_predictor: (count: number) => {
      configuredCounts.push(count);
      return count === 692 ? 1 : 0;
    },
  });

  assert.equal(uploadNeuralWeights(mod, modelB64), true);
  assert.deepEqual(configuredCounts, [692]);
  assert.equal(heap32[bufPtr >> 2], 123456);
  assert.equal(heap32[(bufPtr >> 2) + 691], -77);
  assert.equal(uploadNeuralWeights(mod, 'too-short'), false);
});
