import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../workers/worker-protocol.ts';
import { canvasSizeForResFactor, clampResFactor } from './resolution-setting.ts';

export interface FrontierWaitHandle {
  done(): void;
  cancel(): void;
}

type BootInMessage = Extract<WasmWorkerInMessage, { kind: 'boot' }>;

/** Everything `boot` needs from the caller; the host adds `kind`, `generation` and the fresh `canvas`. */
export type CoreBootParams = Omit<BootInMessage, 'kind' | 'generation' | 'canvas'>;

/** Structural subset of `Worker` used by `CoreHost` (lets tests inject a fake without a real Worker). */
export interface CoreWorkerLike {
  onmessage: ((ev: { readonly data: WasmWorkerOutMessage }) => void) | null;
  onerror: ((ev: { readonly message?: string }) => void) | null;
  postMessage(msg: WasmWorkerInMessage, transfer?: Transferable[]): void;
  terminate(): void;
}

/** The `<canvas>` members `CoreHost` touches; `HTMLCanvasElement` satisfies it. */
export interface CoreCanvas {
  id: string;
  className: string;
  width: number;
  height: number;
  tabIndex: number;
  getAttributeNames(): string[];
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  transferControlToOffscreen(): OffscreenCanvas;
}

/** The `Document` member `CoreHost` touches; a real `Document` satisfies it. */
export interface CoreDocument<C extends CoreCanvas> {
  createElement(tag: 'canvas'): C;
}

/** The stage members `CoreHost` touches; a real `HTMLElement` satisfies it. */
export interface CoreStage<C extends CoreCanvas> {
  querySelector(selector: 'canvas'): C | null;
  contains(node: C): boolean;
  appendChild(node: C): void;
  replaceChild(next: C, prev: C): void;
}

type PendingRpc = { readonly settle: (msg: WasmWorkerOutMessage | null) => void; readonly wait: FrontierWaitHandle };

export interface CoreHostOptions<C extends CoreCanvas = HTMLCanvasElement> {
  readonly doc: CoreDocument<C>;
  /** PERSISTENT container that owns the `<canvas>`; fullscreen targets THIS, never the canvas. */
  readonly stage: CoreStage<C>;
  /** '/workers/v2-core-worker.js' */
  readonly workerUrl: string;
  /** Wall-clock fallback if the old worker never answers `stop` with `stopped` (default 1500 ms). */
  readonly teardownTimeoutMs?: number;
  /** Wall-clock deadline for a booted Worker to answer `boot` with `ready` or `error` (default 30000 ms). */
  readonly bootReadyTimeoutMs?: number;
  /** Invoked before forced teardown when the booted Worker does not reach `ready` before `bootReadyTimeoutMs`. */
  readonly onBootTimeout?: (generation: number) => void;
  /** Already generation-filtered; never receives `stopped` (consumed internally by teardown). */
  readonly onMessage: (msg: WasmWorkerOutMessage) => void;
  /** Called once per boot, after the fresh canvas is attached to the stage and before the Worker exists. */
  readonly onCanvasReplaced: (canvas: C) => void;
  readonly onWorkerError: (message: string) => void;
  /** Test/lifecycle seam: arms the bounded seal-report wait for `queryFrontier`. */
  readonly startSealWait?: ((onDeadline: () => void, timeoutMs: number) => FrontierWaitHandle) | undefined;
  /** Test seam: defaults to `new Worker(url, { type: 'module' })`. */
  readonly createWorker?: (url: string) => CoreWorkerLike;
}

export const DEFAULT_TEARDOWN_TIMEOUT_MS = 1500;
/** Wall-clock boot-ready deadline matching v1's 30 s loader/boot ceiling (`emulator-boot.ts`, `play.js`). */
export const DEFAULT_BOOT_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_FRONTIER_QUERY_TIMEOUT_MS = 1000;

