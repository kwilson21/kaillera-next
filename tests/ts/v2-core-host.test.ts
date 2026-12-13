import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { GameMode, RoomView, SeatView } from '../../shared/protocol/room-schemas.ts';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import { AttemptMaskRegistry, planEngineBoot, seatMaskOf } from '../../web/play/attempt-plan.ts';
import {
  CoreHost,
  DEFAULT_BOOT_READY_TIMEOUT_MS,
  type CoreBootParams,
  type CoreCanvas,
  type CoreDocument,
  type CoreStage,
  type CoreWorkerLike,
} from '../../web/play/core-host.ts';
import { EngineSession, type EngineHostPort } from '../../web/play/engine-session.ts';
import { FutureInputBuffer } from '../../web/play/future-input-buffer.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LoadedRomRecord } from '../../web/play/rom-library.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

type Log = string[];

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

class FakeCanvas implements CoreCanvas {
  id = '';
  className = '';
  width = 300;
  height = 150;
  tabIndex = -1;
  transferred = false;
  readonly attrs = new Map<string, string>();
  readonly seq: number;
  private readonly log: Log;

  constructor(seq: number, log: Log) {
    this.seq = seq;
    this.log = log;
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  transferControlToOffscreen(): OffscreenCanvas {
    if (this.transferred) throw new Error('InvalidStateError: canvas control already transferred');
    this.transferred = true;
    this.log.push(`canvas#${this.seq}:transfer`);
    const token: OffscreenCanvas = Object.create(null);
    return token;
  }
}

class FakeStage implements CoreStage<FakeCanvas> {
  readonly children: FakeCanvas[] = [];

  querySelector(_selector: 'canvas'): FakeCanvas | null {
    return this.children[0] ?? null;
  }

  contains(node: FakeCanvas): boolean {
    return this.children.includes(node);
  }

  appendChild(node: FakeCanvas): FakeCanvas {
    this.children.push(node);
    return node;
  }

  replaceChild(next: FakeCanvas, prev: FakeCanvas): FakeCanvas {
    const i = this.children.indexOf(prev);
    assert.ok(i >= 0, 'replaceChild target must be inside the stage');
    this.children[i] = next;
    return prev;
  }
}

class FakeDocument implements CoreDocument<FakeCanvas> {
  created = 0;
  private readonly log: Log;

  constructor(log: Log) {
    this.log = log;
  }

  createElement(_tag: 'canvas'): FakeCanvas {
    this.created += 1;
    const canvas = new FakeCanvas(this.created, this.log);
    this.log.push(`canvas#${canvas.seq}:create`);
    return canvas;
  }
}

class FakeWorker implements CoreWorkerLike {
  onmessage: ((ev: { readonly data: WasmWorkerOutMessage }) => void) | null = null;
  onerror: ((ev: { readonly message?: string }) => void) | null = null;
  readonly posted: WasmWorkerInMessage[] = [];
  readonly transfers: Array<Transferable[] | undefined> = [];
  terminated = false;
  readonly seq: number;
  private readonly log: Log;
  private readonly replyToStop: () => boolean;
  private readonly onTerminate: () => void;

  constructor(seq: number, log: Log, replyToStop: () => boolean, onTerminate: () => void) {
    this.seq = seq;
    this.log = log;
    this.replyToStop = replyToStop;
    this.onTerminate = onTerminate;
  }

  postMessage(msg: WasmWorkerInMessage, transfer?: Transferable[]): void {
    assert.equal(this.terminated, false, 'must not post to a terminated worker');
    this.log.push(`worker#${this.seq}:post:${msg.kind}`);
    this.posted.push(msg);
    this.transfers.push(transfer);
    if (msg.kind === 'stop' && this.replyToStop()) {
      const generation = msg.generation;
      queueMicrotask(() => {
        this.emit({ kind: 'stopped', generation, contextLost: true });
      });
    }
  }

  terminate(): void {
    this.terminated = true;
    this.log.push(`worker#${this.seq}:terminate`);
    this.onTerminate();
    // A macrotask queued here must run BEFORE the host creates the next canvas (host yields one macrotask).
    setTimeout(() => {
      this.log.push(`macrotask-after-terminate#${this.seq}`);
    }, 0);
  }

  emit(msg: WasmWorkerOutMessage): void {
    this.onmessage?.({ data: msg });
  }

