import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createAudioRingSab, SabAudioRing } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import type {
  WasmWorkerBootMessage,
  WasmWorkerInMessage,
  WasmWorkerOutMessage,
} from '../../web/workers/worker-protocol.ts';

/**
 * Glue-level tests for `web/workers/wasm-core-worker.ts`: the real worker entrypoint is bundled with a stub
 * `core-bindings.ts` (no WebGL/WASM) and driven through its `message` listener, so the boot/stop sequencing,
 * the generation filter and the early remote-input queue run exactly as shipped.
 */

const STUB_CORE_BINDINGS = `
const FED = 'knGlueFed';
const DISPOSED = 'knGlueDisposed';
const EVENTS = 'knGlueEvents';
const STALL_AFTER = 'knGlueStallAfter';
const PCM = 'knGluePcm';
// Byte address of the stub's kn_audio_buffer inside HEAP16 (non-zero on purpose: the drain must apply ptr >> 1).
const PCM_PTR_BYTES = 2048;
// Sample (step k >= 1, frame i >= 0) of the stub core's PCM: L = k * 1000 + i + 1, R = -L (mirrored by the tests).
export async function loadCore() {
  let steps = 0;
  // Tests that exercise the audio path install a PCM script on globalThis; otherwise the core is silent.
  const pcm = Reflect.get(globalThis, PCM) ?? { framesForStep: () => 0, rate: 44100, coreFrames: 0, okSteps: 0, stalledCalls: 0 };
  const heap = new Int16Array(8192);
  await new Promise((r) => setTimeout(r, 25));
  return {
    mod: {
      HEAP16: heap,
      _kn_host_audio_get_ptr: () => PCM_PTR_BYTES,
      _kn_host_audio_get_frames: () => pcm.coreFrames,
      _kn_host_audio_clear: () => { pcm.coreFrames = 0; },
      _kn_host_audio_get_rate: () => pcm.rate,
    },
    glExt: null,
    rbInit() {},
    exportSnapshot: () => { const b = new Uint8Array(16); new DataView(b.buffer).setInt32(8, steps, true); return b; },
    bridge: {
      // After STALL_AFTER steps the engine reports the C edge stall (-5), like a peer that stopped sending.
      step: () => {
        steps += 1;
        if (steps > Reflect.get(globalThis, STALL_AFTER)) { pcm.stalledCalls += 1; return -5; }
        pcm.okSteps += 1;
        // Like the C host: a forward step APPENDS its PCM to the core buffer until the worker drains and clears it.
        const n = pcm.framesForStep(pcm.okSteps);
        for (let i = 0; i < n; i += 1) {
          const l = pcm.okSteps * 1000 + i + 1;
          const at = (PCM_PTR_BYTES >> 1) + (pcm.coreFrames + i) * 2;
          heap[at] = l;
          heap[at + 1] = -l;
        }
        pcm.coreFrames += n;
        return 0;
      },
      feed: (slot, frame) => { Reflect.get(globalThis, FED).push(slot + ':' + frame); return 0; },
      sealSlot: (slot, sealFrame) => { Reflect.get(globalThis, FED).push('seal:' + slot + ':' + sealFrame); return 0; },
      rollbacks: () => 0,
      sampleConfirmedHash: () => 0,
    },
    dispose: () => {
      Reflect.get(globalThis, DISPOSED).push('disposed');
      Reflect.get(globalThis, EVENTS).push('dispose');
      return { contextLost: true };
    },
  };
}
`;

type Listener = (ev: { data: WasmWorkerInMessage }) => void;

let tmp = '';
let bundleUrl = '';
let importSeq = 0;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kn-worker-glue-'));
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

type PostHook = (msg: WasmWorkerOutMessage) => void;