function createBrowserWorker(url: string): CoreWorkerLike {
  const real = new Worker(url, { type: 'module' });
  const adapter: CoreWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (msg, transfer) => real.postMessage(msg, transfer ?? []),
    terminate: () => real.terminate(),
  };
  real.onmessage = (ev: MessageEvent<WasmWorkerOutMessage>) => adapter.onmessage?.(ev);
  real.onerror = (ev: ErrorEvent) => adapter.onerror?.({ message: ev.message });
  return adapter;
}

const yieldMacrotask = (): Promise<void> => new Promise((resolve) => globalThis.setTimeout(resolve, 0));

/**
 * Owns the emulator Worker + `<canvas>` lifecycle on the main thread.
 *
 * A canvas can be transferred to an OffscreenCanvas exactly once, and a Worker that loaded the WASM core
 * cannot be reconfigured, so every boot (new attempt, new ROM) gets a FRESH Worker and a FRESH `<canvas>`.
 * The old worker is stopped (`stop` -> `stopped`, wall-clock timeout fallback), terminated and dereferenced,
 * and one macrotask is yielded, BEFORE the next canvas/Worker is created, so at most one WASM heap and one
 * WebGL context are alive at any time. Never reloads the page.
 */
export class CoreHost<C extends CoreCanvas = HTMLCanvasElement> {
  private readonly opts: CoreHostOptions<C>;
  private readonly teardownTimeoutMs: number;
  private readonly bootReadyTimeoutMs: number;
  private readonly createWorker: (url: string) => CoreWorkerLike;
  private canvas: C;
  private worker: CoreWorkerLike | null = null;
  private generation = 0;
  private ticket = 0;
  private chain: Promise<void> = Promise.resolve();
  private accepting = false;
  private stopping = false;
  private onStopped: (() => void) | null = null;
  private bootTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private nextFrontierRequestId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly pendingCheckpointRpcs = new Map<string, PendingRpc>();

  constructor(opts: CoreHostOptions<C>) {
    this.opts = opts;
    this.teardownTimeoutMs = opts.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS;
    this.bootReadyTimeoutMs = opts.bootReadyTimeoutMs ?? DEFAULT_BOOT_READY_TIMEOUT_MS;
    this.createWorker = opts.createWorker ?? createBrowserWorker;
    const existing = opts.stage.querySelector('canvas');
    if (existing) {
      this.canvas = existing;
    } else {
      const created = opts.doc.createElement('canvas');
      created.width = 640;
      created.height = 480;
      opts.stage.appendChild(created);
      this.canvas = created;
    }
  }

  getGeneration(): number {
    return this.generation;
  }

  getCanvas(): C {
    return this.canvas;
  }

  /** True while a Worker for the current generation exists and is not being torn down. */
  isRunning(): boolean {
    return this.worker !== null && this.accepting;
  }

  /**
   * Replace any running engine with a fresh Worker + canvas. Concurrent calls serialize; a later call (or
   * `stop()`) supersedes an earlier one that has not created its Worker yet, which then resolves without booting.
   */
  boot(params: CoreBootParams): Promise<void> {
    this.ticket += 1;
    this.accepting = false;
    const ticket = this.ticket;
    return this.enqueue(() => this.runBoot(params, ticket));
  }

