import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { afterEach, before, describe, it } from 'node:test';
import { build, type Plugin } from 'esbuild';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
import { encodeBoundedJpeg, OG_CAPTURE_MAX_BYTES } from '../../web/workers/wasm-core-worker.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

const STUB = `export async function loadCore(){let f=0;return{mod:{HEAP16:new Int16Array(64),_kn_host_audio_get_ptr:()=>0,_kn_host_audio_get_frames:()=>0,_kn_host_audio_clear:()=>{},_kn_host_audio_get_rate:()=>48000},glExt:null,rbInit(){},exportSnapshot:t=>{const b=new Uint8Array(16);new DataView(b.buffer).setInt32(8,t>=0?t:f,true);return b},installResyncSnapshot:()=>true,bridge:{step:()=>(f+=1,globalThis.knCaptureOnStep?.(f),0),feed:()=>0,sealSlot:()=>0,rollbacks:()=>0,sampleConfirmedHash:()=>0},dispose:()=>({contextLost:false})}}`;
type Listener = (ev: { data: WasmWorkerInMessage }) => void;
let onDraw: ((w: number, h: number) => void) | undefined;
let sizeFor: ((w: number, q: number) => number) | undefined;
declare global {
  var knCaptureOnStep: ((frame: number) => void) | undefined;
}
class FakeOC {
  width: number;
  height: number;
  constructor(w: number, h: number) {
    [this.width, this.height] = [w, h];
  }
  getContext = (k: string) => (k === '2d' ? { drawImage: () => onDraw?.(this.width, this.height) } : null);
  async convertToBlob(o?: { type?: string; quality?: number }): Promise<Blob> {
    const n = sizeFor ? sizeFor(this.width, o?.quality ?? 0.6) : Math.round(this.width * 20 * (o?.quality ?? 0.6));
    return new Blob([new Uint8Array(Math.max(0, n))], { type: o?.type ?? 'image/jpeg' });
  }
}
let [bundleUrl, _seq] = ['', 0];
const saved = new Map<string, PropertyDescriptor | undefined>();
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
before(async () => {
  const setup: Plugin['setup'] = (b) => {
    b.onResolve({ filter: /core-bindings\.ts$/ }, () => ({ path: 's', namespace: 's' }));
    b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: STUB, loader: 'js' }));
  };
  const bo = { bundle: true, format: 'esm' as const, platform: 'node' as const, write: false };
  const ep = [resolve('web/workers/wasm-core-worker.ts')];
  const r = await build({ ...bo, logLevel: 'silent', entryPoints: ep, plugins: [{ name: 's', setup }] });
  bundleUrl = `data:text/javascript;base64,${Buffer.from(r.outputFiles![0]!.contents).toString('base64')}`;
});
afterEach(() => {
  onDraw = sizeFor = undefined;
  for (const [k, d] of saved)
    void (d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k));
  saved.clear();
});
async function loadWorker() {
  for (const k of ['addEventListener', 'postMessage', 'OffscreenCanvas', 'knCaptureOnStep'] as const)
    if (!saved.has(k)) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const out: WasmWorkerOutMessage[] = [];
  let listener: Listener | null = null;
  function set<V>(k: string, value: V) {
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  const s1 = set('OffscreenCanvas', FakeOC);
  const s2 = set('addEventListener', (_t: string, l: Listener) => void (listener = l));
  void [s1, s2, set('postMessage', (m: WasmWorkerOutMessage) => void out.push(m))];
  await import(`${bundleUrl}#${(_seq += 1)}`);
  const send = (msg: WasmWorkerInMessage) => listener?.({ data: msg });
  const waitFor = async (p: (m: WasmWorkerOutMessage) => boolean) => {
    for (let i = 0; i < 40 && !out.some(p); i += 1) await wait();
  };
  // SAFETY: FakeOC provides width/height/getContext/convertToBlob exercised by wasm-core-worker.
  const canvas = new FakeOC(640, 480) satisfies object as OffscreenCanvas;
  const sab = { inputSab: createInputSab(), audioSab: createAudioRingSab(4096) };
  const b0 = { kind: 'boot' as const, generation: 1, canvas, ...sab };
  const b1 = { audioSampleRate: 48000, romBuffer: new ArrayBuffer(16), attemptId: 1, localSlot: 0, activeSlotMask: 1 };
  const boot = async () => {
    send({ ...b0, ...b1, delayFrames: 0, mode: 'rollback' });
    await waitFor((m) => m.kind === 'ready');
    assert.ok(out.some((m) => m.kind === 'ready'));
  };
  return { out, send, waitFor, boot, stop: async () => (send({ kind: 'stop', generation: 1 }), await wait(15)) };
}
describe('encodeBoundedJpeg & wasm-core-worker capture-frame RPC', () => {
  it('fits initial quality, steps down quality, downscales <= 320x240, or returns null when oversized', async () => {
    const attempts: string[] = [];
    type Sz = (w: number, q: number) => number;
    const mk = (w: number, h: number, fn: Sz) => {
      const convertToBlob = async (o?: { quality?: number }) => {
        const q = o?.quality ?? 0.6;
        return (attempts.push(`${w}x${h}@${q}`), new Blob([new Uint8Array(fn(w, q))], { type: 'image/jpeg' }));
      };
      return { width: w, height: h, convertToBlob };
    };
    const dsLog = ['640x480@0.6', '640x480@0.45', '640x480@0.3', '320x240@0.55', '320x240@0.4'];
    const c1: [Sz, Sz | undefined, number | null, string[] | null] = [() => 12_000, undefined, 12_000, null];
    const c2: typeof c1 = [(_w, q) => (q > 0.5 ? 70_000 : 40_000), undefined, 40_000, ['640x480@0.6', '640x480@0.45']];
    const c3: typeof c1 = [() => 80_000, (_w, q) => (q > 0.45 ? 60_000 : 32_000), 32_000, dsLog];
    const c4: typeof c1 = [() => 80_000, () => OG_CAPTURE_MAX_BYTES + 1, null, null];
    for (const [fn, dsFn, wantBytes, wantLog] of [c1, c2, c3, c4]) {
      attempts.length = 0;
      const ds = dsFn ? (_c: ReturnType<typeof mk>, w: number, h: number) => mk(w, h, dsFn) : undefined;
      assert.equal((await encodeBoundedJpeg(mk(640, 480, fn), 0.6, ds))?.byteLength ?? null, wantBytes);
      if (wantLog) assert.deepEqual(attempts, wantLog);
    }
  });
  it('draws synchronously in onStepped (<= 50 KiB) and clears pending capture on pause/resync/supersede', async () => {
    const [h, events] = [await loadWorker(), Array.of<string>()];
    globalThis.knCaptureOnStep = (f) => events.push(`step:${f}`);
    onDraw = (w, ht) => events.push(`draw:${w}x${ht}`);
    sizeFor = (w, q) => (w > 320 ? 70_000 : q > 0.45 ? 60_000 : 28_000);
    await h.boot();
    const cap = (id: number) =>
      h.send({ kind: 'capture-frame', generation: 1, requestId: id, maxWidth: 640, maxHeight: 480, quality: 0.6 });
    cap(42);
    await h.waitFor((m) => m.kind === 'captured-frame' && m.requestId === 42);
    const r42 = h.out.find((m) => m.kind === 'captured-frame' && m.requestId === 42);
    assert.ok(r42?.kind === 'captured-frame' && r42.frame >= 1 && r42.jpegBytes?.byteLength === 28_000);
    assert.ok(r42.jpegBytes.byteLength <= OG_CAPTURE_MAX_BYTES);
    assert.ok(events.some((e, i) => e.startsWith('step:') && events[i + 1] === 'draw:640x480'));
    sizeFor = () => 10_000;
    h.send({ kind: 'pause', generation: 1 });
    cap(10);
    const r10 = h.out.find((m) => m.kind === 'captured-frame' && m.requestId === 10);
    assert.ok(r10?.kind === 'captured-frame' && r10.jpegBytes === null && r10.frame >= 0);
    const snap = new ArrayBuffer(16);
    new DataView(snap).setInt32(8, 5, true);
    const res = () => h.send({ kind: 'resume', generation: 1 });
    void [res(), cap(11), cap(12), h.send({ kind: 'pause', generation: 1 })];
    void [res(), cap(13), h.send({ kind: 'export-resync-snapshot', generation: 1, requestId: 101, targetFrame: -1 })];
    const iss = { kind: 'install-resync-snapshot' as const, generation: 1, requestId: 102, targetFrame: 5 };
    void [res(), cap(14), h.send({ ...iss, snapshotBytes: snap })];
    for (const id of [11, 12, 13, 14]) {
      const m = h.out.find((x) => x.kind === 'captured-frame' && x.requestId === id);
      assert.ok(m?.kind === 'captured-frame' && m.frame === -1 && m.jpegBytes === null);
    }
    await h.stop();
  });
});