interface Harness {
  readonly out: WasmWorkerOutMessage[];
  readonly fed: string[];
  readonly disposed: string[];
  /** One ordered log of `dispose` (stub core) and `post:<kind>` (worker postMessage), for sequencing assertions. */
  readonly events: string[];
  /** Runs synchronously inside the worker's `postMessage`, at the exact moment the message is posted. */
  onPost: PostHook | null;
  /** The stub engine reports the C edge stall after this many steps (default: never). */
  stallAfter(steps: number): void;
  send(msg: WasmWorkerInMessage): void;
  sleep(ms: number): Promise<void>;
}

/** Loads a FRESH worker instance (the entrypoint holds single-use module state) behind fake worker globals. */
async function loadWorker(): Promise<Harness> {
  const out: WasmWorkerOutMessage[] = [];
  const fed: string[] = [];
  const disposed: string[] = [];
  const events: string[] = [];
  let listener: Listener | null = null;
  let onPost: PostHook | null = null;
  Reflect.set(globalThis, 'knGlueFed', fed);
  Reflect.set(globalThis, 'knGlueDisposed', disposed);
  Reflect.set(globalThis, 'knGlueEvents', events);
  Reflect.set(globalThis, 'knGlueStallAfter', Number.POSITIVE_INFINITY);
  Reflect.set(globalThis, 'addEventListener', (_type: string, l: Listener) => {
    listener = l;
  });
  Reflect.set(globalThis, 'postMessage', (m: WasmWorkerOutMessage) => {
    out.push(m);
    events.push(`post:${m.kind}`);
    onPost?.(m);
  });
  importSeq += 1;
  await import(`${bundleUrl}?n=${importSeq}`);
  return {
    out,
    fed,
    disposed,
    events,
    get onPost() {
      return onPost;
    },
    set onPost(fn) {
      onPost = fn;
    },
    stallAfter(steps) {
      Reflect.set(globalThis, 'knGlueStallAfter', steps);
    },
    send(msg) {
      if (!listener) throw new Error('worker did not register a message listener');
      listener({ data: msg });
    },
    sleep: (ms) =>
      new Promise((r) => {
        setTimeout(r, ms);
      }),
  };
}

/**
 * Polls until `cond` holds, failing with `what` after `timeoutMs`. Tests wait for observable progress (a posted
 * message, a fed input) instead of sleeping and assuming the worker did the work in that time: the driver caps
 * catch-up at two steps per wake and re-anchors its schedule when it falls behind, so on a starved CI runner a
 * fixed sleep can end before the engine reaches the state the assertion needs, and correct code would fail.
 */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise<void>((r) => {
      setTimeout(r, 5);
    });
  }
}

/** Always stops the worker (even when an assertion throws) so a failing test cannot leave the step loop running. */
async function withWorker(body: (w: Harness) => Promise<void>): Promise<void> {
  const w = await loadWorker();
  try {
    await body(w);
  } finally {
    w.send({ kind: 'stop', generation: 7 });
    await w.sleep(30);
  }
}

/** Node has no OffscreenCanvas; the stubbed `loadCore` never reads it. */
function standInCanvas(): OffscreenCanvas {
  // SAFETY: only ever passed to the stubbed `loadCore`, which ignores it.
  return Object.create(null) satisfies object as OffscreenCanvas;
}

function bootMessage(generation: number): WasmWorkerBootMessage {
  return {
    kind: 'boot',
    generation,
    canvas: standInCanvas(),
    inputSab: createInputSab(),
    audioSab: createAudioRingSab(8192),
    audioSampleRate: 48000,
    romBuffer: new ArrayBuffer(8),
    attemptId: 3,
    localSlot: 0,
    activeSlotMask: 0b11,
    delayFrames: 2,
    mode: 'rollback',
  };
}

const remote = (generation: number, slot: number, frame: number): WasmWorkerInMessage => ({
  kind: 'remote-input',
  generation,
  slot,
  frame,
  input: NEUTRAL_INPUT,
});