  bootMessage(): Extract<WasmWorkerInMessage, { kind: 'boot' }> | undefined {
    for (const m of this.posted) if (m.kind === 'boot') return m;
    return undefined;
  }
}

interface Harness {
  readonly host: CoreHost<FakeCanvas>;
  readonly stage: FakeStage;
  readonly doc: FakeDocument;
  readonly log: Log;
  readonly workers: FakeWorker[];
  readonly delivered: WasmWorkerOutMessage[];
  readonly replaced: FakeCanvas[];
  readonly workerErrors: string[];
  readonly bootTimeouts: number[];
  readonly state: { replyToStop: boolean; live: number; maxLive: number };
}

const createdHosts: Array<{ readonly host: CoreHost<FakeCanvas>; readonly state: Harness['state'] }> = [];
afterEach(async () => {
  while (createdHosts.length > 0) {
    const entry = createdHosts.pop();
    if (!entry) continue;
    entry.state.replyToStop = true;
    await entry.host.stop();
  }
});

function makeHarness(
  opts: {
    replyToStop?: boolean;
    teardownTimeoutMs?: number;
    bootReadyTimeoutMs?: number;
    failCreate?: () => boolean;
  } = {},
): Harness {
  const log: Log = [];
  const doc = new FakeDocument(log);
  const stage = new FakeStage();
  const initial = new FakeCanvas(0, log);
  initial.id = PLAY_IDS.playCanvas;
  initial.className = 'v2-canvas';
  initial.width = 640;
  initial.height = 480;
  initial.tabIndex = 0;
  initial.setAttribute('aria-label', 'Game screen');
  initial.setAttribute('data-private', 'must-not-be-copied');
  stage.appendChild(initial);

  const workers: FakeWorker[] = [];
  const delivered: WasmWorkerOutMessage[] = [];
  const replaced: FakeCanvas[] = [];
  const workerErrors: string[] = [];
  const bootTimeouts: number[] = [];
  const state = { replyToStop: opts.replyToStop ?? true, live: 0, maxLive: 0 };

  const host = new CoreHost<FakeCanvas>({
    doc,
    stage,
    workerUrl: '/workers/v2-core-worker.js',
    teardownTimeoutMs: opts.teardownTimeoutMs ?? 1500,
    bootReadyTimeoutMs: opts.bootReadyTimeoutMs ?? DEFAULT_BOOT_READY_TIMEOUT_MS,
    onMessage: (msg) => {
      delivered.push(msg);
    },
    onCanvasReplaced: (canvas) => {
      log.push(`canvas#${canvas.seq}:replaced-hook`);
      replaced.push(canvas);
    },
    onWorkerError: (message) => {
      workerErrors.push(message);
    },
    onBootTimeout: (generation) => {
      bootTimeouts.push(generation);
    },
    createWorker: (url) => {
      assert.equal(url, '/workers/v2-core-worker.js');
      if (opts.failCreate?.()) throw new Error('Worker construction failed');
      const w = new FakeWorker(
        workers.length + 1,
        log,
        () => state.replyToStop,
        () => {
          state.live -= 1;
        },
      );
      workers.push(w);
      state.live += 1;
      state.maxLive = Math.max(state.maxLive, state.live);
      log.push(`worker#${w.seq}:create`);
      return w;
    },
  });
  createdHosts.push({ host, state });
  return { host, stage, doc, log, workers, delivered, replaced, workerErrors, bootTimeouts, state };
}

function bootParams(attemptId = 1, activeSlotMask = 3): CoreBootParams {
  return {
    inputSab: new SharedArrayBuffer(16),
    audioSab: new SharedArrayBuffer(16),
    audioSampleRate: 48000,
    romBuffer: new ArrayBuffer(8),
    attemptId,
    localSlot: 0,
    activeSlotMask,
    delayFrames: 2,
    mode: 'rollback',
  };
}

const statsMsg = (generation: number, frame = 30): WasmWorkerOutMessage => ({
  kind: 'stats',
  generation,
  frame,
  rollbacks: 0,
  fps: 60,
  confirmedFrame: frame - 1,
  confirmedHash: 0,
});

const idx = (log: Log, entry: string): number => {
  const i = log.indexOf(entry);
  assert.ok(i >= 0, `expected "${entry}" in log: ${log.join(' | ')}`);
  return i;
};

describe('CoreHost (fresh Worker + fresh canvas per boot, generation-tagged)', () => {
  it('posts a generation-tagged boot with the fresh offscreen canvas and ROM transferred, and tags later messages', async () => {
    const h = makeHarness();
    const params = bootParams(7, 0b101);
    await h.host.boot(params);

    const worker = h.workers[0];
    assert.ok(worker, 'a Worker was created');
    const boot = worker.bootMessage();
    assert.ok(boot, 'boot posted');
    assert.equal(boot.generation, 1);
    assert.equal(boot.attemptId, 7);
    assert.equal(boot.activeSlotMask, 0b101);
    assert.equal(boot.mode, 'rollback');
    assert.equal(boot.delayFrames, 2);
    assert.equal(boot.romBuffer, params.romBuffer);
    const transfer = worker.transfers[0];
    assert.ok(transfer, 'boot transfers ownership');
    assert.equal(transfer.length, 2);
    assert.equal(transfer[0], boot.canvas, 'offscreen canvas is transferred');
    assert.equal(transfer[1], params.romBuffer, 'ROM buffer is transferred');
    assert.equal(h.host.getGeneration(), 1);

    h.host.postRemoteInput(1, 5, NEUTRAL_INPUT);
    h.host.postRemoteAck(1, 4);
    h.host.pause();
    h.host.resume();
    const tail = worker.posted.slice(1);
    assert.deepEqual(
      tail.map((m) => m.kind),
      ['remote-input', 'remote-ack', 'pause', 'resume'],
    );
    assert.deepEqual(tail[1], { kind: 'remote-ack', generation: 1, slot: 1, ackFrame: 4 });
    for (const m of tail) assert.equal(m.generation, 1);
  });

  it('stops, terminates and dereferences the old worker (and yields a macrotask) strictly BEFORE creating the next canvas and Worker', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(1));
    await h.host.boot(bootParams(2));

    const stop = idx(h.log, 'worker#1:post:stop');
    const terminate = idx(h.log, 'worker#1:terminate');
    const macrotask = idx(h.log, 'macrotask-after-terminate#1');
    const newCanvas = idx(h.log, 'canvas#2:create');
    const hook = idx(h.log, 'canvas#2:replaced-hook');
    const newWorker = idx(h.log, 'worker#2:create');
    assert.ok(stop < terminate, 'stop is posted before terminate');
    assert.ok(terminate < macrotask, 'a macrotask queued at terminate time ...');
    assert.ok(macrotask < newCanvas, '... runs before the new canvas exists');
    assert.ok(
      newCanvas < hook && hook < newWorker,
      'onCanvasReplaced fires after the canvas is attached, before the Worker',
    );
    assert.equal(h.workers[0]?.onmessage, null, 'old worker handlers are dropped');
    assert.equal(h.workers[0]?.terminated, true);
    assert.equal(h.host.getGeneration(), 2);
  });

  it('copies id, class, size, tabIndex and aria-* (only) from the old canvas onto the fresh canvas', async () => {
    const h = makeHarness();
    const initial = h.host.getCanvas();
    await h.host.boot(bootParams(1));
    const fresh = h.host.getCanvas();
    assert.notEqual(fresh, initial, 'the canvas is always replaced, even on the first boot');
    assert.equal(fresh.id, PLAY_IDS.playCanvas);
    assert.equal(fresh.className, 'v2-canvas');
    assert.equal(fresh.width, 640);
    assert.equal(fresh.height, 480);
    assert.equal(fresh.tabIndex, 0);
    assert.equal(fresh.getAttribute('aria-label'), 'Game screen');
    assert.equal(fresh.getAttribute('data-private'), null);
    assert.deepEqual(h.stage.children, [fresh], 'the fresh canvas replaced the old one inside the stage');
  });

  it('drops out-of-generation messages and forwards in-generation ones', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(1));
    const first = h.workers[0];
    await h.host.boot(bootParams(2));
    const second = h.workers[1];
    assert.ok(first && second);

    first.emit(statsMsg(1, 11));
    second.emit(statsMsg(1, 12));
    second.emit(statsMsg(3, 13));
    second.emit({ kind: 'ready', generation: 2, frame: 0, numPlayers: 2, activeSlotMask: 3 });
    second.emit(statsMsg(2, 14));

