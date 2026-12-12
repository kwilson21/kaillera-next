import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  buildLogDumpText,
  createDiagnosticsMonitor,
  RESET_COMBO_MASK,
  resetComboActive,
  startCapturePolicy,
  uploadOgPreview,
  type CaptureStorageLike,
  type ScreenshotCapture,
} from '../../web/play/diagnostics-v2.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

class FakeElement extends EventTarget {
  hidden = false;
  disabled = false;
  checked = false;
  textContent: string | null = '';
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
}

class FakeWebGL2Context {
  PIXEL_PACK_BUFFER_BINDING = 0x88ed;
  RGBA = 0x1908;
  UNSIGNED_BYTE = 0x1401;
  drawingBufferWidth = 640;
  drawingBufferHeight = 480;
  pboBound: object | null = null;
  contextLost = false;
  isContextLost(): boolean {
    return this.contextLost;
  }
  getParameter(pname: number): object | null {
    return pname === this.PIXEL_PACK_BUFFER_BINDING ? this.pboBound : null;
  }
  readPixels(): void {}
}

class FakeCanvas extends FakeElement {
  width = 640;
  height = 480;
  pixelSeed = 10;
  gl2: FakeWebGL2Context | null = null;
  onEncode?: (() => void) | undefined;
  getContext(kind: string) {
    if (kind === 'webgl2') return this.gl2;
    if (kind === '2d') {
      return {
        drawImage: () => {},
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = this.pixelSeed & 0xff;
            data[i + 1] = (this.pixelSeed * 3) & 0xff;
            data[i + 2] = (this.pixelSeed * 7) & 0xff;
            data[i + 3] = 255;
          }
          return { data };
        },
      };
    }
    return null;
  }
  toDataURL(): string {
    this.onEncode?.();
    return `data:image/jpeg;base64,${Buffer.from('fake-jpeg-bytes').toString('base64')}`;
  }
}

class MemoryStorage implements CaptureStorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

let savedInputDesc: PropertyDescriptor | undefined;
let savedButtonDesc: PropertyDescriptor | undefined;
let savedCanvasDesc: PropertyDescriptor | undefined;
let savedGl2Desc: PropertyDescriptor | undefined;
let patched = false;

function installFakeDom(): void {
  if (patched) return;
  savedInputDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
  savedButtonDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLButtonElement');
  savedCanvasDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLCanvasElement');
  savedGl2Desc = Object.getOwnPropertyDescriptor(globalThis, 'WebGL2RenderingContext');
  Object.defineProperty(globalThis, 'HTMLInputElement', { value: FakeElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLButtonElement', { value: FakeElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'HTMLCanvasElement', { value: FakeCanvas, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'WebGL2RenderingContext', {
    value: FakeWebGL2Context,
    configurable: true,
    writable: true,
  });
  patched = true;
}