test('boot posts ready with the generation and normalized player count, then paces local-input', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
    await waitFor(() => w.out.some((m) => m.kind === 'local-input'), 'the first paced local-input');
    const ready = w.out.find((m) => m.kind === 'ready');
    assert.deepEqual(ready, { kind: 'ready', generation: 7, frame: 0, numPlayers: 2, activeSlotMask: 3 });
    assert.ok(w.out.some((m) => m.kind === 'local-input' && m.generation === 7 && m.attemptId === 3 && m.slot === 0));
    assert.ok(w.out.every((m) => m.generation === 7));
  }));

test('remote inputs that arrive during the async boot are queued, in order, and fed once the driver exists', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    w.send(remote(7, 1, 2));
    w.send(remote(7, 1, 3));
    w.send(remote(6, 1, 99)); // stale generation: ignored
    assert.deepEqual(w.fed, [], 'nothing is fed before the engine exists');
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready (the queue is drained before it is posted)');
    assert.deepEqual(w.fed, ['1:2', '1:3']);
    w.send(remote(7, 1, 4)); // after boot: fed directly
    assert.deepEqual(w.fed, ['1:2', '1:3', '1:4']);
    w.send(remote(5, 1, 5));
    assert.deepEqual(w.fed, ['1:2', '1:3', '1:4'], 'out-of-generation messages are dropped after boot too');
  }));

test('remote inputs for slots outside the attempt are ignored (not queued into the engine)', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    w.send(remote(7, 3, 2)); // slot 3 is not in mask 0b11
    w.send(remote(7, 0, 2)); // local slot is not a remote
    // The worker feeds its queued inputs before it posts `ready`, so after `ready` there is nothing left to feed.
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
    assert.deepEqual(w.fed, []);
  }));

test('stop disposes the core before posting stopped, and is idempotent', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
    w.send({ kind: 'stop', generation: 7 });
    w.send({ kind: 'stop', generation: 7 });
    await waitFor(() => w.out.some((m) => m.kind === 'stopped'), 'stopped');
    const stopped = w.out.filter((m) => m.kind === 'stopped');
    assert.deepEqual(stopped, [{ kind: 'stopped', generation: 7, contextLost: true }]);
    assert.equal(w.disposed.length, 1, 'the core is disposed exactly once');
    // CoreHost terminates the Worker the moment it sees `stopped`: anything after it (loseContext, heap free) is cut off.
    assert.deepEqual(
      w.events.filter((e) => e === 'dispose' || e === 'post:stopped'),
      ['dispose', 'post:stopped'],
      'dispose strictly precedes the stopped notification',
    );
    const before = w.out.length;
    await w.sleep(60);
    assert.equal(w.out.length, before, 'the step loop is silent after stop');
  }));

test('a stop that races the in-flight boot waits for it, disposes the core it created and never posts ready', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    w.send({ kind: 'stop', generation: 7 });
    w.send(remote(7, 1, 2)); // queued input after stop must not reach an engine
    await waitFor(() => w.out.some((m) => m.kind === 'stopped'), 'stopped (the stop waits for the in-flight boot)');
    assert.ok(!w.out.some((m) => m.kind === 'ready'));
    assert.deepEqual(
      w.out.filter((m) => m.kind === 'stopped'),
      [{ kind: 'stopped', generation: 7, contextLost: true }],
    );
    assert.equal(w.disposed.length, 1);
    assert.deepEqual(
      w.events.filter((e) => e === 'dispose' || e === 'post:stopped'),
      ['dispose', 'post:stopped'],
    );
    assert.deepEqual(w.fed, []);
  }));

test('a second boot on the same worker is rejected with boot-failed (workers are single-use)', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    w.send(bootMessage(8));
    const err = w.out.find((m) => m.kind === 'error');
    assert.equal(err?.kind, 'error');
    assert.equal(err?.generation, 8);
    assert.equal(err?.kind === 'error' ? err.code : null, 'boot-failed');
    await waitFor(() => w.out.some((m) => m.kind === 'ready' && m.generation === 7), 'ready for the first boot');
    assert.ok(
      w.out.some((m) => m.kind === 'ready' && m.generation === 7),
      'the first boot is unaffected',
    );
  }));

