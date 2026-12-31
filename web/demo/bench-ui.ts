import { extractRomFromZipAsync, isZipArchive } from '../play/rom-zip.ts';
import type { G3G9PhoneReport } from './bench-metrics.ts';
import type { BenchWorkerOutMessage, BenchWorkerRunRequest } from './bench-worker.ts';

const BENCH_WATCHDOG_MS = 180_000;
const BENCH_WORKER_URL = '/workers/v2-demo-bench-worker.js';

export interface BenchWorkerLike {
  onmessage: ((ev: { readonly data: BenchWorkerOutMessage }) => void) | null;
  onerror: ((ev: { readonly message?: string }) => void) | null;
  postMessage(msg: BenchWorkerRunRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface BenchNodeLike {
  textContent: string | null;
  disabled: boolean;
  hidden: boolean;
  width: number;
  height: number;
  readonly files?: ArrayLike<File> | null;
  replaceChildren(...nodes: BenchNodeLike[]): void;
  transferControlToOffscreen(): OffscreenCanvas;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface BenchDocumentLike<N extends BenchNodeLike = BenchNodeLike> {
  querySelector(selector: string): N | null;
  createElement(tag: 'canvas'): N;
}

export interface DemoBenchUiOptions<N extends BenchNodeLike = BenchNodeLike> {
  readonly doc?: BenchDocumentLike<N> | Document | undefined;
  readonly createWorker?: ((url: string) => BenchWorkerLike) | undefined;
  readonly copyText?: ((text: string) => Promise<void>) | undefined;
}

const rawDomElements = new WeakMap<BenchNodeLike, HTMLElement>();

function wrapHtmlNode(el: HTMLElement): BenchNodeLike {
  const node: BenchNodeLike = {
    get textContent() {
      return el.textContent;
    },
    set textContent(v: string | null) {
      el.textContent = v;
    },
    get disabled() {
      if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) return el.disabled;
      return false;
    },
    set disabled(v: boolean) {
      if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) el.disabled = v;
    },
    get hidden() {
      return Boolean(el.hidden);
    },
    set hidden(v: boolean) {
      el.hidden = v;
    },
    get width() {
      return el instanceof HTMLCanvasElement ? el.width : 0;
    },
    set width(v: number) {
      if (el instanceof HTMLCanvasElement) el.width = v;
    },
    get height() {
      return el instanceof HTMLCanvasElement ? el.height : 0;
    },
    set height(v: number) {
      if (el instanceof HTMLCanvasElement) el.height = v;
    },
    get files() {
      return el instanceof HTMLInputElement ? el.files : null;
    },
    replaceChildren(...nodes: BenchNodeLike[]) {
      const domNodes: Node[] = [];
      for (const n of nodes) {
        const raw = rawDomElements.get(n);
        if (raw) domNodes.push(raw);
      }
      el.replaceChildren(...domNodes);
    },
    transferControlToOffscreen() {
      if (!(el instanceof HTMLCanvasElement)) throw new Error('Expected HTMLCanvasElement');
      return el.transferControlToOffscreen();
    },
    addEventListener(type: string, listener: () => void) {
      el.addEventListener(type, listener);
    },
    removeEventListener(type: string, listener: () => void) {
      el.removeEventListener(type, listener);
    },
  };
  rawDomElements.set(node, el);
  return node;
}

function wrapDomDocument(d: Document): BenchDocumentLike {
  return {
    querySelector(selector: string) {
      const el = d.querySelector<HTMLElement>(selector);
      return el ? wrapHtmlNode(el) : null;
    },
    createElement(tag: 'canvas') {
      return wrapHtmlNode(d.createElement(tag));
    },
  };
}

function resolveBenchDoc<N extends BenchNodeLike>(
  docOpt: BenchDocumentLike<N> | Document | undefined,
): BenchDocumentLike | null {
  const candidate = docOpt ?? (typeof document !== 'undefined' ? document : undefined);
  if (!candidate) return null;
  if ('body' in candidate) return wrapDomDocument(candidate);
  return candidate;
}

export interface DemoBenchUiHandle {
  readonly getLatestReport: () => G3G9PhoneReport | null;
  readonly dispose: () => void;
}

function createModuleWorker(url: string): BenchWorkerLike {
  const w = new Worker(url, { type: 'module' });
  const adapter: BenchWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (msg, transfer) => w.postMessage(msg, transfer ?? []),
    terminate: () => w.terminate(),
  };
  w.onmessage = (ev: MessageEvent<BenchWorkerOutMessage>) => adapter.onmessage?.(ev);
  w.onerror = (ev: ErrorEvent) => adapter.onerror?.({ message: ev.message });
  return adapter;
}

