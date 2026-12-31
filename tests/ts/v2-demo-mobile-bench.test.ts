import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildG3G9PhoneReport,
  computePercentile,
  summarizeCadence,
  type RawBenchSamples,
} from '../../web/demo/bench-metrics.ts';
import { mountDemoBenchUi, type BenchNodeLike, type BenchWorkerLike } from '../../web/demo/bench-ui.ts';
import { runG3G9BenchOnWasm, type BenchWasmModule, type BenchWorkerRunRequest } from '../../web/demo/bench-worker.ts';

function createMockWasmModule(opts?: { readonly skipReplayDelta?: boolean }): BenchWasmModule {
  const heap = new Uint8Array(4 * 1024 * 1024);
  let frame = 0;
  let rollbacks = 0;
  let replayFrames = 0;
  const fedRemoteFrames = new Set<number>();

  return {
    HEAPU8: heap,
    _malloc: (size) => (size > 0 ? 1024 : 0),
    _free: () => undefined,
    _kn_host_bootstrap_init: () => 0,
    _kn_host_set_res_factor: () => undefined,
    _kn_host_load_rom: (_ptr, size) => (size > 0 ? 0 : -1),
    _kn_host_step_frame: () => 0,
    _kn_host_rb_init: () => 0,
    _kn_host_rb_feed: (slot, f) => {
      if (slot === 1) fedRemoteFrames.add(f);
      return 0;
    },
    _kn_host_rb_step: () => {
      if (!opts?.skipReplayDelta) {
        let missing = 0;
        for (let f = Math.max(0, frame - 7); f < frame; f += 1) {
          if (fedRemoteFrames.has(f)) {
            missing += 1;
            fedRemoteFrames.delete(f);
          }
        }
        if (missing > 0 && frame > 0) {
          rollbacks += 1;
          replayFrames += missing;
        }
      }
      frame += 1;
      return frame;
    },
    _kn_host_rb_get_rollbacks: () => rollbacks,
    _kn_host_rb_get_replay_frames: () => replayFrames,
    _kn_host_rb_sample_confirmed_hash: (f) => (f > 0 ? 0xdead0000 ^ f : 0),
    _kn_host_rb_destroy: () => undefined,
    _kn_host_deinit: () => undefined,
  };
}