test('boot flushes stale PCM from the shared audio ring BEFORE ready and the first step', () =>
  withWorker(async (w) => {
    // The audio SAB is created once per page and reused by every Worker generation, so PCM a previous attempt's
    // worker wrote after the main thread's own attempt-boundary flush is only cleared by this boot-time flush.
    const msg = bootMessage(7);
    const ring = new SabAudioRing(msg.audioSab);
    ring.writeInterleaved(new Float32Array(2 * 512).fill(0.5), false);
    assert.equal(ring.getStats().bufferedFrames, 512);
    const seen: Array<{ kind: string; flushEpoch: number; bufferedFrames: number }> = [];
    w.onPost = (m) => {
      if (m.kind === 'ready' || m.kind === 'local-input') seen.push({ kind: m.kind, ...ring.getStats() });
    };
    w.send(msg);
    await waitFor(() => seen.length >= 2, 'ready and the first local-input');
    const [ready, firstStep] = seen;
    assert.equal(ready?.kind, 'ready');
    assert.equal(ready?.flushEpoch, 1, 'flushed once, before ready');
    assert.equal(ready?.bufferedFrames, 0, 'the previous attempt PCM is gone');
    assert.equal(firstStep?.kind, 'local-input', 'the first step ran after the flush');
    assert.equal(firstStep?.flushEpoch, 1);
    assert.equal(firstStep?.bufferedFrames, 0);
  }));

test('remote-ack re-anchors the stalled retransmit at the first frame the peer lacks (generation-filtered)', () =>
  withWorker(async (w) => {
    w.stallAfter(12); // sim frame 12 (newest local frame 14), then the engine edge-stalls
    w.send(bootMessage(7));
    for (let f = 2; f <= 10; f += 1) w.send(remote(7, 1, f)); // keep GGPO pacing unblocked up to step 12
    w.send({ kind: 'remote-ack', generation: 7, slot: 1, ackFrame: 100 }); // precedes the driver: carries no news
    const lastStartFrame = (): number | null => {
      for (let i = w.out.length - 1; i >= 0; i -= 1) {
        const m = w.out[i];
        if (m?.kind === 'local-input') return m.startFrame;
      }
      return null;
    };
    const localInputCount = (): number => w.out.filter((m) => m.kind === 'local-input').length;
    // An ordinary packet carries startFrame = newest frame (sim frame + delay), so a startFrame of 9 can also be the
    // ordinary packet of sim frame 7. Wait for the packet of the stalling step (sim frame 12, newest frame 14) first;
    // the next packet after it can only be a retransmit, because the stalled engine takes no further step.
    await waitFor(
      () => w.out.some((m) => m.kind === 'local-input' && m.startFrame === 14),
      'the packet of the stalling step (newest frame 14)',
    );
    await waitFor(() => lastStartFrame() !== 14, 'the first retransmit after the stall');
    assert.equal(
      lastStartFrame(),
      2 + 7,
      'nothing acked yet: retransmit starts at the oldest authored frame (delay 2)',
    );

    // `send` handles a message synchronously, so any packet counted after `before` was built after these acks.
    const before = localInputCount();
    w.send({ kind: 'remote-ack', generation: 6, slot: 1, ackFrame: 100 }); // stale generation
    w.send({ kind: 'remote-ack', generation: 7, slot: 3, ackFrame: 100 }); // not a participant
    w.send({ kind: 'remote-ack', generation: 7, slot: 0, ackFrame: 100 }); // the local slot
    await waitFor(() => localInputCount() > before, 'a retransmit after the ignored acks');
    assert.equal(lastStartFrame(), 2 + 7, 'ignored acks do not move the window');

    // Packets already sent still end in 9, so waiting for 12 can only be satisfied by a retransmit sent after the ack.
    w.send({ kind: 'remote-ack', generation: 7, slot: 1, ackFrame: 4 });
    await waitFor(() => lastStartFrame() === 5 + 7, 'a retransmit restarting at frame 5 after the valid ack');
    assert.equal(lastStartFrame(), 5 + 7, 'the peer holds frames through 4: repair restarts at 5');
  }));