    assert.deepEqual(
      h.delivered.map((m) => (m.kind === 'stats' ? `stats:${m.frame}` : m.kind)),
      ['ready', 'stats:14'],
    );
  });

  it('falls back to a wall-clock timeout when "stopped" never arrives, and ignores a wrong-generation "stopped"', async () => {
    const timeoutMs = 40;
    const h = makeHarness({ replyToStop: false, teardownTimeoutMs: timeoutMs });
    await h.host.boot(bootParams(1));
    const first = h.workers[0];
    assert.ok(first);

    const startedAt = performance.now();
    const second = h.host.boot(bootParams(2));
    await tick();
    first.emit({ kind: 'stopped', generation: 99, contextLost: false });
    await second;
    const elapsed = performance.now() - startedAt;

    assert.ok(
      elapsed >= timeoutMs - 5,
      `teardown waited for the wall-clock timeout (elapsed ${elapsed.toFixed(1)} ms)`,
    );
    assert.equal(first.terminated, true);
    assert.equal(h.workers.length, 2);
    assert.ok(idx(h.log, 'worker#1:terminate') < idx(h.log, 'canvas#2:create'));
    assert.equal(h.host.getGeneration(), 2);
  });

  it('does not wait for the timeout when "stopped" arrives', async () => {
    const h = makeHarness({ teardownTimeoutMs: 10_000 });
    await h.host.boot(bootParams(1));
    const startedAt = performance.now();
    await h.host.boot(bootParams(2));
    assert.ok(performance.now() - startedAt < 1000, 'stopped short-circuits the 10 s fallback');
  });

  it('serializes concurrent boot() calls: a later call supersedes earlier pending ones (only the last creates a Worker)', async () => {
    const h = makeHarness();
    const a = h.host.boot(bootParams(1));
    const b = h.host.boot(bootParams(2));
    const c = h.host.boot(bootParams(3));
    await Promise.all([a, b, c]);

    assert.equal(h.workers.length, 1, 'only the last boot created a Worker');
    assert.equal(h.workers[0]?.bootMessage()?.attemptId, 3);
    assert.equal(h.replaced.length, 1, 'only one canvas was created');
    assert.equal(h.host.getGeneration(), 1);
  });

  it('serializes a boot that is already tearing down the old worker with a later boot (no overlap, last wins)', async () => {
    const h = makeHarness({ replyToStop: false, teardownTimeoutMs: 10_000 });
    await h.host.boot(bootParams(1));
    const first = h.workers[0];
    assert.ok(first);

    const b = h.host.boot(bootParams(2));
    await tick();
    assert.ok(h.log.includes('worker#1:post:stop'), 'boot B is mid-teardown');
    const c = h.host.boot(bootParams(3));
    first.emit({ kind: 'stopped', generation: 1, contextLost: true });
    await Promise.all([b, c]);

    assert.equal(h.workers.length, 2, 'boot B never created a Worker');
    assert.equal(h.workers[1]?.bootMessage()?.attemptId, 3);
    assert.equal(h.state.maxLive, 1);
    assert.equal(h.replaced.length, 2, 'one canvas per boot that actually booted');
  });

  it('stop() supersedes a pending boot and leaves no Worker; a later boot works', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(1));
    const pending = h.host.boot(bootParams(2));
    const stopped = h.host.stop();
    await Promise.all([pending, stopped]);

    assert.equal(h.workers.length, 1);
    assert.equal(h.workers[0]?.terminated, true);
    assert.equal(h.host.isRunning(), false);
    h.host.postRemoteInput(1, 1, NEUTRAL_INPUT);
    assert.equal(
      h.workers[0]?.posted.filter((m) => m.kind === 'remote-input').length,
      0,
      'nothing is posted after stop',
    );

    await h.host.boot(bootParams(3));
    assert.equal(h.workers.length, 2);
    assert.equal(h.host.getGeneration(), 2);
    assert.equal(h.host.isRunning(), true);
  });

  it('consumes "stopped" internally and drops every other message while tearing down', async () => {
    const h = makeHarness({ replyToStop: false, teardownTimeoutMs: 10_000 });
    await h.host.boot(bootParams(1));
    const first = h.workers[0];
    assert.ok(first);
    const stopping = h.host.stop();
    await tick();
    first.emit(statsMsg(1, 99));
    first.emit({
      kind: 'local-input',
      generation: 1,
      attemptId: 1,
      slot: 0,
      startFrame: 3,
      ackFrame: 2,
      frames: [NEUTRAL_INPUT],
    });
    first.emit({ kind: 'stopped', generation: 1, contextLost: true });
    await stopping;
    assert.deepEqual(h.delivered, []);
  });

  it('calls onCanvasReplaced exactly once per boot with the canvas now in the stage', async () => {
    const h = makeHarness();
    for (let i = 1; i <= 4; i += 1) {
      await h.host.boot(bootParams(i));
      assert.equal(h.replaced.length, i);
      assert.equal(h.replaced[i - 1], h.host.getCanvas());
      assert.deepEqual(h.stage.children, [h.host.getCanvas()]);
    }
    assert.equal(new Set(h.replaced).size, 4, 'every boot got a distinct canvas');
  });

  it('12 sequential boots leave at most one live Worker and exactly one canvas in the stage, and never transfer a canvas twice', async () => {
    const h = makeHarness();
    for (let i = 1; i <= 12; i += 1) {
      await h.host.boot(bootParams(i));
      assert.equal(h.state.live, 1, `exactly one live Worker after boot ${i}`);
      assert.equal(h.stage.children.length, 1, `exactly one canvas in the stage after boot ${i}`);
      assert.equal(h.host.getGeneration(), i);
    }
    assert.equal(h.state.maxLive, 1, 'two Workers were never alive at the same time');
    assert.equal(h.workers.length, 12);
    assert.equal(h.workers.filter((w) => !w.terminated).length, 1);
    await h.host.stop();
    assert.equal(h.state.live, 0);
  });

  it('forwards Worker errors only from the current worker', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(1));
    const first = h.workers[0];
    assert.ok(first);
    first.onerror?.({ message: 'boom' });
    assert.deepEqual(h.workerErrors, ['boom']);
    await h.host.boot(bootParams(2));
    first.onerror?.({ message: 'stale' });
    assert.deepEqual(h.workerErrors, ['boom'], 'terminated worker handlers are detached');
  });

  it('rejects boot() without a Worker when the browser lacks OffscreenCanvas, then recovers on the next boot', async () => {
    const h = makeHarness();
    const initial = h.host.getCanvas();
    Object.defineProperty(initial, 'transferControlToOffscreen', { value: undefined, configurable: true });
    await assert.rejects(h.host.boot(bootParams(1)), /OffscreenCanvas/);
    assert.equal(h.workers.length, 0);
    assert.equal(h.host.isRunning(), false);

    Object.defineProperty(initial, 'transferControlToOffscreen', {
      value: FakeCanvas.prototype.transferControlToOffscreen,
      configurable: true,
    });
    await h.host.boot(bootParams(2));
    assert.equal(h.workers.length, 1, 'a rejected boot does not poison later boots');
  });

  it('a Worker construction failure rejects that boot only', async () => {
    let fail = true;
    const h = makeHarness({ failCreate: () => fail });
    await assert.rejects(h.host.boot(bootParams(1)), /Worker construction failed/);
    assert.equal(h.host.isRunning(), false);
    fail = false;
    await h.host.boot(bootParams(2));
    assert.equal(h.host.isRunning(), true);
    assert.equal(h.stage.children.length, 1);
  });

  it('bootReadyTimeoutMs fires onBootTimeout + onWorkerError and stops a stalled worker, allowing clean recovery', async () => {
    const h = makeHarness({ bootReadyTimeoutMs: 20, teardownTimeoutMs: 10 });
    await h.host.boot(bootParams(1));
    const w0 = h.workers[0];
    assert.ok(w0);
    const gen = w0.bootMessage()?.generation;
    assert.equal(gen, 1);
    assert.equal(h.host.isRunning(), true);

    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(h.bootTimeouts, [1]);
    assert.equal(h.workerErrors.length, 1);
    assert.match(h.workerErrors[0] ?? '', /Core boot timed out/);
    assert.equal(h.host.isRunning(), false);
    assert.equal(w0.terminated, true);

    await h.host.boot(bootParams(2));
    const w1 = h.workers[1];
    assert.ok(w1);
    const nextGen = w1.bootMessage()?.generation;
    assert.equal(nextGen, 2);
    assert.equal(h.host.isRunning(), true);
    w1.emit({ kind: 'ready', generation: 2, frame: 0, numPlayers: 1, activeSlotMask: 1 });
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(h.bootTimeouts, [1], 'ready clears watchdog on second boot');
  });

  it('cancels the boot watchdog on worker error, superseding boot(), and explicit stop()', async () => {
    const hErr = makeHarness({ bootReadyTimeoutMs: 20 });
    await hErr.host.boot(bootParams(1));
    const wErr = hErr.workers[0];
    assert.ok(wErr);
    const errGen = wErr.bootMessage()?.generation ?? -1;
    wErr.emit({ kind: 'error', generation: errGen, code: 'boot-failed', message: 'boom' });
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(hErr.bootTimeouts, []);
    assert.deepEqual(
      hErr.delivered.map((m) => m.kind),
      ['error'],
    );

    const hSuper = makeHarness({ bootReadyTimeoutMs: 25 });
    await hSuper.host.boot(bootParams(1));
    await hSuper.host.boot(bootParams(2));
    await hSuper.host.stop();
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(hSuper.bootTimeouts, []);
    assert.equal(hSuper.workers.length, 2);
  });
});

const SHA = 'c'.repeat(64);

interface ViewSpec {
  readonly attemptId: number;
  readonly state?: RoomView['state'];
  readonly mode?: GameMode;
  readonly delay?: number;
  /** Pid per slot 0..3 (null/absent = vacant). */
  readonly pids: ReadonlyArray<string | null>;
  readonly sealed?: readonly number[];
  readonly disconnected?: readonly number[];
}

