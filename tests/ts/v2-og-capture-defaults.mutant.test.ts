import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { build, type Plugin } from 'esbuild';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab } from '../../web/input/input-sab.ts';
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const STUB = `export async function loadCore(){let f=0;return{mod:{HEAP16:new Int16Array(64),_kn_host_audio_get_ptr:()=>0,_kn_host_audio_get_frames:()=>0,_kn_host_audio_clear:()=>{},_kn_host_audio_get_rate:()=>48000},glExt:null,rbInit(){},exportSnapshot:()=>new Uint8Array(16),installResyncSnapshot:()=>true,bridge:{step:()=>(++f,0),feed:()=>0,sealSlot:()=>0,rollbacks:()=>0,sampleConfirmedHash:()=>0},dispose:()=>({contextLost:false})}}`;
const bo = { bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' } as const;
const p = `data:text/javascript,${encodeURIComponent(STUB)}`;
const setup: Plugin['setup'] = (b) => b.onResolve({ filter: /core-bindings/ }, () => ({ path: p, external: true }));
async function mut<T>(rel: string, find: RegExp | null, rep: string): Promise<T> {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const orig = readFileSync(abs, 'utf8');
  const contents = find ? orig.replace(find, rep) : orig;
  if (find) assert.notEqual(contents, orig, rel);
  const stdin = { contents, resolveDir: abs.replace(/\/[^/]+$/, ''), loader: 'ts' as const };
  const { outputFiles } = await build({ ...bo, external: ['livekit-client'], stdin, plugins: [{ name: 's', setup }] });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles![0]!.contents).toString('base64')}`);
}
const ctb = async () => new Blob([new Uint8Array(4096)]);
const oc = { width: 640, height: 480, getContext: () => ({ drawImage: () => {} }), convertToBlob: ctb };
const FakeOC = new Proxy(Object, { construct: () => oc });
const cf = { kind: 'capture-frame', generation: 1, requestId: 1, maxWidth: 640, maxHeight: 480, quality: 0.6 };
const out: Array<{ kind: string; jpegBytes?: ArrayBuffer | null }> = [];
const q: Array<(ev: { data: object }) => void> = [];
// SAFETY: Object.create(oc) delegates width/height/getContext/convertToBlob to oc.
const canvas = Object.create(oc) satisfies object as OffscreenCanvas;
const b0 = { kind: 'boot', generation: 1, canvas, audioSampleRate: 48000, attemptId: 1, localSlot: 0 };
const [ae, pm] = [(_t: string, l: (ev: { data: object }) => void) => q.push(l), (m: { kind: string }) => out.push(m)];
const { OffscreenCanvas: oc0, addEventListener: ae0, postMessage: pm0 } = globalThis;
test.after(() => Object.assign(globalThis, { OffscreenCanvas: oc0, addEventListener: ae0, postMessage: pm0 }));
async function capOk(find: RegExp | null, rep: string) {
  out.length = 0;
  await mut('web/workers/wasm-core-worker.ts', find, rep);
  const sab = { inputSab: createInputSab(), audioSab: createAudioRingSab(4096), romBuffer: new ArrayBuffer(16) };
  q.at(-1)?.({ data: { ...b0, ...sab, activeSlotMask: 1, delayFrames: 0, mode: 'rollback' } });
  for (let i = 0; i < 30 && !out.some((m) => m.kind === 'ready'); i += 1) await wait();
  q.at(-1)?.({ data: cf });
  for (let i = 0; i < 15 && !out.some((m) => m.jpegBytes); i += 1) await wait();
  return (q.at(-1)?.({ data: { kind: 'stop', generation: 1 } }), await wait(15), Boolean(out.find((m) => m.jpegBytes)));
}
test('K4 OG capture & defaults mutants fail RED: worker capture, #737 OG gate, and public room defaults', async () => {
  const [cs7, cio] = [
    await import('../../web/play/controls-diagnostics-binders.ts'),
    await import('../../web/landing/landing-io.ts'),
  ];
  const ms7 = await mut<typeof cs7>('web/play/controls-diagnostics-binders.ts', /\|\|\s*!v\.captureAllowed/, '');
  const mio = await mut<typeof cio>('web/landing/landing-io.ts', /listed: true/g, 'listed: false');
  const raw = `{"roomId":"RM7","roomVersion":1,"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p0","matchHostSlot":0,"attemptId":1,"delay":2,"gameId":null,"romSha256":"${'a'.repeat(64)}","sessionSaveHash":null,"spectatorCount":0,"state":"playing","seats":[${[0, 1, 2, 3].map((i) => `{"slot":${i},"pid":${i ? 'null' : '"p0"'},"name":null,"seatGeneration":1,"connected":${i === 0},"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":true,"sealedAtFrame":null}`).join(',')}]}`;
  const v = RoomViewSchema.parse(JSON.parse(raw));
  // SAFETY: minimal Document double with getElementById for controls-diagnostics-binders mutant check.
  const doc = Object.assign(Object.create(null) satisfies object as Document, { getElementById: () => null });
  let [c, b] = [0, ''];
  const cwf = () => (++c, Promise.resolve(null));
  const o1 = { doc, getSlot: () => 0, isPlaying: () => true, getReconnectToken: () => 't', captureWorkerFrame: cwf };
  const [fi, r0] = [async () => new Response(null), { ok: true, status: 201, json: async () => ({ roomId: 'R1' }) }];
  const h0 = (m: typeof cs7) => ((c = 0), m.mountSlice7Binders({ ...o1, fetchImpl: fi }));
  const rG = async (h: ReturnType<typeof h0>) => (h.syncRoomView(v), await h.uploadOgPreviewFrame(), h.dispose(), !c);
  const f: Parameters<typeof cio.createRoom>[0] = async (_u, i) => ((b = i.body ?? ''), r0);
  const cr = (x: typeof cio) => x.createRoom(f, '', null, 9, AbortSignal.timeout(99));
  const land = async (x: typeof cio) => (await cr(x), JSON.parse(b).listed === true);
  assert.ok((await rG(h0(cs7))) && !(await rG(h0(ms7))) && (await land(cio)) && !(await land(mio)));
  Object.assign(globalThis, { OffscreenCanvas: FakeOC, addEventListener: ae, postMessage: pm });
  assert.ok((await capOk(null, '')) && !(await capOk(/capturePostStepFrame\([^)]*\);/, '')));
});