/**
 * Audio path: `makeHost` wires `onStepped` to the PCM drain, so every forward step moves the core's PCM into the SAB
 * ring (`wasm-core-worker.ts`: `onStepped: drain`, `createAudioDrain(... msg.audioSampleRate ...)`, `ring.flush()` at
 * boot). The stub core above appends scripted PCM per successful step exactly like the C host, so the ring's CONSUMER
 * side (the AudioWorklet's `readPlanar`) is the observation point. The tests pause the engine and then read the step
 * counter: the tick is synchronous (step, then drain), so after `pause` the observed step count S is final and the
 * ring must hold exactly the PCM of those S steps, whatever S the scheduler happened to reach.
 */

interface PcmScript {
  framesForStep: (step: number) => number;
  rate: number;
  /** Frames currently sitting in the stub core's PCM buffer (what `_kn_host_audio_get_frames` reports). */
  coreFrames: number;
  /** Successful (non-stalled) steps taken so far; the first step is 1. */
  okSteps: number;
  /** Step attempts that returned the C edge stall and therefore produced no PCM. */
  stalledCalls: number;
}

/** Stub PCM sample L of (step >= 1, frame >= 0); R is its negation. Mirrors `loadCore` in the stub above. */
const pcmL = (step: number, frame: number): number => step * 1000 + frame + 1;
const INT16_UNIT = 1 / 32768;

/** Runs `body` on a fresh worker whose stub core produces `framesForStep(k)` PCM frames at `rate` on step k. */
async function withPcmWorker(
  framesForStep: (step: number) => number,
  rate: number,
  body: (w: Harness, pcm: PcmScript) => Promise<void>,
): Promise<void> {
  const pcm: PcmScript = { framesForStep, rate, coreFrames: 0, okSteps: 0, stalledCalls: 0 };
  Reflect.set(globalThis, 'knGluePcm', pcm);
  try {
    await withWorker((w) => body(w, pcm));
  } finally {
    Reflect.deleteProperty(globalThis, 'knGluePcm');
  }
}

/** Boots, waits until the engine has taken at least `minSteps`, pauses it (synchronously quiescent) and returns S. */
async function bootAndPauseAfter(
  w: Harness,
  msg: WasmWorkerBootMessage,
  pcm: PcmScript,
  minSteps: number,
): Promise<number> {
  w.send(msg);
  await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
  await waitFor(() => pcm.okSteps >= minSteps, `${minSteps} successful steps`);
  w.send({ kind: 'pause', generation: msg.generation });
  return pcm.okSteps;
}

interface PlanarFrames {
  readonly left: Float32Array;
  readonly right: Float32Array;
}

/** Consumes everything buffered in the ring the way the AudioWorklet does, as planar left/right. */
function consumeAll(ring: SabAudioRing): PlanarFrames {
  const buffered = ring.getStats().bufferedFrames;
  const left = new Float32Array(buffered);
  const right = new Float32Array(buffered);
  assert.equal(ring.readPlanar(left, right), buffered, 'the consumer reads every buffered frame');
  return { left, right };
}