function roomView(spec: ViewSpec): RoomView {
  const seats: SeatView[] = [];
  for (let slot = 0; slot < 4; slot += 1) {
    const pid = spec.pids[slot] ?? null;
    seats.push({
      slot,
      pid,
      name: pid,
      seatGeneration: pid === null ? 0 : 1,
      connected: pid !== null && !(spec.disconnected ?? []).includes(slot),
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: pid !== null,
      sealedAtFrame: (spec.sealed ?? []).includes(slot) ? 100 : null,
    });
  }
  return {
    roomId: 'CORE01',
    roomVersion: spec.attemptId + 1,
    engineVersion: 'v2',
    mode: spec.mode ?? 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: spec.attemptId,
    delay: spec.delay ?? 2,
    gameId: 'ssb64',
    romSha256: SHA,
    sessionSaveHash: null,
    seats,
    spectatorCount: 0,
    state: spec.state ?? 'playing',
  };
}

describe('attempt slot masks (frozen per attemptId, not "highest connected slot + 1")', () => {
  it('seatMaskOf counts occupied, unsealed seats exactly (sparse slots are not padded; disconnected-but-seated counts)', () => {
    assert.equal(seatMaskOf(roomView({ attemptId: 1, pids: ['a', null, null, 'd'] })), 0b1001);
    assert.equal(seatMaskOf(roomView({ attemptId: 1, pids: ['a', 'b', 'c', null], sealed: [1] })), 0b0101);
    assert.equal(seatMaskOf(roomView({ attemptId: 1, pids: ['a', 'b'], disconnected: [1] })), 0b0011);
  });

  it('freezes the mask the first time an attempt is observed; later seat churn does not change it', () => {
    const reg = new AttemptMaskRegistry();
    assert.equal(reg.observe(roomView({ attemptId: 3, pids: ['a', 'b'] })), 0b0011);
    assert.equal(
      reg.observe(roomView({ attemptId: 3, pids: ['a', 'b', 'c'] })),
      0b0011,
      'late joiner does not widen it',
    );
    assert.equal(
      reg.observe(roomView({ attemptId: 3, pids: ['a', 'b'], sealed: [1] })),
      0b0011,
      'seal does not narrow it',
    );
    assert.equal(reg.get(3), 0b0011);
    assert.equal(
      reg.observe(roomView({ attemptId: 4, pids: ['a', 'b', 'c'] })),
      0b0111,
      'a new attempt freezes a new mask',
    );
    assert.equal(reg.get(99), undefined);
  });

  it('returns idle in a room lobby, solo boot with ?solo=1, and a masked boot inside a playing attempt', () => {
    const idle = { kind: 'idle' };
    const solo = { kind: 'boot', attemptId: 0, localSlot: 0, activeSlotMask: 1, delayFrames: 0, mode: 'rollback' };
    assert.deepEqual(
      planEngineBoot({ view: null, soloRequested: false, localSlot: null, frozenMask: undefined }),
      idle,
    );
    assert.deepEqual(
      planEngineBoot({
        view: roomView({ attemptId: 2, state: 'lobby', pids: ['a', 'b'] }),
        soloRequested: false,
        localSlot: 1,
        frozenMask: 0b11,
      }),
      idle,
    );
    assert.deepEqual(
      planEngineBoot({
        view: roomView({ attemptId: 2, pids: ['a', 'b'] }),
        soloRequested: true,
        localSlot: 1,
        frozenMask: 0b11,
      }),
      solo,
    );

    const view = roomView({ attemptId: 2, pids: ['a', null, 'c'], mode: 'lockstep', delay: 4 });
    assert.deepEqual(planEngineBoot({ view, soloRequested: false, localSlot: 2, frozenMask: 0b101 }), {
      kind: 'boot',
      attemptId: 2,
      localSlot: 2,
      activeSlotMask: 0b101,
      delayFrames: 4,
      mode: 'lockstep',
    });
    const streaming = roomView({ attemptId: 2, pids: ['a', 'b'], mode: 'streaming' });
    assert.deepEqual(
      planEngineBoot({
        view: streaming,
        soloRequested: false,
        localSlot: 0,
        frozenMask: undefined,
        streamingGuestEnabled: true,
      }),
      {
        kind: 'boot',
        attemptId: 2,
        localSlot: 0,
        activeSlotMask: 0b11,
        delayFrames: 0,
        mode: 'rollback',
        streamingHost: true,
      },
    );
    assert.deepEqual(
      planEngineBoot({
        view: streaming,
        soloRequested: false,
        localSlot: 1,
        frozenMask: undefined,
        streamingGuestEnabled: true,
      }),
      {
        kind: 'stream-guest',
        attemptId: 2,
        localSlot: 1,
        hostSlot: 0,
      },
    );
    // Without streamingGuestEnabled (production live-emulator before Wave D2), falls back to legacy rollback boot.
    assert.deepEqual(planEngineBoot({ view: streaming, soloRequested: false, localSlot: 1, frozenMask: undefined }), {
      kind: 'boot',
      attemptId: 2,
      localSlot: 1,
      activeSlotMask: 0b11,
      delayFrames: 2,
      mode: 'rollback',
    });
    assert.deepEqual(
      planEngineBoot({
        view: streaming,
        soloRequested: false,
        localSlot: null,
        frozenMask: undefined,
        streamingGuestEnabled: true,
      }),
      {
        kind: 'spectate',
        attemptId: 2,
      },
    );
    const lone = planEngineBoot({
      view: roomView({ attemptId: 2, pids: ['a'], delay: 3 }),
      soloRequested: false,
      localSlot: 0,
      frozenMask: undefined,
    });
    assert.equal(lone.kind === 'boot' ? lone.delayFrames : null, 0, 'a one-seat attempt is solo: delay 0');
  });

  it('reports spectate when this client holds no seat in the frozen mask', () => {
    const view = roomView({ attemptId: 5, pids: ['a', 'b'] });
    assert.deepEqual(planEngineBoot({ view, soloRequested: false, localSlot: null, frozenMask: 0b11 }), {
      kind: 'spectate',
      attemptId: 5,
    });
    assert.deepEqual(planEngineBoot({ view, soloRequested: false, localSlot: 2, frozenMask: 0b11 }), {
      kind: 'spectate',
      attemptId: 5,
    });
  });
});

class RecordingHost implements EngineHostPort {
  readonly events: string[] = [];
  readonly boots: CoreBootParams[] = [];
  /** What the Worker would own after the transfer: the ROM bytes as they were at `boot` time. */
  readonly romBytes: number[][] = [];
  readonly remote: Array<{ slot: number; frame: number }> = [];
  readonly acks: Array<{ slot: number; ackFrame: number }> = [];
  readonly seals: Array<{ slot: number; sealFrame: number }> = [];
  gate: Promise<void> | null = null;
  failBoot = false;
  failInstall = false;

  async boot(params: CoreBootParams): Promise<void> {
    this.events.push(`boot:${params.attemptId}`);
    this.boots.push(params);
    this.romBytes.push([...new Uint8Array(params.romBuffer)]);
    // A real `postMessage(..., [romBuffer])` detaches the buffer on this side; mirror it so aliasing bugs bite.
    structuredClone(params.romBuffer, { transfer: [params.romBuffer] });
    if (this.gate) await this.gate;
    if (this.failBoot) throw new Error('boot exploded');
  }

  async stop(): Promise<void> {
    this.events.push('stop');
  }

  postRemoteInput(slot: number, frame: number): void {
    this.events.push(`remote:${slot}:${frame}`);
    this.remote.push({ slot, frame });
  }

