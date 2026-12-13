import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import * as CH from '../../web/play/core-host.ts';
import * as ES from '../../web/play/engine-session.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

// SAFETY: minimal structural stub cast helper for K4 mutant checks.
const u = <T>(x: Partial<T>) => x satisfies Partial<T> as T;
const [z, seq, sab] = [() => {}, [0], new SharedArrayBuffer(16)];
const bo: BuildOptions = { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' };
const mut = async <T>(tmp: string, rel: string, find: string, rep: string): Promise<T> => {
  const abs = new URL(`../../${rel}`, import.meta.url).pathname;
  const [orig, out, dir] = [readFileSync(abs, 'utf8'), `${tmp}/${++seq[0]!}.mjs`, abs.replace(/\/[^/]+$/, '')];
  const contents = orig.replace(find, rep);
  assert.ok(contents !== orig, rel);
  return (await build({ ...bo, stdin: { contents, resolveDir: dir, loader: 'ts' }, outfile: out }), import(out));
};
const checkCp = async (m: typeof CH): Promise<boolean> => {
  type C = CH.CoreCanvas;
  let paused = false;
  const mkC = () => u<C>({ getAttributeNames: () => [], transferControlToOffscreen: () => u<OffscreenCanvas>({}) });
  const s0 = { querySelector: () => null, contains: () => false };
  const stage = u<CH.CoreStage<C>>({ ...s0, appendChild: (c) => c, replaceChild: (c) => c });
  const tx = (data: WasmWorkerOutMessage) => queueMicrotask(() => w.onmessage?.({ data }));
  const postMessage = (msg: WasmWorkerInMessage): void => {
    if (msg.kind === 'stop') tx({ kind: 'stopped', generation: msg.generation, contextLost: false });
    if (msg.kind === 'export-resync-snapshot' || msg.kind === 'pause') paused = true;
    if (msg.kind === 'export-checkpoint-snapshot') {
      const [kind, b] = ['checkpoint-snapshot-exported' as const, new Uint8Array([1, 2])];
      tx({ kind, generation: msg.generation, requestId: msg.requestId, frame: 900, snapshotBytes: b });
    }
  };
  const w: CH.CoreWorkerLike = { onmessage: null, onerror: null, terminate: z, postMessage };
  const opt = { doc: u<CH.CoreDocument<C>>({ createElement: mkC }), stage, workerUrl: '/w.js' };
  const h = new m.CoreHost({ ...opt, onMessage: z, onCanvasReplaced: z, onWorkerError: z, createWorker: () => w });
  const b0 = { inputSab: sab, audioSab: sab, audioSampleRate: 48000, romBuffer: new ArrayBuffer(4), attemptId: 1 };
  await h.boot({ ...b0, localSlot: 0, activeSlotMask: 1, delayFrames: 0, mode: 'rollback' });
  const res = await h.exportCheckpointSnapshot(30);
  return (await h.stop(), res.frame === 900 && res.snapshotBytes !== null && !paused);
};
const checkRes = async (m: typeof ES): Promise<boolean> => {
  let resumed = false;
  const h0 = { boot: async () => {}, stop: async () => {}, postRemoteInput: z, postRemoteAck: z };
  const res = () => void (resumed = true);
  const host: ES.EngineHostPort = { ...h0, installResyncSnapshot: async () => true, resume: res };
  const e0 = { host, inputSab: sab, audioSab: sab, soloRequested: true, getLocalSlot: () => 0 };
  const e1 = { ...e0, ensureAudioStarted: async () => 48000, onSpectating: z, onBootFailed: z, onTornDown: z };
  const es = new m.EngineSession(e1);
  await es.setRom({ sha256: 'a'.repeat(64), name: 'r.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array(4) });
  return (await es.restoreMatchSnapshot(50, new Uint8Array([1, 2])), es.dispose(), resumed);
};
test('K4 match save checkpoint mutants fail RED: non-pausing checkpoint and host.resume()', async () => {
  const tmp = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-match-save-`);
  try {
    const [p1, f1, r1] = [
      'web/play/core-host.ts',
      "kind: 'export-checkpoint-snapshot'",
      "kind: 'export-resync-snapshot'",
    ];
    const [p2, f2, r2] = ['web/play/engine-session.ts', 'if (ok) this.opts.host.resume?.();', 'if (ok) void 0;'];
    const [m1, m2] = [await mut<typeof CH>(tmp, p1, f1, r1), await mut<typeof ES>(tmp, p2, f2, r2)];
    assert.ok((await checkCp(CH)) && !(await checkCp(m1)) && (await checkRes(ES)) && !(await checkRes(m2)));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
