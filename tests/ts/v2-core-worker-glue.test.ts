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
export async function loadCore() {
  let steps = 0;
  await new Promise((r) => setTimeout(r, 25));
  return {
    mod: {
      HEAP16: new Int16Array(4),
      _kn_host_audio_get_ptr: () => 0,
      _kn_host_audio_get_frames: () => 0,
      _kn_host_audio_clear: () => {},
      _kn_host_audio_get_rate: () => 44100,
    },
    glExt: null,
    rbInit() {},
    bridge: {
      // After STALL_AFTER steps the engine reports the C edge stall (-5), like a peer that stopped sending.
      step: () => { steps += 1; return steps > Reflect.get(globalThis, STALL_AFTER) ? -5 : 0; },
      feed: (slot, frame) => { Reflect.get(globalThis, FED).push(slot + ':' + frame); return 0; },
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
    w.stallAfter(12); // sim frame 12 (newest local frame 14), then the engine edge-stalls like a silent peer
    w.send(bootMessage(7));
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
