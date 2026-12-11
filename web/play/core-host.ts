import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../workers/worker-protocol.ts';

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
export const DEFAULT_RESYNC_RPC_TIMEOUT_MS = 5000;

function createBrowserWorker(url: string): CoreWorkerLike {
  const real = new Worker(url, { type: 'module' });
  const adapter: CoreWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (msg, transfer) => {
      real.postMessage(msg, transfer ?? []);
    },
    terminate: () => {
      real.terminate();
    },
  };
  real.onmessage = (ev: MessageEvent<WasmWorkerOutMessage>) => {
    adapter.onmessage?.(ev);
  };
  real.onerror = (ev: ErrorEvent) => {
    adapter.onerror?.({ message: ev.message });
  };
  return adapter;
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, 0);
  });
}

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
  private readonly pendingFrontiers = new Map<
    number,
    { readonly resolve: (frame: number | null) => void; readonly wait: FrontierWaitHandle }
  >();
  private readonly pendingExports = new Map<
    number,
    {
      readonly resolve: (res: { readonly frame: number; readonly bytes: Uint8Array } | null) => void;
      readonly wait: FrontierWaitHandle;
    }
  >();
  private readonly pendingInstalls = new Map<
    number,
    { readonly resolve: (ok: boolean) => void; readonly wait: FrontierWaitHandle }
  >();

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
    return this.runWorkerRpc(this.pendingFrontiers, timeoutMs, null, (requestId, generation) => [
      { kind: 'query-frontier', generation, requestId, departedSlot },
    ]);
  }

  exportResyncSnapshot(
    targetFrame: number,
    timeoutMs = DEFAULT_RESYNC_RPC_TIMEOUT_MS,
  ): Promise<{ readonly frame: number; readonly bytes: Uint8Array } | null> {
    return this.runWorkerRpc(this.pendingExports, timeoutMs, null, (requestId, generation) => [
      { kind: 'export-resync-snapshot', generation, requestId, targetFrame },
    ]);
  }

  installResyncSnapshot(
    targetFrame: number,
    bytes: Uint8Array,
    timeoutMs = DEFAULT_RESYNC_RPC_TIMEOUT_MS,
  ): Promise<boolean> {
    if (bytes.byteLength === 0) return Promise.resolve(false);
    return this.runWorkerRpc(this.pendingInstalls, timeoutMs, false, (requestId, generation) => {
      const snapshotBytes = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(snapshotBytes).set(bytes);
      return [{ kind: 'install-resync-snapshot', generation, requestId, targetFrame, snapshotBytes }, [snapshotBytes]];
    });
  }

  private runWorkerRpc<T>(
    pending: Map<number, { readonly resolve: (value: T) => void; readonly wait: FrontierWaitHandle }>,
    timeoutMs: number,
    fallback: T,
    build: (requestId: number, generation: number) => readonly [WasmWorkerInMessage, Transferable[]?],
  ): Promise<T> {
    const worker = this.worker;
    if (!worker || !this.accepting || this.stopping) return Promise.resolve(fallback);
    const requestId = this.nextFrontierRequestId++;
    return new Promise<T>((resolve) => {
      let settled = false;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        pending.delete(requestId);
        resolve(value);
      };
      const wait = this.armBoundedWait(timeoutMs, () => finish(fallback));
      pending.set(requestId, {
        resolve: (value) => {
          wait.done();
          finish(value);
        },
        wait,
      });
      try {
        const [msg, transfer] = build(requestId, this.generation);
        worker.postMessage(msg, transfer);
      } catch {
        wait.cancel();
        finish(fallback);
      }
    });
  }

  pause(): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'pause', generation: this.generation });
  }

  resume(): void {
    const worker = this.worker;
    if (!worker || !this.accepting) return;
    worker.postMessage({ kind: 'resume', generation: this.generation });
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
    const canvas = this.replaceCanvas();
    this.canvas = canvas;
    this.opts.onCanvasReplaced(canvas);
    // (3) new generation, new Worker, canvas + ROM transferred.
    const offscreen = canvas.transferControlToOffscreen();
    const generation = this.generation + 1;
    const worker = this.createWorker(this.opts.workerUrl);
    worker.onmessage = (ev) => {
      this.handleWorkerMessage(worker, generation, ev.data);
    };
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
    if (this.bootTimer !== null) {
      globalThis.clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  private handleWorkerMessage(worker: CoreWorkerLike, generation: number, msg: WasmWorkerOutMessage): void {
    if (this.worker !== worker || msg.generation !== generation) return;
    if (msg.kind === 'stopped') {
      if (this.stopping) this.onStopped?.();
      return;
    }
    if (this.stopping) return;
    if (msg.kind === 'frontier') {
      this.pendingFrontiers.get(msg.requestId)?.resolve(msg.highestContiguousFrame);
      return;
    }
    if (msg.kind === 'resync-snapshot-exported') {
      const bytes = msg.snapshotBytes ? new Uint8Array(msg.snapshotBytes) : null;
      this.pendingExports.get(msg.requestId)?.resolve(bytes && msg.frame >= 0 ? { frame: msg.frame, bytes } : null);
      return;
    }
    if (msg.kind === 'resync-snapshot-installed') {
      this.pendingInstalls.get(msg.requestId)?.resolve(msg.ok);
      return;
    }
    if (msg.kind === 'ready' || msg.kind === 'error') {
      this.clearBootTimer();
    }
    this.opts.onMessage(msg);
  }

  private armBoundedWait(timeoutMs: number, onTimeout: () => void): FrontierWaitHandle {
    if (this.opts.startSealWait) return this.opts.startSealWait(onTimeout, timeoutMs);
    const signal = AbortSignal.timeout(timeoutMs);
    signal.addEventListener('abort', onTimeout, { once: true });
    const cleanup = (): void => signal.removeEventListener('abort', onTimeout);
    return { done: cleanup, cancel: cleanup };
  }

  private clearPendingFrontiers(): void {
    for (const entry of this.pendingFrontiers.values()) {
      entry.wait.cancel();
      entry.resolve(null);
    }
    this.pendingFrontiers.clear();
    for (const entry of this.pendingExports.values()) {
      entry.wait.cancel();
      entry.resolve(null);
    }
    this.pendingExports.clear();
    for (const entry of this.pendingInstalls.values()) {
      entry.wait.cancel();
      entry.resolve(false);
    }
    this.pendingInstalls.clear();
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

  private replaceCanvas(): C {
    const { doc, stage } = this.opts;
    const prev = this.canvas;
    const next = doc.createElement('canvas');
    if (prev.id) next.id = prev.id;
    next.className = prev.className;
    next.width = prev.width;
    next.height = prev.height;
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