afterEach(() => {
  if (!patched) return;
  if (savedInputDesc) Object.defineProperty(globalThis, 'HTMLInputElement', savedInputDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLInputElement');
  if (savedButtonDesc) Object.defineProperty(globalThis, 'HTMLButtonElement', savedButtonDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLButtonElement');
  if (savedCanvasDesc) Object.defineProperty(globalThis, 'HTMLCanvasElement', savedCanvasDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLCanvasElement');
  if (savedGl2Desc) Object.defineProperty(globalThis, 'WebGL2RenderingContext', savedGl2Desc);
  else Reflect.deleteProperty(globalThis, 'WebGL2RenderingContext');
  patched = false;
});

function makeDom(createCanvas?: () => FakeCanvas) {
  installFakeDom();
  const canvas = new FakeCanvas();
  const map = new Map<string, FakeElement>([
    [PLAY_IDS.optDiagnosticImages, new FakeElement()],
    [PLAY_IDS.toolbarDiagnosticImages, new FakeElement()],
    [PLAY_IDS.diagnosticImagesStatus, new FakeElement()],
    [PLAY_IDS.dumpLogsBtn, new FakeElement()],
    [PLAY_IDS.toolbarLogs, new FakeElement()],
    [PLAY_IDS.toolbarResetCombo, new FakeElement()],
    [PLAY_IDS.playCanvas, canvas],
  ]);
  let canvasFactory = createCanvas ?? (() => new FakeCanvas());
  // SAFETY: test double Document supplies getElementById, createElement, addEventListener, and removeEventListener.
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    getElementById: (id: string) => map.get(id) ?? null,
    createElement: (tag: string) => (tag === 'canvas' ? canvasFactory() : new FakeElement()),
  }) satisfies object as Document;
  return {
    doc,
    map,
    canvas,
    setCanvasFactory: (fn: () => FakeCanvas): void => {
      canvasFactory = fn;
    },
  };
}

describe('Stage 7 diagnostics-v2 monitor, WebGL2 safety & controls', () => {
  it('detects INPUT-DEAD, RENDER-STALL, AUDIO-STALL, dumps logs on local only, and triggers reset combo', () => {
    const { doc, map, canvas } = makeDom();
    const policy = startCapturePolicy({
      doc,
      search: '',
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
      storageEventTarget: null,
    });

    let frame = 0;
    let audioState = 'running';
    let playing = true;
    const logs: string[] = [];
    const shots: ScreenshotCapture[] = [];
    const dumps: string[] = [];
    const resets: number[] = [];

    const mon = createDiagnosticsMonitor({
      doc,
      policy,
      location: { hostname: 'localhost', search: '' },
      getFrame: () => frame,
      getSlot: () => 0,
      getRoomId: () => 'RM07',
      getMatchId: () => 'RM07-1',
      getAudioState: () => audioState,
      isPlaying: () => playing,
      onLog: (l) => logs.push(l),
      onScreenshot: (s) => shots.push(s),
      onDumpLogs: (d) => dumps.push(d),
      onResetCombo: (m) => resets.push(m),
    });

    assert.equal(map.get(PLAY_IDS.dumpLogsBtn)?.hidden, false);
    assert.equal(map.get(PLAY_IDS.toolbarLogs)?.hidden, false);

    frame = 1;
    mon.checkFreeze({ buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 });
    frame = 300;
    mon.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(
      shots.some((s) => s.reason === 'periodic' && s.frame === 300),
      true,
    );

    frame = 360;
    mon.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    audioState = 'suspended';
    canvas.pixelSeed = 10;
    frame = 540;
    mon.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(
      logs.some((l) => l.startsWith('INPUT-DEAD')),
      true,
    );
    assert.equal(
      logs.some((l) => l.startsWith('RENDER-STALL')),
      true,
    );
    assert.equal(
      logs.some((l) => l.startsWith('AUDIO-STALL')),
      true,
    );
    assert.equal(
      shots.some((s) => s.reason === 'freeze'),
      true,
    );

    assert.equal(mon.captureDesyncScreenshot(600)?.reason, 'desync');

    map.get(PLAY_IDS.dumpLogsBtn)?.dispatchEvent(new Event('click'));
    map.get(PLAY_IDS.toolbarResetCombo)?.dispatchEvent(new Event('click'));
    playing = false;
    map.get(PLAY_IDS.toolbarResetCombo)?.dispatchEvent(new Event('click'));
    assert.equal(dumps.length, 1);
    assert.match(dumps[0] ?? '', /room=RM07 match=RM07-1/);
    assert.deepEqual(resets, [RESET_COMBO_MASK]);
    assert.equal(resetComboActive(true, true, false), false);
    assert.match(buildLogDumpText({ roomId: 'RM07' }, ['line1'], []), /line1/);

    mon.dispose();
    // Disposed handle ignores subsequent capture/dump/click events
    map.get(PLAY_IDS.dumpLogsBtn)?.dispatchEvent(new Event('click'));
    assert.equal(dumps.length, 1);
    assert.equal(mon.captureScreenshot('desync', 700), null);
    assert.equal(mon.captureCanvasHash(), 0);
    policy.dispose();
  });

  it('guards WebGL2 PBO/lost-context/0x0, suppresses paused captures, cancels mid-encode opt-out, and hides logs on prod', () => {
    const { doc, map, canvas, setCanvasFactory } = makeDom();
    const policy = startCapturePolicy({
      doc,
      search: '',
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
      storageEventTarget: null,
    });

    let frame = 300;
    let paused = true;
    const shots: ScreenshotCapture[] = [];
    const gl2 = new FakeWebGL2Context();
    canvas.gl2 = gl2;

    const mon = createDiagnosticsMonitor({
      doc,
      policy,
      location: { hostname: 'kaillera-next.thesuperhuman.us', search: '' },
      getFrame: () => frame,
      isNativePaused: () => paused,
      onScreenshot: (s) => shots.push(s),
    });

    // Non-local hides dump-logs controls
    assert.equal(map.get(PLAY_IDS.dumpLogsBtn)?.hidden, true);
    assert.equal(map.get(PLAY_IDS.toolbarLogs)?.hidden, true);

    // PBO bound -> returns 0 without readPixels
    gl2.pboBound = {};
    assert.equal(mon.captureCanvasHash(), 0);
    gl2.pboBound = null;

    // Context lost -> returns 0 (never 2166136261)
    gl2.contextLost = true;
    assert.equal(mon.captureCanvasHash(), 0);
    gl2.contextLost = false;

    // 0x0 drawingBuffer -> returns 0 (never 2166136261)
    gl2.drawingBufferWidth = 0;
    assert.equal(mon.captureCanvasHash(), 0);
    gl2.drawingBufferWidth = 640;

    // isNativePaused suppresses periodic screenshots
    mon.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(shots.length, 0);
    paused = false;

    // Mid-encode opt-out discards screenshot
    const tempCanvas = new FakeCanvas();
    tempCanvas.onEncode = () => policy.setEnabled(false);
    setCanvasFactory(() => tempCanvas);
    assert.equal(mon.captureScreenshot('desync', 301), null);
    assert.equal(shots.length, 0);

    mon.dispose();
    policy.dispose();
  });

  it('handles transferred OffscreenCanvas InvalidStateError via 2D fallback and sync/async sampleRenderHash', async () => {
    const { doc, canvas } = makeDom();
    canvas.getContext = () => {
      throw new DOMException('Cannot get context from a transferred canvas', 'InvalidStateError');
    };
    const policy = startCapturePolicy({
      doc,
      search: '',
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
      storageEventTarget: null,
    });

    // 1) Isolated webgl2 try/catch still falls back to healthCtx.drawImage without throwing
    const monDrawFallback = createDiagnosticsMonitor({ doc, policy });
    assert.notEqual(monDrawFallback.captureCanvasHash(), 0);
    monDrawFallback.dispose();

    // 2) Async worker sampleRenderHash detects RENDER-STALL on transferred OffscreenCanvas without overlapping calls
    let frame = 360;
    let workerCalls = 0;
    const logs: string[] = [];
    const shots: ScreenshotCapture[] = [];
    const monWorker = createDiagnosticsMonitor({
      doc,
      policy,
      getFrame: () => frame,
      sampleRenderHash: async () => {
        workerCalls += 1;
        return 0x12345678;
      },
      onLog: (l) => logs.push(l),
      onScreenshot: (s) => shots.push(s),
    });

    assert.equal(monWorker.captureCanvasHash(), 0);
    monWorker.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    await new Promise((r) => setTimeout(r, 10));
    frame = 540;
    monWorker.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      logs.some((l) => l.startsWith('RENDER-STALL') && l.includes('0x12345678')),
      true,
    );
    assert.equal(
      shots.some((s) => s.reason === 'freeze' && s.frame === 540),
      true,
    );
    assert.equal(workerCalls, 3);
    monWorker.dispose();

    // 3) Sync worker sampleRenderHash returns hash synchronously via captureCanvasHash
    const monSync = createDiagnosticsMonitor({
      doc,
      policy,
      sampleRenderHash: () => 0xabcdef01,
    });
    assert.equal(monSync.captureCanvasHash(), 0xabcdef01);
    monSync.dispose();
    policy.dispose();
  });

  it('routes captureScreenshotAsync and non-og triggers through captureWorkerFrame with bounded concurrency and roomCaptureAllowed gate', async () => {
    const { doc, canvas } = makeDom();
    canvas.getContext = () => {
      throw new DOMException('transferred', 'InvalidStateError');
    };
    const sto = { localStorage: new MemoryStorage(), sessionStorage: new MemoryStorage(), storageEventTarget: null };
    const policy = startCapturePolicy({ doc, search: '', ...sto });
    let [frame, captureCalls, fetched] = [300, 0, 0];
    const q: Array<(v: { frame: number; bytes: Uint8Array } | null) => void> = [];
    const shots: ScreenshotCapture[] = [];
    const rel = (f: number, b: number[]) => q.shift()?.({ frame: f, bytes: new Uint8Array(b) });
    const wait = () => new Promise((r) => setTimeout(r, 10));
    const cb = { getFrame: () => frame, getSlot: () => 0, sampleRenderHash: () => 0x22222222 };
    const cwf = () => (++captureCalls, new Promise<{ frame: number; bytes: Uint8Array } | null>((r) => q.push(r)));
    const mon = createDiagnosticsMonitor({
      doc,
      policy,
      ...cb,
      captureWorkerFrame: cwf,
      onScreenshot: (s) => shots.push(s),
    });
    const pOg = mon.captureScreenshotAsync('og');
    assert.equal(await mon.captureScreenshotAsync('og'), null);
    rel(300, [1, 2, 3]);
    const og = await pOg;
    assert.ok(captureCalls === 1 && og?.reason === 'og' && og.jpegBytes.join() === '1,2,3' && shots.length === 0);
    const pPer = mon.captureScreenshotAsync('periodic', 300);
    rel(300, [4, 5]);
    await pPer;
    assert.deepEqual([shots.length, shots[0]?.reason], [1, 'periodic']);
    assert.equal(await mon.captureScreenshotAsync('periodic', 300), null);
    frame = 600;
    mon.checkFreeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    await Promise.resolve();
    rel(600, [6, 7]);
    await wait();
    assert.ok(shots.some((s) => s.reason === 'periodic' && s.frame === 600));
    assert.equal(mon.captureDesyncScreenshot(601), null);
    rel(601, [8, 9]);
    await wait();
    assert.ok(shots.some((s) => s.reason === 'desync' && s.frame === 601));
    const pOpt = mon.captureScreenshotAsync('desync', 602);
    policy.setEnabled(false);
    rel(602, [10]);
    assert.equal(await pOpt, null);
    const ogB = { roomId: 'RM01', reconnectToken: 'tok', bytes: new Uint8Array([1, 2, 3]), isHost: true, listed: true };
    const fetchImpl = async () => (++fetched, new Response(null, { status: 204 }));
    const denied = await uploadOgPreview({ fetchImpl, ...ogB, hasPassword: false, roomCaptureAllowed: false });
    assert.ok(!denied.uploaded && denied.reason === 'og-gate-rejected' && fetched === 0);
    void [mon.dispose(), policy.dispose()];
  });
});