  postRemoteAck(slot: number, ackFrame: number): void {
    this.events.push(`ack:${slot}:${ackFrame}`);
    this.acks.push({ slot, ackFrame });
  }

  postSealSlot(slot: number, sealFrame: number): void {
    this.events.push(`seal:${slot}:${sealFrame}`);
    this.seals.push({ slot, sealFrame });
  }
  installResyncSnapshot = async (f: number): Promise<boolean> => {
    this.events.push(`install:${f}`);
    if (this.failInstall) throw new Error('install failed');
    return true;
  };
  resume = (): void => void this.events.push('resume');
}

function rom(name = 'Smash.z64'): LoadedRomRecord {
  return { sha256: SHA, name, sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array([1, 2, 3, 4]) };
}

function makeSession(
  opts: {
    soloRequested?: boolean;
    localSlot?: number | null;
    enableStreamingGuest?: boolean;
    deferRestoreUntilReady?: boolean;
    pushHostSnapshot?: (f: number, b: Uint8Array) => Promise<boolean>;
  } = {},
) {
  const host = new RecordingHost();
  const notes: string[] = [];
  const state = { localSlot: opts.localSlot === undefined ? 0 : opts.localSlot };
  const baseOpts = {
    host,
    inputSab: new SharedArrayBuffer(16),
    audioSab: new SharedArrayBuffer(16),
    soloRequested: opts.soloRequested ?? false,
    deferRestoreUntilReady: opts.deferRestoreUntilReady,
    pushHostSnapshot: opts.pushHostSnapshot,
    getLocalSlot: () => state.localSlot,
    ensureAudioStarted: async () => 44100,
    onSpectating: (attemptId: number) => {
      notes.push(`spectating:${attemptId}`);
    },
    onBootFailed: (message: string) => {
      notes.push(`failed:${message}`);
    },
    onTornDown: () => {
      notes.push('torn-down');
    },
  };
  const session = new EngineSession(
    opts.enableStreamingGuest === false
      ? baseOpts
      : {
          ...baseOpts,
          onStreamingGuest: (attemptId, localSlot, hostSlot) => {
            notes.push(`stream-guest:${attemptId}:${localSlot}:${hostSlot}`);
          },
        },
  );
  return { host, notes, session, state };
}

const settle = async (): Promise<void> => {
  await tick();
  await tick();
};