test('computePercentile & summarizeCadence compute accurate G3/G9 thresholds and recommendations', () => {
  assert.equal(computePercentile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(computePercentile([], 0.95), 0);

  const c30 = summarizeCadence([0.5, 0.7, 0.9, 1.1], 30, 8.2);
  assert.equal(c30.cadenceFrames, 30);
  assert.equal(c30.passesPhoneThreshold, true);
  assert.equal(c30.fitsFrameBudget, true);

  const slowSample: RawBenchSamples = {
    romName: 'ssb64.z64',
    romBytes: 12 * 1024 * 1024,
    resFactor: 1,
    userAgent: 'TestPhone/1.0',
    deviceMemoryGiB: 4,
    hardwareConcurrency: 6,
    crossOriginIsolated: true,
    hasSharedArrayBuffer: true,
    forwardMs: [6.2, 7.1, 8.0, 9.4],
    headlessStepMs: [3.1, 3.4, 3.8, 4.1],
    singleTick7fMs: [21.0, 24.5, 28.2, 31.4],
    amortized2fMs: [10.4, 11.2, 12.1, 13.0],
    amortized3fMs: [14.1, 15.0, 15.9, 16.2],
    hash15Ms: [0.6, 0.7, 0.8, 0.9],
    hash30Ms: [0.6, 0.7, 0.8, 0.9],
    hash60Ms: [0.6, 0.7, 0.8, 0.9],
    elapsedMs: 1234.5,
  };
  const phoneReport = buildG3G9PhoneReport(slowSample, '2026-12-31T00:00:00.000Z');
  assert.equal(phoneReport.g3.forwardPassesPhone, true);
  assert.equal(phoneReport.g3.forwardPassesDesktop, false);
  assert.equal(phoneReport.g3.singleTickFitsBudget, false);
  assert.equal(phoneReport.g3.amortized2fFitsBudget, true);
  assert.equal(phoneReport.g3.recommendedReplayModel, 'amortized');
  assert.equal(phoneReport.g9.recommendedCadenceFrames, 30);
  assert.equal(phoneReport.gatesJsonSnippet.G3.chosenReplayModel, 'amortized');
  assert.equal(phoneReport.gatesJsonSnippet.G9.chosenCadenceFrames, 30);

  const fastSample: RawBenchSamples = {
    ...slowSample,
    forwardMs: [1.8, 2.1, 2.4, 2.6],
    singleTick7fMs: [11.0, 12.8, 14.1, 15.0],
  };
  const fastReport = buildG3G9PhoneReport(fastSample, '2026-12-31T00:00:00.000Z');
  assert.equal(fastReport.g3.singleTickFitsBudget, true);
  assert.equal(fastReport.g3.recommendedReplayModel, 'single-tick');
  assert.equal(fastReport.g3.recommendedMaxReplayPerTick, 7);
});

test('runG3G9BenchOnWasm exercises warmup, 60 Hz forward, 7f single-tick, 2f/3f amortized, and 15/30/60f hashes', async () => {
  const mod = createMockWasmModule();
  const phases: string[] = [];
  const raw = await runG3G9BenchOnWasm(
    mod,
    new Uint8Array([0x80, 0x37, 0x12, 0x40]),
    {
      romName: 'ssb64.z64',
      userAgent: 'TestPhone',
      deviceMemoryGiB: 4,
      hardwareConcurrency: 6,
      crossOriginIsolated: true,
      hasSharedArrayBuffer: true,
    },
    {
      warmupFrames: 4,
      forwardFrames: 61,
      headlessFrames: 5,
      rollbackBursts: 2,
      amortizedBursts: 2,
      paceMs: 0,
    },
    (phase) => phases.push(phase),
  );
  assert.equal(raw.forwardMs.length, 61);
  assert.equal(raw.headlessStepMs.length, 5);
  assert.equal(raw.singleTick7fMs.length, 2);
  assert.equal(raw.amortized2fMs.length, 2);
  assert.equal(raw.amortized3fMs.length, 2);
  assert.equal(raw.hash15Ms.length, 5);
  assert.equal(raw.hash30Ms.length, 3);
  assert.equal(raw.hash60Ms.length, 2);
  assert.ok(phases.includes('Complete'));
});

test('mountDemoBenchUi binds controls, transfers fresh OffscreenCanvas, renders report, and copies JSON', async () => {
  type Listener = () => void;
  const listeners = new Map<string, Listener[]>();
  const makeNode = (id: string) => {
    const children: BenchNodeLike[] = [];
    const fakeFile: File = new File([new Uint8Array([1, 2, 3, 4])], 'ssb64.z64');
    const fakeCanvas: OffscreenCanvas = new OffscreenCanvasStub();
    const node: BenchNodeLike & { readonly id: string; readonly children: BenchNodeLike[] } = {
      id,
      textContent: '',
      disabled: false,
      hidden: false,
      width: 0,
      height: 0,
      files: [fakeFile],
      children,
      addEventListener(type: string, fn: Listener) {
        listeners.set(`${id}:${type}`, [...(listeners.get(`${id}:${type}`) ?? []), fn]);
      },
      removeEventListener(type: string, fn: Listener) {
        listeners.set(
          `${id}:${type}`,
          (listeners.get(`${id}:${type}`) ?? []).filter((f) => f !== fn),
        );
      },
      replaceChildren(...next: BenchNodeLike[]) {
        children.splice(0, children.length, ...next);
      },
      transferControlToOffscreen() {
        return fakeCanvas;
      },
    };
    return node;
  };

  class OffscreenCanvasStub extends Object {
    width = 640;
    height = 480;
    oncontextlost = null;
    oncontextrestored = null;
    getContext() {
      return null;
    }
    convertToBlob() {
      return Promise.resolve(new Blob());
    }
    transferToImageBitmap(): ImageBitmap {
      throw new Error('not implemented');
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true;
    }
  }

  const nodes = new Map(
    [
      'demo-bench-rom',
      'demo-bench-run',
      'demo-bench-copy',
      'demo-bench-status',
      'demo-bench-summary',
      'demo-bench-json',
      'demo-bench-stage',
    ].map((id) => [id, makeNode(id)]),
  );

  let postedReq: BenchWorkerRunRequest | null = null;
  let fakeWorker: BenchWorkerLike | null = null;
  const copied: string[] = [];

  const hadOffscreen = 'OffscreenCanvas' in globalThis;
  const prevOffscreenDesc = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  Object.defineProperty(globalThis, 'OffscreenCanvas', {
    configurable: true,
    writable: true,
    value: OffscreenCanvasStub,
  });

  try {
    const fakeDoc = {
      querySelector(selector: string) {
        const key = selector.startsWith('#') ? selector.slice(1) : selector;
        return nodes.get(key) ?? null;
      },
      createElement(tag: 'canvas') {
        return makeNode(tag);
      },
    };
    const handle = mountDemoBenchUi({
      doc: fakeDoc,
      createWorker: () => {
        fakeWorker = {
          onmessage: null,
          onerror: null,
          postMessage(msg) {
            postedReq = msg;
          },
          terminate: () => undefined,
        };
        return fakeWorker;
      },
      copyText: async (text) => {
        copied.push(text);
      },
    });
    assert.ok(handle);

    for (const fn of listeners.get('demo-bench-rom:change') ?? []) fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(nodes.get('demo-bench-run')?.disabled, false);

    for (const fn of listeners.get('demo-bench-run:click') ?? []) fn();
    assert.ok(postedReq);
    assert.equal(nodes.get('demo-bench-stage')?.children.length, 1);

    const sampleReport = buildG3G9PhoneReport({
      romName: 'ssb64.z64',
      romBytes: 4,
      resFactor: 1,
      userAgent: 'TestPhone',
      deviceMemoryGiB: 4,
      hardwareConcurrency: 6,
      crossOriginIsolated: true,
      hasSharedArrayBuffer: true,
      forwardMs: [5],
      headlessStepMs: [3],
      singleTick7fMs: [20],
      amortized2fMs: [10],
      amortized3fMs: [14],
      hash15Ms: [0.8],
      hash30Ms: [0.8],
      hash60Ms: [0.8],
      elapsedMs: 100,
    });
    fakeWorker!.onmessage?.({ data: { kind: 'done', report: sampleReport } });
    assert.equal(nodes.get('demo-bench-summary')?.hidden, false);
    assert.equal(nodes.get('demo-bench-copy')?.disabled, false);

    for (const fn of listeners.get('demo-bench-copy:click') ?? []) fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(copied.length, 1);
    assert.ok(copied[0]?.includes('"chosenReplayModel": "amortized"'));
    handle.dispose();
  } finally {
    if (hadOffscreen && prevOffscreenDesc) Object.defineProperty(globalThis, 'OffscreenCanvas', prevOffscreenDesc);
    else Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
  }
});

test('web/demo files satisfy <=500 LOC, strict CSP, zero window.*, and zero explicit any', () => {
  const html = readFileSync(new URL('../../web/demo/lab.html', import.meta.url), 'utf8');
  assert.equal(/\sstyle\s*=/i.test(html), false, 'lab.html must have zero inline style attributes');
  assert.equal(/<style\b/i.test(html), false, 'lab.html must have zero inline <style> tags');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'lab.html must have zero inline on* handlers');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'lab.html must have zero inline <script> tags');

  for (const rel of [
    '../../web/demo/bench-metrics.ts',
    '../../web/demo/bench-worker.ts',
    '../../web/demo/bench-ui.ts',
    '../../web/demo/lab-runtime.ts',
    '../../web/demo/lab.css',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const loc = src.split('\n').length;
    assert.ok(loc <= 500, `${rel} exceeds 500 LOC (${loc})`);
    assert.equal(/\bwindow\.[A-Za-z_$][\w$]*/.test(src), false, `${rel}: forbidden window.`);
    assert.equal(/\binnerHTML\b/.test(src), false, `${rel}: forbidden innerHTML`);
    assert.equal(/\.style\./.test(src), false, `${rel}: forbidden .style.`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false, `${rel}: forbidden explicit any`);
  }
});