  postRemoteInput(slot: number, frame: number, input: N64Input): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'remote-input', generation: this.generation, slot, frame, input });
  }

  postStreamingInput(slot: number, input: N64Input): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'streaming-input', generation: this.generation, slot, input });
  }

  postRemoteAck(slot: number, ackFrame: number): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'remote-ack', generation: this.generation, slot, ackFrame });
  }

  postSealSlot(departedSlot: number, sealFrame: number): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'seal-slot', generation: this.generation, departedSlot, sealFrame });
  }

  postDisconnectedSlots(mask: number): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'set-disconnected-slots', generation: this.generation, mask });
  }

  postGapAsk(fromSlot: number, targetSlot: number, fromFrame: number, toFrame: number): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'gap-ask', generation: this.generation, fromSlot, targetSlot, fromFrame, toFrame });
  }

  postSetNeuralEnabled(enabled: boolean): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'set-neural-enabled', generation: this.generation, enabled });
  }

  postLoadNeuralWeights(modelB64: string): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'load-neural-weights', generation: this.generation, modelB64 });
  }

  queryFrontier(departedSlot: number, timeoutMs = DEFAULT_FRONTIER_QUERY_TIMEOUT_MS): Promise<number | null> {
    return this.runWorkerRpc(
      timeoutMs,
      null,
      (requestId, generation) => ({ kind: 'query-frontier', generation, requestId, departedSlot }),
      (m) => (m.kind === 'frontier' ? m.highestContiguousFrame : null),
    );
  }

  sampleRenderHash(timeoutMs = 250): Promise<number> {
    return this.runWorkerRpc(
      timeoutMs,
      0,
      (requestId, generation) => ({ kind: 'sample-render-hash', generation, requestId }),
      (m) => (m.kind === 'render-hash' ? m.hash : 0),
    );
  }

  readSessionSave(timeoutMs = 1500): Promise<Uint8Array | null> {
    return this.runWorkerRpc(
      timeoutMs,
      null,
      (requestId, generation) => ({ kind: 'read-session-save', generation, requestId }),
      (m) => (m.kind === 'session-save-read' && m.saveBytes?.byteLength ? new Uint8Array(m.saveBytes) : null),
    );
  }

  captureFrame(opts: { maxWidth?: number; maxHeight?: number; quality?: number; timeoutMs?: number } = {}) {
    const maxWidth = Math.max(1, Math.min(640, Math.trunc(opts.maxWidth ?? 640)));
    const maxHeight = Math.max(1, Math.min(480, Math.trunc(opts.maxHeight ?? 480)));
    const quality = Math.max(0.1, Math.min(0.95, opts.quality ?? 0.6));
    return this.runWorkerRpc<{ readonly frame: number; readonly bytes: Uint8Array } | null>(
      opts.timeoutMs ?? 250,
      null,
      (requestId, generation) => ({ kind: 'capture-frame', generation, requestId, maxWidth, maxHeight, quality }),
      (m) =>
        m.kind === 'captured-frame' && m.jpegBytes?.byteLength
          ? { frame: m.frame, bytes: new Uint8Array(m.jpegBytes) }
          : null,
    );
  }

  exportResyncSnapshot(
    targetFrame: number,
    ms = 5000,
  ): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null> {
    return this.runWorkerRpc(
      ms,
      null,
      (requestId, generation) => ({ kind: 'export-resync-snapshot', generation, requestId, targetFrame }),
      (m) =>
        m.kind === 'resync-snapshot-exported' && m.snapshotBytes && m.frame >= 0
          ? { frame: m.frame, bytes: new Uint8Array(m.snapshotBytes) }
          : null,
    );
  }

  installResyncSnapshot(targetFrame: number, bytes: Uint8Array, ms = 5000): Promise<boolean> {
    if (bytes.byteLength === 0) return Promise.resolve(false);
    const snapshotBytes = bytes.slice().buffer;
    return this.runWorkerRpc(
      ms,
      false,
      (requestId, g) => ({ kind: 'install-resync-snapshot', generation: g, requestId, targetFrame, snapshotBytes }),
      (m) => (m.kind === 'resync-snapshot-installed' ? m.ok : false),
    );
  }

  exportCheckpointSnapshot(timeoutMs = 5000): Promise<{ frame: number; snapshotBytes: Uint8Array | null }> {
    const fb = { frame: -1, snapshotBytes: null };
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(fb);
    const requestId = `cp-${this.nextFrontierRequestId++}`;
    return this.runRpc(
      this.pendingCheckpointRpcs,
      requestId,
      timeoutMs,
      fb,
      (generation) => ({ kind: 'export-checkpoint-snapshot', generation, requestId }),
      (m) =>
        m.kind === 'checkpoint-snapshot-exported'
          ? { frame: m.frame, snapshotBytes: m.snapshotBytes ? new Uint8Array(m.snapshotBytes) : null }
          : fb,
    );
  }

  private runWorkerRpc<T>(
    ms: number,
    fb: T,
    build: (id: number, g: number) => WasmWorkerInMessage,
    parse: (m: WasmWorkerOutMessage) => T,
  ): Promise<T> {
    const id = this.nextFrontierRequestId++;
    return this.runRpc(this.pendingRpcs, id, ms, fb, (g) => build(id, g), parse);
  }

  private runRpc<K extends number | string, T>(
    map: Map<K, PendingRpc>,
    requestId: K,
    timeoutMs: number,
    fallback: T,
    build: (generation: number) => WasmWorkerInMessage,
    parse: (msg: WasmWorkerOutMessage) => T,
  ): Promise<T> {
    const worker = this.worker;
    if (!worker || !this.accepting || this.stopping) return Promise.resolve(fallback);
    return new Promise<T>((resolve) => {
      let settled = false;
      const finish = (v: T): void => (!settled ? ((settled = true), map.delete(requestId), resolve(v)) : undefined);
      const wait: FrontierWaitHandle = this.opts.startSealWait
        ? this.opts.startSealWait(() => finish(fallback), timeoutMs)
        : (() => {
            const sig = AbortSignal.timeout(timeoutMs);
            const onAbort = (): void => finish(fallback);
            sig.addEventListener('abort', onAbort, { once: true });
            const off = (): void => sig.removeEventListener('abort', onAbort);
            return { done: off, cancel: off };
          })();
      map.set(requestId, { settle: (msg) => (wait.done(), finish(msg ? parse(msg) : fallback)), wait });
      try {
        const msg = build(this.generation);
        if ('snapshotBytes' in msg) worker.postMessage(msg, [msg.snapshotBytes]);
        else worker.postMessage(msg);
      } catch {
        wait.cancel();
        finish(fallback);
      }
    });
  }

  pause(): void {
    if (this.worker && this.accepting) this.worker.postMessage({ kind: 'pause', generation: this.generation });
  }

  resume(): void {
    if (this.worker && this.accepting) this.worker.postMessage({ kind: 'resume', generation: this.generation });
  }

  /** `stop` -> await `stopped` (or wall-clock timeout) -> `terminate()` -> drop references. */
  stop(): Promise<void> {
    this.ticket += 1;
    this.accepting = false;
    return this.enqueue(() => this.teardown());
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task);
    this.chain = run.catch(() => {
      // A failed boot must not poison later boots/stops; the caller of `run` still sees the rejection.
    });
    return run;
  }

  private async runBoot(params: CoreBootParams, ticket: number): Promise<void> {
    if (ticket !== this.ticket) return;
    // (1) old engine fully gone (stopped, terminated, dereferenced, one macrotask yielded) ...
    await this.teardown();
    if (ticket !== this.ticket) return;
    if (
      (this.opts.createWorker === undefined && typeof Worker !== 'function') ||
      typeof this.canvas.transferControlToOffscreen !== 'function'
    ) {
      throw new Error('This browser does not support OffscreenCanvas WebGL2 Workers.');
    }
    // (2) ... BEFORE the new canvas exists.
    const resSize = canvasSizeForResFactor(clampResFactor(params.resFactor));
    const canvas = this.replaceCanvas(resSize.width, resSize.height);
    this.canvas = canvas;
    this.opts.onCanvasReplaced(canvas);
    // (3) new generation, new Worker, canvas + ROM transferred.
    const offscreen = canvas.transferControlToOffscreen();
    const generation = this.generation + 1;
    const worker = this.createWorker(this.opts.workerUrl);
    worker.onmessage = (ev) => this.handleWorkerMessage(worker, generation, ev.data);
    worker.onerror = (ev) => {
      if (this.worker !== worker) return;
      this.clearBootTimer();
      this.clearPendingFrontiers();
      this.opts.onWorkerError(ev.message ?? 'Core worker failed');
    };
    const bootMsg: WasmWorkerInMessage = { kind: 'boot', generation, canvas: offscreen, ...params };
    try {
      worker.postMessage(bootMsg, [offscreen, params.romBuffer]);
    } catch (err) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
      throw err;
    }
    this.generation = generation;
    this.worker = worker;
    this.accepting = true;
    this.armBootTimer(worker, generation);
  }

  private armBootTimer(worker: CoreWorkerLike, generation: number): void {
    this.clearBootTimer();
    this.bootTimer = globalThis.setTimeout(() => {
      if (this.worker !== worker || this.generation !== generation || this.stopping) return;
      this.bootTimer = null;
      this.opts.onBootTimeout?.(generation);
      this.opts.onWorkerError(`Core boot timed out after ${this.bootReadyTimeoutMs}ms.`);
      void this.stop();
    }, this.bootReadyTimeoutMs);
  }

  private clearBootTimer(): void {
    if (this.bootTimer !== null) void [globalThis.clearTimeout(this.bootTimer), (this.bootTimer = null)];
  }

  private handleWorkerMessage(worker: CoreWorkerLike, generation: number, msg: WasmWorkerOutMessage): void {
    if (this.worker !== worker || msg.generation !== generation) return;
    if (msg.kind === 'stopped') {
      if (this.stopping) this.onStopped?.();
      return;
    }
    if (this.stopping) return;
    if (msg.kind === 'checkpoint-snapshot-exported') {
      return void this.pendingCheckpointRpcs.get(msg.requestId)?.settle(msg);
    }
    if ('requestId' in msg) return void this.pendingRpcs.get(msg.requestId)?.settle(msg);
    if (msg.kind === 'ready' || msg.kind === 'error') this.clearBootTimer();
    this.opts.onMessage(msg);
  }

  private clearPendingFrontiers(): void {
    for (const e of this.pendingRpcs.values()) void [e.wait.cancel(), e.settle(null)];
    this.pendingRpcs.clear();
    for (const e of this.pendingCheckpointRpcs.values()) void [e.wait.cancel(), e.settle(null)];
    this.pendingCheckpointRpcs.clear();
  }

  private async teardown(): Promise<void> {
    this.clearBootTimer();
    this.clearPendingFrontiers();
    const worker = this.worker;
    if (!worker) return;
    this.stopping = true;
    const stopped = new Promise<void>((resolve) => {
      this.onStopped = resolve;
    });
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = globalThis.setTimeout(resolve, this.teardownTimeoutMs);
    });
    try {
      worker.postMessage({ kind: 'stop', generation: this.generation });
    } catch {
      // Worker already dead: nothing will answer, fall through to the timeout/terminate path immediately.
      this.onStopped?.();
    }
    await Promise.race([stopped, timedOut]);
    globalThis.clearTimeout(timer);
    this.onStopped = null;
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    this.worker = null;
    this.stopping = false;
    await yieldMacrotask();
  }

  private replaceCanvas(width = this.canvas.width || 640, height = this.canvas.height || 480): C {
    const { doc, stage } = this.opts;
    const prev = this.canvas;
    const next = doc.createElement('canvas');
    if (prev.id) next.id = prev.id;
    next.className = prev.className;
    next.width = width;
    next.height = height;
    next.tabIndex = prev.tabIndex;
    for (const name of prev.getAttributeNames()) {
      if (!name.startsWith('aria-')) continue;
      const value = prev.getAttribute(name);
      if (value !== null) next.setAttribute(name, value);
    }
    if (stage.contains(prev)) stage.replaceChild(next, prev);
    else stage.appendChild(next);
    return next;
  }
}
