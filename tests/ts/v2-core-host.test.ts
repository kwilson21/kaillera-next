import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NEUTRAL_INPUT } from '../../shared/protocol/wire-codec.ts';
import {
  CoreHost,
  type CoreBootParams,
  type CoreCanvas,
  type CoreDocument,
  type CoreStage,
  type CoreWorkerLike,
} from '../../web/play/core-host.ts';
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
  readonly state: { replyToStop: boolean; live: number; maxLive: number };
}

function makeHarness(
  opts: { replyToStop?: boolean; teardownTimeoutMs?: number; failCreate?: () => boolean } = {},
): Harness {
  const log: Log = [];
  const doc = new FakeDocument(log);
  const stage = new FakeStage();
  const initial = new FakeCanvas(0, log);
  initial.id = 'v2-play-canvas';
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
  const state = { replyToStop: opts.replyToStop ?? true, live: 0, maxLive: 0 };

  const host = new CoreHost<FakeCanvas>({
    doc,
    stage,
    workerUrl: '/workers/v2-core-worker.js',
    teardownTimeoutMs: opts.teardownTimeoutMs ?? 1500,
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
  return { host, stage, doc, log, workers, delivered, replaced, workerErrors, state };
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
    assert.equal(fresh.id, 'v2-play-canvas');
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
});