describe('EngineSession (new attempt = fresh boot, lobby = teardown, frozen masks, attempt-gated remote inputs)', () => {
  it('keeps room lobby idle when a ROM is selected ("Use"), and boots solo immediately for ?solo=1', async () => {
    const lobby = makeSession();
    await lobby.session.setRom(rom());
    assert.equal(lobby.host.boots.length, 0, 'room lobby ROM selection must not auto-start the game');
    assert.equal(lobby.session.getEngineAttemptId(), null);
    assert.equal(lobby.session.getRom()?.name, 'Smash.z64');

    const { host, session } = makeSession({ soloRequested: true });
    await session.setRom(rom());
    assert.equal(host.boots.length, 1);
    assert.deepEqual(
      {
        attemptId: host.boots[0]?.attemptId,
        localSlot: host.boots[0]?.localSlot,
        mask: host.boots[0]?.activeSlotMask,
        delay: host.boots[0]?.delayFrames,
        mode: host.boots[0]?.mode,
        rate: host.boots[0]?.audioSampleRate,
      },
      { attemptId: 0, localSlot: 0, mask: 1, delay: 0, mode: 'rollback', rate: 44100 },
    );
    assert.deepEqual(host.romBytes[0], [1, 2, 3, 4]);
    assert.equal(session.getEngineAttemptId(), 0);
  });

  it('hands every boot its OWN transferable copy of the ROM, so the library record survives for rematches', async () => {
    const { host, session } = makeSession({ localSlot: 1 });
    const record = rom(); // one record for the whole test: the identity of its buffer is what is asserted
    await session.setRom(record);
    assert.equal(host.boots.length, 0);

    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    assert.notEqual(host.boots[0]?.romBuffer, record.bytes.buffer, 'the Worker never receives the library buffer');
    assert.equal(record.bytes.byteLength, 4, 'transferring the Worker copy did not detach the library record');
    session.applyRoomView(roomView({ attemptId: 2, pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(
      host.romBytes,
      [
        [1, 2, 3, 4],
        [1, 2, 3, 4],
      ],
      'a rematch / new attempt boots with the complete ROM, not a detached 0-byte buffer',
    );
    assert.deepEqual([...record.bytes], [1, 2, 3, 4]);
  });

  it('boots a FRESH engine for every new attemptId while a ROM is loaded, never twice for the same attempt', async () => {
    const { host, session } = makeSession({ localSlot: 1 });
    await session.setRom(rom());
    assert.deepEqual(host.events, []);

    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'], mode: 'lockstep', delay: 3 }));
    await settle();
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'], mode: 'lockstep', delay: 3 }));
    await settle();
    assert.deepEqual(host.events, ['boot:1'], 'repeated views of attempt 1 do not re-boot');
    const first = host.boots[0];
    assert.equal(first?.localSlot, 1);
    assert.equal(first?.activeSlotMask, 0b11);
    assert.equal(first?.mode, 'lockstep');
    assert.equal(first?.delayFrames, 3);

    session.applyRoomView(roomView({ attemptId: 2, pids: ['a', 'b', 'c'], delay: 5 }));
    await settle();
    assert.deepEqual(host.events, ['boot:1', 'boot:2']);
    assert.equal(host.boots[1]?.activeSlotMask, 0b111);
    assert.equal(host.boots[1]?.mode, 'rollback');

    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    assert.equal(host.boots.length, 2, 'a stale lower attempt never re-boots');
  });

  it('freezes the attempt mask at first sight: a ROM loaded after a seat sealed still boots with the original mask', async () => {
    const { host, session } = makeSession({ localSlot: 0 });
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'], sealed: [1] }));
    await session.setRom(rom());
    assert.equal(host.boots.length, 1);
    assert.equal(host.boots[0]?.attemptId, 1);
    assert.equal(host.boots[0]?.activeSlotMask, 0b11);
  });

  it('tears the engine down when a netplay attempt returns to the lobby', async () => {
    const { host, notes, session } = makeSession();
    await session.setRom(rom());
    session.applyRoomView(roomView({ attemptId: 0, state: 'lobby', pids: ['a'] }));
    await settle();
    assert.deepEqual(host.events, [], 'lobby remains idle before Start Game');
    assert.deepEqual(notes, []);

    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    session.applyRoomView(roomView({ attemptId: 1, state: 'lobby', pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.events, ['boot:1', 'stop']);
    assert.deepEqual(notes, ['torn-down']);
    assert.equal(session.getEngineAttemptId(), null);

    session.applyRoomView(roomView({ attemptId: 1, state: 'lobby', pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.events, ['boot:1', 'stop'], 'a second lobby view does not stop twice');

    session.applyRoomView(roomView({ attemptId: 2, pids: ['a', 'b'] }));
    await settle();
    assert.equal(host.boots.at(-1)?.attemptId, 2, 'the next attempt boots a fresh engine');
  });

  it('does not boot without a ROM; the ROM loaded later boots the current playing attempt', async () => {
    const { host, session } = makeSession({ localSlot: 1 });
    session.applyRoomView(roomView({ attemptId: 4, pids: ['a', 'b'] }));
    await settle();
    assert.equal(host.boots.length, 0);
    await session.setRom(rom());
    assert.equal(host.boots[0]?.attemptId, 4);
    assert.equal(host.boots[0]?.localSlot, 1);
  });

  it('stops the engine and reports spectating when this client has no seat in the attempt', async () => {
    const { host, notes, session } = makeSession({ localSlot: null });
    await session.setRom(rom());
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.events, ['stop']);
    assert.deepEqual(notes, ['spectating:1']);
  });

  it('?solo=1 ignores room views entirely', async () => {
    const { host, session } = makeSession({ soloRequested: true });
    await session.setRom(rom());
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    session.applyRoomView(roomView({ attemptId: 1, state: 'lobby', pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.events, ['boot:0']);
  });

  it('only forwards remote inputs of the booted attempt; early inputs of the new attempt wait for the Worker, in order', async () => {
    const { host, session } = makeSession({ localSlot: 0 });
    await session.setRom(rom());
    session.routeRemoteInput(0, 1, 5, NEUTRAL_INPUT);
    assert.deepEqual(host.remote, [], 'no solo attempt is booted in lobby');

    let release: () => void = () => {};
    host.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    assert.equal(host.events.at(-1), 'boot:1', 'boot of attempt 1 is in flight');

    session.routeRemoteInput(0, 1, 6, NEUTRAL_INPUT);
    session.routeRemoteInput(2, 1, 7, NEUTRAL_INPUT);
    session.routeRemoteInput(1, 1, 0, NEUTRAL_INPUT);
    session.routeRemoteInput(1, 1, 1, NEUTRAL_INPUT);
    assert.equal(host.remote.length, 0, 'nothing is posted while the new Worker does not exist yet');

    release();
    await settle();
    assert.deepEqual(host.remote, [
      { slot: 1, frame: 0 },
      { slot: 1, frame: 1 },
    ]);
    session.routeRemoteInput(1, 1, 2, NEUTRAL_INPUT);
    session.routeRemoteInput(0, 1, 9, NEUTRAL_INPUT);
    assert.deepEqual(host.remote.at(-1), { slot: 1, frame: 2 });
    assert.equal(host.remote.length, 3, 'future attempt 2 is not delivered to attempt 1');

    // The held attempt-2 input is delivered to the engine of attempt 2 once that attempt boots.
    session.applyRoomView(roomView({ attemptId: 2, pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.remote.slice(3), [{ slot: 1, frame: 7 }]);
  });

  it('holds remote inputs of a not-yet-adopted attempt and replays them, in order and de-duplicated, when it boots', async () => {
    // The peer authored frames 2..5 of attempt 1 before this client's RoomView/ROM adopted that attempt, and the
    // sender only repeats the newest K frames: dropping these early packets would deadlock the pair for good.
    const { host, session } = makeSession({ localSlot: 0 });
    await session.setRom(rom());
    for (const frame of [2, 3, 4, 5]) session.routeRemoteInput(1, 1, frame, NEUTRAL_INPUT);
    for (const frame of [4, 5, 6]) session.routeRemoteInput(1, 1, frame, NEUTRAL_INPUT); // retransmitted overlap
    session.routeRemoteInput(1, 2, 2, NEUTRAL_INPUT);
    assert.deepEqual(host.remote, [], 'nothing reaches a not-yet-booted engine');

    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b', 'c'] }));
    await settle();
    assert.deepEqual(host.remote, [
      { slot: 1, frame: 2 },
      { slot: 1, frame: 3 },
      { slot: 1, frame: 4 },
      { slot: 1, frame: 5 },
      { slot: 1, frame: 6 },
      { slot: 2, frame: 2 },
    ]);
    session.routeRemoteInput(1, 1, 7, NEUTRAL_INPUT);
    assert.deepEqual(host.remote.at(-1), { slot: 1, frame: 7 }, 'live inputs flow straight through afterwards');
  });

  it('inputs for an attempt that is already over are never held (a torn-down attempt cannot boot again)', async () => {
    const { host, session } = makeSession({ localSlot: 0 });
    await session.setRom(rom());
    session.applyRoomView(roomView({ attemptId: 3, pids: ['a', 'b'] }));
    await settle();
    session.applyRoomView(roomView({ attemptId: 3, state: 'lobby', pids: ['a', 'b'] }));
    await settle();
    assert.equal(session.getEngineAttemptId(), null);
    session.routeRemoteInput(3, 1, 4, NEUTRAL_INPUT); // late packet of the finished attempt
    session.routeRemoteInput(2, 1, 4, NEUTRAL_INPUT);
    session.routeRemoteInput(0, 1, 4, NEUTRAL_INPUT);
    session.applyRoomView(roomView({ attemptId: 4, pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.remote, [], 'attempt 4 starts clean: nothing from attempts 0..3 leaks into it');
  });

  it('forwards remote acks only for the booted attempt and only once its Worker exists', async () => {
    const { host, session } = makeSession({ localSlot: 0 });
    await session.setRom(rom());
    session.routeRemoteAck(0, 1, 9);
    assert.deepEqual(host.acks, []);

    let release: () => void = () => {};
    host.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    session.routeRemoteAck(1, 1, 3); // the new Worker does not exist yet: dropped, a newer ack follows anyway
    session.routeRemoteAck(2, 1, 3); // other attempt
    release();
    await settle();
    session.routeRemoteAck(1, 1, 5);
    session.routeRemoteAck(0, 1, 6); // stale attempt
    assert.deepEqual(host.acks, [{ slot: 1, ackFrame: 5 }]);
  });

  it('a later setRom supersedes an earlier one that has not reached the host yet', async () => {
    const { host, session } = makeSession({ soloRequested: true });
    const a = session.setRom(rom('first.z64'));
    const b = session.setRom(rom('second.z64'));
    await Promise.all([a, b]);
    assert.equal(host.boots.length, 1);
  });

  it('reports a failed boot once and does not retry the same attempt on every RoomView', async () => {
    const { host, notes, session } = makeSession();
    host.failBoot = true;
    await session.setRom(rom());
    assert.deepEqual(notes, []);
    const view = roomView({ attemptId: 1, pids: ['a', 'b'] });
    session.applyRoomView(view);
    await settle();
    session.applyRoomView(view);
    await settle();
    assert.equal(host.boots.length, 1, 'attempt 1 was tried exactly once');
    assert.deepEqual(notes, ['failed:boot exploded']);
  });

  it('is inert after dispose: a ROM load that was still in flight cannot boot a Worker nobody will stop', async () => {
    const { host, notes, session } = makeSession({ localSlot: 0 });
    session.dispose();
    await session.setRom(rom()); // the hashing/caching of a ROM finishing after the user left the room
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    session.routeRemoteInput(1, 1, 2, NEUTRAL_INPUT);
    session.routeRemoteAck(1, 1, 2);
    await settle();
    assert.deepEqual(host.events, ['stop'], 'only the dispose-time stop ever reaches the host');
    assert.deepEqual(notes, []);
    assert.equal(session.getEngineAttemptId(), null);
    assert.equal(session.getRom(), null);
  });

  it('dispose during an in-flight boot discards it and its queued inputs', async () => {
    const { host, session } = makeSession({ localSlot: 0 });
    let release: () => void = () => {};
    host.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loading = session.setRom(rom());
    await settle();
    session.routeRemoteInput(0, 1, 2, NEUTRAL_INPUT);
    session.dispose();
    release();
    await loading;
    await settle();
    assert.deepEqual(host.remote, [], 'queued inputs of the discarded boot are never posted');
    assert.equal(session.getEngineAttemptId(), null);
  });
});

describe('FutureInputBuffer (bounded holding area for inputs of attempts this client has not adopted)', () => {
  const input = NEUTRAL_INPUT;

  it('keeps arrival order, collapses duplicates and hands an attempt over exactly once', () => {
    const buf = new FutureInputBuffer();
    buf.add(5, 1, 10, input);
    buf.add(5, 2, 10, input);
    buf.add(5, 1, 9, input);
    buf.add(5, 1, 10, input);
    assert.deepEqual(
      buf.take(5).map((e) => [e.slot, e.frame]),
      [
        [1, 10],
        [2, 10],
        [1, 9],
      ],
    );
    assert.deepEqual(buf.take(5), []);
  });

  it('is bounded: per-attempt entries drop the NEWEST on overflow, and only the highest attempt ids are kept', () => {
    const buf = new FutureInputBuffer(2, 3);
    for (let f = 0; f < 10; f += 1) buf.add(7, 1, f, input);
    assert.deepEqual(
      buf.take(7).map((e) => e.frame),
      [0, 1, 2],
      'the earliest frames are the ones contiguity needs',
    );

    buf.add(10, 1, 0, input);
    buf.add(11, 1, 0, input);
    buf.add(9, 1, 0, input); // lower than both held attempts: refused
    buf.add(12, 1, 0, input); // evicts the lowest held attempt (10)
    assert.deepEqual(buf.take(9), []);
    assert.deepEqual(buf.take(10), []);
    assert.equal(buf.take(11).length, 1);
    assert.equal(buf.take(12).length, 1);
  });

  it('discardThrough forgets attempts up to and including the given id; clear forgets everything', () => {
    const buf = new FutureInputBuffer();
    buf.add(2, 1, 0, input);
    buf.add(3, 1, 0, input);
    buf.discardThrough(2);
    assert.deepEqual(buf.take(2), []);
    assert.equal(buf.take(3).length, 1);
    buf.add(4, 1, 0, input);
    buf.clear();
    assert.deepEqual(buf.take(4), []);
  });
});

describe('EngineSession ROM identity guard (a client never simulates a different game than the room)', () => {
  const OTHER = 'd'.repeat(64);
  const otherRom = (): LoadedRomRecord => ({ ...rom('Other.z64'), sha256: OTHER });

  it('enforces ROM hash check only on playing attempts, never on solo or idle lobby switching ("Use")', async () => {
    const { host, notes, session } = makeSession({ localSlot: 1 });
    await session.setRom(otherRom());
    assert.equal(host.boots.length, 0, 'loading another ROM in lobby stays idle');
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await settle();
    assert.deepEqual(host.events, [], 'no netplay boot with a mismatching ROM');
    assert.equal(session.getEngineAttemptId(), null, 'the attempt was not adopted');
    assert.equal(notes.length, 1);
    assert.match(
      notes[0] ?? '',
      new RegExp(`failed:.*${SHA}.*${OTHER}`),
      'both the expected and the loaded hash are shown',
    );
    await session.setRom(rom()); // the matching ROM retries
    assert.deepEqual(host.events, ['boot:1']);
    assert.equal(session.getEngineAttemptId(), 1);
  });

  it('refuses a late ROM load while the room is already playing, and says so again on every retry', async () => {
    const { host, notes, session } = makeSession({ localSlot: 1 });
    session.applyRoomView(roomView({ attemptId: 1, pids: ['a', 'b'] }));
    await session.setRom(otherRom());
    await session.setRom(otherRom()); // the user picks the same wrong file again: the reason must not go stale
    assert.deepEqual(host.events, []);
    assert.equal(notes.length, 2, 'every refusal is reported');
    assert.equal(session.getEngineAttemptId(), null);
  });

  it('allows switching ROMs in solo or idle lobby without ROM-mismatch errors', async () => {
    const solo = makeSession({ soloRequested: true });
    solo.session.applyRoomView(roomView({ attemptId: 3, pids: ['a', 'b'] })); // a room hash exists, but solo ignores the room
    await solo.session.setRom(otherRom());
    assert.deepEqual(solo.host.events, ['boot:0']);
    assert.deepEqual(solo.notes, []);
    const lobby = makeSession({ localSlot: 0 });
    lobby.session.applyRoomView(roomView({ attemptId: 1, state: 'lobby', pids: ['a'] })); // lobby view carries the last hash
    await lobby.session.setRom(otherRom());
    assert.deepEqual(lobby.host.events, [], 'lobby ROM switching does not auto-boot');
    assert.deepEqual(lobby.notes, []);
    assert.equal(lobby.session.getRom()?.sha256, OTHER);
  });

  it('CoreHost.queryFrontier + postSealSlot and EngineSession sealed seat forwarding', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(4));
    const qPromise = h.host.queryFrontier(1, 500);
    const qm = h.workers[0]?.posted.find((m) => m.kind === 'query-frontier');
    assert.equal(qm?.kind, 'query-frontier');
    if (qm?.kind === 'query-frontier') {
      h.workers[0]?.emit({
        kind: 'frontier',
        generation: qm.generation,
        requestId: qm.requestId,
        departedSlot: 1,
        highestContiguousFrame: 88,
      });
    }
    assert.equal(await qPromise, 88);
    assert.equal(await h.host.queryFrontier(1, 15), null);
    const rhPromise = h.host.sampleRenderHash(500);
    const rhm = h.workers[0]?.posted.find((m) => m.kind === 'sample-render-hash');
    assert.equal(rhm?.kind, 'sample-render-hash');
    if (rhm?.kind === 'sample-render-hash') {
      h.workers[0]?.emit({
        kind: 'render-hash',
        generation: rhm.generation,
        requestId: rhm.requestId,
        hash: 0x1234abcd,
      });
    }
    assert.equal(await rhPromise, 0x1234abcd);
    assert.equal(await h.host.sampleRenderHash(15), 0);
    const cfPromise = h.host.captureFrame({ maxWidth: 1200, maxHeight: 900, quality: 2, timeoutMs: 500 });
    const cfm = h.workers[0]?.posted.find((m) => m.kind === 'capture-frame');
    assert.deepEqual(cfm, {
      kind: 'capture-frame',
      generation: 1,
      requestId: cfm?.kind === 'capture-frame' ? cfm.requestId : -1,
      maxWidth: 640,
      maxHeight: 480,
      quality: 0.95,
    });
    if (cfm?.kind === 'capture-frame') {
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff]).buffer;
      h.workers[0]?.emit({ kind: 'captured-frame', generation: 1, requestId: cfm.requestId, frame: 44, jpegBytes });
    }
    const cfResult = await cfPromise;
    assert.equal(cfResult?.frame, 44);
    assert.deepEqual([...(cfResult?.bytes ?? [])], [0xff, 0xd8, 0xff]);
    const nullCfPromise = h.host.captureFrame({ timeoutMs: 500 });
    const cfm2 = h.workers[0]?.posted.filter((m) => m.kind === 'capture-frame').at(-1);
    if (cfm2?.kind === 'capture-frame') {
      h.workers[0]?.emit({
        kind: 'captured-frame',
        generation: 1,
        requestId: cfm2.requestId,
        frame: 45,
        jpegBytes: null,
      });
    }
    assert.equal(await nullCfPromise, null);
    assert.equal(await h.host.captureFrame({ timeoutMs: 15 }), null);
    h.host.postSealSlot(1, 100);
    assert.deepEqual(h.workers[0]?.posted.at(-1), {
      kind: 'seal-slot',
      generation: 1,
      departedSlot: 1,
      sealFrame: 100,
    });
    await h.host.stop();

    const { host, session } = makeSession({ localSlot: 0 });
    await session.setRom(rom());
    session.applyRoomView(roomView({ attemptId: 4, pids: ['a', 'b'] }));
    await settle();
    session.applyRoomView(roomView({ attemptId: 4, pids: ['a', 'b'], sealed: [1] }));
    session.applyRoomView(roomView({ attemptId: 4, pids: ['a', 'b'], sealed: [1] }));
    assert.deepEqual(host.seals, [{ slot: 1, sealFrame: 100 }]);
  });

  it('routes non-host streaming players to onStreamingGuest without requiring a ROM or booting WASM', async () => {
    const guest = makeSession({ localSlot: 1 });
    guest.session.applyRoomView(roomView({ attemptId: 7, pids: ['a', 'b'], mode: 'streaming' }));
    await settle();
    assert.equal(guest.host.boots.length, 0);
    assert.deepEqual(guest.notes, ['stream-guest:7:1:0']);

    // Loading a local ROM while in a streaming-guest attempt must not boot WASM.
    await guest.session.setRom(rom());
    assert.equal(guest.host.boots.length, 0);

    // Streaming host boots in rollback mode with delay 0 and ALL attempt controller slots in activeSlotMask.
    const hostPlayer = makeSession({ localSlot: 0 });
    await hostPlayer.session.setRom(rom());
    hostPlayer.session.applyRoomView(roomView({ attemptId: 7, pids: ['a', 'b'], mode: 'streaming' }));
    await settle();
    const hostBoot = hostPlayer.host.boots.at(-1);
    assert.equal(hostBoot?.attemptId, 7);
    assert.equal(hostBoot?.activeSlotMask, 0b11);
    assert.equal(hostBoot?.delayFrames, 0);
    assert.equal(hostBoot?.mode, 'rollback');

    // Without onStreamingGuest consumer wired, EngineSession gates stream-guest routing safely.
    const unconsumed = makeSession({ localSlot: 1, enableStreamingGuest: false });
    await unconsumed.session.setRom(rom());
    unconsumed.session.applyRoomView(roomView({ attemptId: 8, pids: ['a', 'b'], mode: 'streaming' }));
    await settle();
    assert.equal(unconsumed.host.boots.length, 1);
    assert.equal(unconsumed.host.boots.at(-1)?.attemptId, 8);
    assert.deepEqual(unconsumed.notes, []);
  });

  it('CoreHost.exportCheckpointSnapshot resolves payload, times out cleanly, and settles on stop()', async () => {
    const h = makeHarness();
    await h.host.boot(bootParams(1));
    const cp = h.host.exportCheckpointSnapshot(500);
    const m = h.workers[0]?.posted.find((x) => x.kind === 'export-checkpoint-snapshot');
    assert.equal(m?.kind, 'export-checkpoint-snapshot');
    if (m?.kind === 'export-checkpoint-snapshot') {
      const [kind, snapshotBytes] = ['checkpoint-snapshot-exported' as const, new Uint8Array([5, 6])];
      h.workers[0]?.emit({ kind, generation: 1, requestId: m.requestId, frame: 900, snapshotBytes });
    }
    assert.deepEqual(await cp, { frame: 900, snapshotBytes: new Uint8Array([5, 6]) });
    assert.deepEqual(await h.host.exportCheckpointSnapshot(-1), { frame: -1, snapshotBytes: null });
    assert.deepEqual(await h.host.exportCheckpointSnapshot(15), { frame: -1, snapshotBytes: null });
    const inflight = h.host.exportCheckpointSnapshot(500);
    await h.host.stop();
    assert.deepEqual(await inflight, { frame: -1, snapshotBytes: null });
  });

  it('EngineSession.restoreMatchSnapshot covers solo immediate, deferred notifyCoreReady, and multiplayer host pushHostSnapshot', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const solo = makeSession({ soloRequested: true });
    await solo.session.setRom(rom());
    const [ok0, ev0] = [await solo.session.restoreMatchSnapshot(42, bytes), solo.host.events];
    assert.deepEqual([ok0, ev0], [true, ['boot:0', 'install:42', 'resume']]);
    const def = makeSession({ soloRequested: true, deferRestoreUntilReady: true });
    assert.equal(await def.session.restoreMatchSnapshot(77, bytes), true);
    await def.session.setRom(rom());
    assert.deepEqual(def.host.events, ['boot:0']);
    const [ok1, ev1] = [await def.session.notifyCoreReady(), def.host.events];
    assert.deepEqual([ok1, ev1], [true, ['boot:0', 'install:77', 'resume']]);
    const pushed: Array<{ frame: number; len: number }> = [];
    const push = async (frame: number, b: Uint8Array) => (pushed.push({ frame, len: b.byteLength }), true);
    const mh = makeSession({ localSlot: 0, pushHostSnapshot: push });
    const msv = (a: number, mode: GameMode = 'rollback', disconnected: number[] = []) => (
      mh.session.applyRoomView(roomView({ attemptId: a, pids: ['a', 'b'], mode, disconnected })),
      settle()
    );
    await [mh.session.setRom(rom()), msv(3)][1];
    assert.deepEqual([await mh.session.restoreMatchSnapshot(99, bytes), pushed], [true, [{ frame: 99, len: 3 }]]);
    mh.state.localSlot = 1;
    assert.equal(await mh.session.restoreMatchSnapshot(99, bytes), false);
    mh.state.localSlot = 0;
    await msv(4, 'streaming');
    const [okS, evS] = [await mh.session.restoreMatchSnapshot(55, bytes), mh.host.events.slice(-2)];
    assert.deepEqual([okS, pushed.length, evS], [true, 1, ['install:55', 'resume']]);
    await msv(5, undefined, [1]);
    assert.deepEqual([await mh.session.restoreMatchSnapshot(66, bytes), pushed.at(-1)], [true, { frame: 66, len: 3 }]);

    // P1-1, P1-3, P1-4: rom mismatch, guest/null-view guard, teardown/attemptId clear, safe notifyCoreReady rejection.
    assert.equal(await solo.session.restoreMatchSnapshot(77, bytes, OTHER), false);
    solo.host.failInstall = true;
    await solo.session.restoreMatchSnapshot(88, bytes);
    assert.deepEqual(solo.host.events.slice(-2), ['install:88', 'resume']);

    const mp = makeSession({ localSlot: 0, deferRestoreUntilReady: true });
    const sv = (a: number, state: RoomView['state'] = 'playing') => (
      mp.session.applyRoomView(roomView({ attemptId: a, state, pids: ['a'] })),
      settle()
    );
    await mp.session.setRom(rom());
    assert.equal(await mp.session.restoreMatchSnapshot(11, bytes), true);
    await sv(1);
    assert.deepEqual([await mp.session.notifyCoreReady(), mp.host.events.includes('install:11')], [true, true]);
    await sv(1, 'lobby');
    await mp.session.restoreMatchSnapshot(12, bytes);
    await sv(2);
    await sv(3);
    assert.deepEqual([await mp.session.notifyCoreReady(), mp.host.events.includes('install:12')], [false, false]);
    mp.state.localSlot = 1;
    assert.equal(await mp.session.restoreMatchSnapshot(13, bytes), false);
    const nv = makeSession({ localSlot: 0 });
    await [nv.session.setRom(rom()), nv.session.restoreMatchSnapshot(14, bytes)][1];
    assert.deepEqual([await nv.session.notifyCoreReady(), nv.host.events], [false, []]);
    const rej = makeSession({ soloRequested: true, deferRestoreUntilReady: true });
    rej.host.failInstall = true;
    await [rej.session.restoreMatchSnapshot(15, bytes), rej.session.setRom(rom())][1];
    const [ok2, ev2] = [await rej.session.notifyCoreReady(), rej.host.events];
    assert.deepEqual([ok2, ev2], [false, ['boot:0', 'install:15', 'resume']]);
  });
});