test('audio: every forward step writes the core PCM into the SAB ring, exact and in step order, and drains the core buffer', () =>
  withPcmWorker(
    () => 6,
    48000,
    async (w, pcm) => {
      const msg = bootMessage(7);
      const ring = new SabAudioRing(msg.audioSab);
      const steps = await bootAndPauseAfter(w, msg, pcm, 3);
      assert.ok(steps >= 3);
      assert.equal(pcm.coreFrames, 0, 'the drain cleared the core PCM buffer after the last step');
      const stats = ring.getStats();
      assert.equal(stats.bufferedFrames, 6 * steps, 'one step of PCM per forward step, nothing lost');
      assert.equal(stats.overruns, 0);
      const { left, right } = consumeAll(ring);
      for (let k = 1; k <= steps; k += 1) {
        for (let i = 0; i < 6; i += 1) {
          const at = (k - 1) * 6 + i;
          // Core rate == boot rate (48 kHz): no resampling, so the int16 PCM maps exactly to value / 32768.
          assert.equal(left[at], pcmL(k, i) * INT16_UNIT, `step ${k} frame ${i} left`);
          assert.equal(right[at], -pcmL(k, i) * INT16_UNIT, `step ${k} frame ${i} right`);
        }
      }
      assert.ok(left.every((v) => v > 0) && right.every((v) => v < 0), 'the audio is non-silent: no zero-fill frames');
    },
  ));

test('audio: a step that produced no PCM writes nothing, and a stalled engine writes nothing more', () =>
  withPcmWorker(
    (step) => [5, 0, 3][step - 1] ?? 0,
    48000,
    async (w, pcm) => {
      w.stallAfter(3); // steps 1..3 run, then the engine reports the C edge stall like a silent peer
      const msg = bootMessage(7);
      const ring = new SabAudioRing(msg.audioSab);
      w.send(msg);
      await waitFor(() => pcm.stalledCalls >= 2, 'two stalled step attempts after the three steps');
      w.send({ kind: 'pause', generation: 7 });
      assert.equal(pcm.okSteps, 3);
      assert.equal(ring.getStats().bufferedFrames, 5 + 3, 'the silent step and the stalled attempts add no frames');
      const { left } = consumeAll(ring);
      const expected = [...[0, 1, 2, 3, 4].map((i) => pcmL(1, i)), ...[0, 1, 2].map((i) => pcmL(3, i))];
      assert.deepEqual(
        [...left],
        expected.map((l) => l * INT16_UNIT),
        'step 1 then step 3 back to back: no gap where step 2 was silent',
      );
    },
  ));

for (const c of [
  { name: 'core 44.1 kHz into a 48 kHz ring resamples 6 frames to 7', bootRate: 48000, perStep: 7 },
  { name: 'core 44.1 kHz into a 44.1 kHz ring is unity (6 frames stay 6)', bootRate: 44100, perStep: 6 },
  {
    name: 'a non-positive boot audioSampleRate falls back to a 48 kHz target (6 frames -> 7)',
    bootRate: 0,
    perStep: 7,
  },
]) {
  test(`audio: ${c.name}`, () =>
    withPcmWorker(
      () => 6,
      44100,
      async (w, pcm) => {
        const msg = { ...bootMessage(7), audioSampleRate: c.bootRate };
        const ring = new SabAudioRing(msg.audioSab);
        const steps = await bootAndPauseAfter(w, msg, pcm, 2);
        assert.equal(ring.getStats().bufferedFrames, c.perStep * steps, 'resampled frame count per step');
        const { left, right } = consumeAll(ring);
        assert.equal(left[0], pcmL(1, 0) * INT16_UNIT, 'interpolation starts on the first source frame');
        assert.ok(
          left.every((v) => v > 0) && right.every((v) => v < 0),
          'resampled audio is non-silent and keeps the channel signs',
        );
      },
    ));
}