function readNavigatorDeviceMemory(): number | null {
  const nav: (Navigator & { readonly deviceMemory?: number }) | undefined = globalThis.navigator;
  if (!nav || !('deviceMemory' in nav)) return null;
  const val = nav.deviceMemory;
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function formatSummaryText(r: G3G9PhoneReport): string {
  const { g3, g9, environment: env } = r;
  const yn = (ok: boolean): string => (ok ? 'PASS' : 'FAIL');
  return [
    `Device: ${env.userAgent}`,
    `COI=${env.crossOriginIsolated} SAB=${env.hasSharedArrayBuffer} Cores=${env.hardwareConcurrency ?? '?'} Mem=${env.deviceMemoryGiB ?? '?'}GiB`,
    `ROM: ${env.romName} (${(env.romBytes / (1024 * 1024)).toFixed(2)} MiB) · Elapsed ${(env.elapsedMs / 1000).toFixed(1)}s`,
    '',
    `G3 Forward (<=12.0ms phone / <=6.0ms desktop): p50=${g3.forward.p50Ms}ms p95=${g3.forward.p95Ms}ms max=${g3.forward.maxMs}ms [${yn(g3.forwardPassesPhone)}]`,
    `G3 7f Single-Tick Rollback (<=16.67ms): p50=${g3.singleTick7f.p50Ms}ms p95=${g3.singleTick7f.p95Ms}ms max=${g3.singleTick7f.maxMs}ms [${yn(g3.singleTickFitsBudget)}]`,
    `G3 Amortized 2f / 3f Tick (<=16.67ms): 2f p95=${g3.amortized2f.p95Ms}ms [${yn(g3.amortized2fFitsBudget)}] | 3f p95=${g3.amortized3f.p95Ms}ms [${yn(g3.amortized3fFitsBudget)}]`,
    `G3 Headless Step: p50=${g3.headlessStep.p50Ms}ms p95=${g3.headlessStep.p95Ms}ms`,
    `-> Recommended chosenReplayModel: "${g3.recommendedReplayModel}" (max ${g3.recommendedMaxReplayPerTick} replay/tick)`,
    '',
    `G9 Hash Cadence (<=1.5ms phone):`,
    `  15f: p95=${g9.cadences[15].p95Ms}ms (${g9.cadences[15].perSecMs}ms/s, spike=${g9.cadences[15].peakSpikeMs}ms) [${yn(g9.cadences[15].passesPhoneThreshold)}]`,
    `  30f: p95=${g9.cadences[30].p95Ms}ms (${g9.cadences[30].perSecMs}ms/s, spike=${g9.cadences[30].peakSpikeMs}ms) [${yn(g9.cadences[30].passesPhoneThreshold)}]`,
    `  60f: p95=${g9.cadences[60].p95Ms}ms (${g9.cadences[60].perSecMs}ms/s, spike=${g9.cadences[60].peakSpikeMs}ms) [${yn(g9.cadences[60].passesPhoneThreshold)}]`,
    `-> Recommended chosenCadenceFrames: ${g9.recommendedCadenceFrames}`,
  ].join('\n');
}

async function decodeRomFile(file: File): Promise<{ readonly name: string; readonly bytes: Uint8Array }> {
  const raw = new Uint8Array(await file.arrayBuffer());
  if (isZipArchive(file.name, raw)) {
    return extractRomFromZipAsync(raw);
  }
  return { name: file.name, bytes: raw };
}

/** Mounts the phone-friendly G3/G9 real-WASM benchmark panel on `/demo.html`. */
export function mountDemoBenchUi<N extends BenchNodeLike = BenchNodeLike>(
  opts: DemoBenchUiOptions<N> = {},
): DemoBenchUiHandle | null {
  const doc = resolveBenchDoc(opts.doc);
  if (!doc) return null;
  const romInput = doc.querySelector('#demo-bench-rom');
  const runBtn = doc.querySelector('#demo-bench-run');
  const copyBtn = doc.querySelector('#demo-bench-copy');
  const statusEl = doc.querySelector('#demo-bench-status');
  const summaryEl = doc.querySelector('#demo-bench-summary');
  const jsonEl = doc.querySelector('#demo-bench-json');
  const stageEl = doc.querySelector('#demo-bench-stage');
  if (!romInput || !runBtn || !copyBtn || !statusEl || !summaryEl || !jsonEl || !stageEl) return null;

  const createWorker = opts.createWorker ?? createModuleWorker;
  let selectedRom: { readonly name: string; readonly bytes: Uint8Array } | null = null;
  let activeWorker: BenchWorkerLike | null = null;
  let watchdog: ReturnType<typeof globalThis.setTimeout> | null = null;
  let latestReport: G3G9PhoneReport | null = null;
  let disposed = false;

  const clearWatchdog = (): void => {
    if (watchdog !== null) {
      globalThis.clearTimeout(watchdog);
      watchdog = null;
    }
  };

  const stopActiveWorker = (): void => {
    clearWatchdog();
    if (activeWorker) {
      activeWorker.onmessage = null;
      activeWorker.onerror = null;
      activeWorker.terminate();
      activeWorker = null;
    }
  };

  const onRomChange = async (): Promise<void> => {
    const file = romInput.files?.[0];
    if (!file) return;
    runBtn.disabled = true;
    statusEl.textContent = `Reading ${file.name}…`;
    try {
      selectedRom = await decodeRomFile(file);
      if (disposed) return;
      runBtn.disabled = false;
      statusEl.textContent = `Ready: ${selectedRom.name} (${(selectedRom.bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB). Tap Run G3/G9 Phone Benchmark.`;
    } catch (err) {
      if (disposed) return;
      selectedRom = null;
      statusEl.textContent = `ROM load error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const onRunClick = (): void => {
    if (disposed || !selectedRom || activeWorker) return;
    if (typeof OffscreenCanvas === 'undefined') {
      statusEl.textContent = 'OffscreenCanvas is unavailable in this browser (need Safari >= 18.4 / Chrome >= 140).';
      return;
    }
    const canvas = doc.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    if (typeof canvas.transferControlToOffscreen !== 'function') {
      statusEl.textContent = 'canvas.transferControlToOffscreen() is unavailable in this browser.';
      return;
    }
    stageEl.replaceChildren(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    const romCopy = selectedRom.bytes.slice().buffer;

    runBtn.disabled = true;
    copyBtn.disabled = true;
    summaryEl.hidden = true;
    jsonEl.hidden = true;
    statusEl.textContent = 'Starting OffscreenCanvas WebGL2 Worker…';

    const worker = createWorker(BENCH_WORKER_URL);
    activeWorker = worker;
    watchdog = globalThis.setTimeout(() => {
      if (activeWorker !== worker || disposed) return;
      stopActiveWorker();
      runBtn.disabled = false;
      statusEl.textContent = 'Benchmark timed out after 180s.';
    }, BENCH_WATCHDOG_MS);

    worker.onmessage = (ev) => {
      if (disposed || activeWorker !== worker) return;
      const msg = ev.data;
      if (msg.kind === 'progress') {
        statusEl.textContent = `[${msg.pct}%] ${msg.phase}`;
        return;
      }
      stopActiveWorker();
      runBtn.disabled = false;
      if (msg.kind === 'error') {
        statusEl.textContent = `Benchmark failed: ${msg.message}`;
        return;
      }
      latestReport = msg.report;
      summaryEl.textContent = formatSummaryText(msg.report);
      summaryEl.hidden = false;
      jsonEl.textContent = JSON.stringify(msg.report, null, 2);
      jsonEl.hidden = false;
      copyBtn.disabled = false;
      statusEl.textContent = `Benchmark complete in ${(msg.report.environment.elapsedMs / 1000).toFixed(1)}s. Use Copy JSON Report below.`;
    };

    worker.onerror = (ev) => {
      if (disposed || activeWorker !== worker) return;
      stopActiveWorker();
      runBtn.disabled = false;
      statusEl.textContent = `Worker error: ${ev.message ?? 'unknown worker failure'}`;
    };

    const req: BenchWorkerRunRequest = {
      kind: 'run-g3-g9',
      canvas: offscreen,
      romBuffer: romCopy,
      romName: selectedRom.name,
      resFactor: 1,
      userAgent: globalThis.navigator?.userAgent ?? 'unknown',
      deviceMemoryGiB: readNavigatorDeviceMemory(),
      hardwareConcurrency:
        typeof globalThis.navigator?.hardwareConcurrency === 'number' ? globalThis.navigator.hardwareConcurrency : null,
      crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
      hasSharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    };
    worker.postMessage(req, [offscreen, romCopy]);
  };

  const onCopyClick = async (): Promise<void> => {
    if (!latestReport) return;
    const text = JSON.stringify(latestReport, null, 2);
    try {
      if (opts.copyText) await opts.copyText(text);
      else await globalThis.navigator.clipboard.writeText(text);
      statusEl.textContent = 'Copied G3/G9 JSON report to clipboard.';
    } catch {
      statusEl.textContent = 'Clipboard write blocked — select and copy directly from the JSON box below.';
    }
  };

  const romListener = (): void => {
    void onRomChange();
  };
  const copyListener = (): void => {
    void onCopyClick();
  };

  romInput.addEventListener('change', romListener);
  runBtn.addEventListener('click', onRunClick);
  copyBtn.addEventListener('click', copyListener);

  return {
    getLatestReport: () => latestReport,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopActiveWorker();
      romInput.removeEventListener('change', romListener);
      runBtn.removeEventListener('click', onRunClick);
      copyBtn.removeEventListener('click', copyListener);
    },
  };
}