test('audio: PCM a previous attempt left in the shared ring is flushed at boot and never reaches the consumer', () =>
  withPcmWorker(
    () => 6,
    48000,
    async (w, pcm) => {
      const msg = bootMessage(7);
      const ring = new SabAudioRing(msg.audioSab);
      ring.writeInterleaved(new Float32Array(2 * 512).fill(0.5), false); // stale PCM from the previous worker generation
      const steps = await bootAndPauseAfter(w, msg, pcm, 2);
      const stats = ring.getStats();
      assert.equal(stats.flushEpoch, 1, 'flushed exactly once, at boot');
      assert.equal(stats.bufferedFrames, 6 * steps, 'only this attempt PCM is buffered: the stale 512 frames are gone');
      const { left } = consumeAll(ring);
      assert.equal(left[0], pcmL(1, 0) * INT16_UNIT, 'the first sample the consumer hears is step 1, not stale PCM');
      assert.ok(!left.includes(0.5), 'no stale sample survives anywhere in the stream');
    },
  ));

test('query-frontier responds immediately even while stalled, and seal-slot posts bounded seal-tail', () =>
  withWorker(async (w) => {
    w.stallAfter(10);
    w.send(bootMessage(7));
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
    w.send(remote(7, 1, 2));
    w.send(remote(7, 1, 3));
    w.send(remote(7, 1, 4));
    await waitFor(
      () => w.out.some((m) => m.kind === 'gap-ask' && m.targetSlot === 1),
      'engine reaches GGPO hard-throttle stall and emits gap-ask',
    );
    w.send({ kind: 'query-frontier', generation: 7, requestId: 42, departedSlot: 1 });
    await waitFor(() => w.out.some((m) => m.kind === 'frontier' && m.requestId === 42), 'immediate frontier reply');
    const frontier = w.out.find((m) => m.kind === 'frontier' && m.requestId === 42);
    assert.deepEqual(frontier, {
      kind: 'frontier',
      generation: 7,
      requestId: 42,
      departedSlot: 1,
      highestContiguousFrame: 4,
    });

    w.send({ kind: 'seal-slot', generation: 7, departedSlot: 1, sealFrame: 6 });
    await waitFor(() => w.out.some((m) => m.kind === 'seal-tail'), 'seal-tail emission');
    const tailMsg = w.out.find((m) => m.kind === 'seal-tail');
    assert.equal(tailMsg?.kind, 'seal-tail');
    if (tailMsg?.kind === 'seal-tail') {
      assert.equal(tailMsg.attemptId, 3);
      assert.equal(tailMsg.departedSlot, 1);
      assert.equal(tailMsg.sealFrame, 6);
      assert.ok(tailMsg.inputs.every(([f]) => f >= 0 && f < 6));
    }
  }));

test('export-checkpoint-snapshot exports bytes without pausing the running driver', () =>
  withWorker(async (w) => {
    w.send(bootMessage(7));
    await waitFor(() => w.out.some((m) => m.kind === 'ready'), 'ready');
    await waitFor(() => w.out.some((m) => m.kind === 'local-input'), 'first step');
    const cp = (id: string) => w.out.find((m) => m.kind === 'checkpoint-snapshot-exported' && m.requestId === id);
    let c: WasmWorkerOutMessage | undefined;
    w.send({ kind: 'export-checkpoint-snapshot', generation: 7, requestId: 'cp1' });
    await waitFor(() => Boolean((c = cp('cp1'))), 'cp1');
    assert.ok(c?.kind === 'checkpoint-snapshot-exported' && c.frame >= 1 && c.snapshotBytes?.byteLength === 16);
    const count = w.out.filter((m) => m.kind === 'local-input').length;
    await waitFor(() => w.out.filter((m) => m.kind === 'local-input').length > count, 'driver keeps stepping');
    w.send({ kind: 'pause', generation: 7 });
    w.send({ kind: 'export-checkpoint-snapshot', generation: 7, requestId: 'cp2' });
    await waitFor(() => Boolean((c = cp('cp2'))), 'cp2');
    assert.ok(c?.kind === 'checkpoint-snapshot-exported' && c.frame === -1 && c.snapshotBytes === null);
  }));
