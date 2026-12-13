import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import * as AG from '../../web/play/audio-graph.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as RC from '../../web/play/resync-coordinator.ts';
import * as SB from '../../web/play/shell-binder.ts';
import { initShellState, shellView } from '../../web/play/shell-machine.ts';
const dir = new URL('../../web/play', import.meta.url).pathname;
const [rd, z, pOk, seq] = [(r: string) => readFileSync(`${dir}/${r}`, 'utf8'), () => {}, () => Promise.resolve(), [0]];
const bo = { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' } as const;
const mut = async <T>(tmp: string, rel: string, find: string, rep: string): Promise<T> => {
  const [orig, contents, out] = [rd(rel), rd(rel).replace(find, rep), `${tmp}/${++seq[0]!}.mjs`];
  assert.notEqual(contents, orig, rel);
  return (await build({ ...bo, stdin: { contents, resolveDir: dir, loader: 'ts' }, outfile: out }), import(out));
};
test('K4 audio & desync mutants fail RED: audioControls/mute-flush, keep-alive/hidden, and desync/click', async () => {
  const [tmp, prevAC] = [mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-audio-desync-`), globalThis.AudioContext];
  try {
    const [el, sab, susp] = [{ hidden: true }, new SharedArrayBuffer(16), [0]];
    const ka: AG.KeepAliveAudioLike = { srcObject: null };
    const btn = { a: 0, addEventListener: (t: string) => void (t === 'click' && (btn.a += 1)) };
    const gId = (i: string) => (i === PLAY_IDS.audioControls ? el : i === PLAY_IDS.manualResyncBtn ? btn : null);
    const d0 = { hidden: true, createElement: () => ka, getElementById: gId };
    // SAFETY: minimal Document stub with getElementById, hidden & createElement.
    const doc = Object.assign(Object.create(null), d0) satisfies object as Document;
    const sv = shellView({ ...initShellState(), screen: 'playing' });
    const ck1 = (m: typeof SB) => ((el.hidden = true), m.applyShellView(doc, sv, false), !el.hidden);
    const m1 = await mut<typeof SB>(tmp, 'shell-binder.ts', 'sfuOnlyOption,', 'sfuOnlyOption, PLAY_IDS.audioControls,');
    const fl = rd('index.ts').match(/onAudioMuteChange:[\s\S]*?onAudioFlush:/)?.[0];
    assert.ok(ck1(SB) && !ck1(m1) && fl !== undefined && !fl.includes('audioRing.flush'));
    const m0 = { gain: { value: 1 }, connect: z, disconnect: z, start: z, stop: z };
    const t0 = { ...m0, stream: { getAudioTracks: () => [m0] } };
    const [aw, sp] = [{ addModule: () => Promise.reject(Error('4')) }, () => (++susp[0]!, pOk())];
    const a = { state: 'running', currentTime: 0, resume: pOk, close: pOk, createMediaStreamDestination: () => t0 };
    const b = { audioWorklet: aw, createGain: () => m0, createOscillator: () => m0, suspend: sp };
    Reflect.set(globalThis, 'AudioContext', new Proxy(Object, { construct: () => ({ ...a, ...b }) }));
    const ck2 = async (m: typeof AG, g = m.createAudioGraph(sab, { doc })) => (
      await assert.rejects((([ka.srcObject, susp[0]] = [null, 0]), g.preloadOnGesture(), g.ensureStarted()), /4/),
      ka.srcObject === null && (g.preloadOnGesture(), g.checkHealth(0), g.checkHealth(2000), !susp[0])
    );
    const m2a = await mut<typeof AG>(tmp, 'audio-graph.ts', 'stopKeepAlive();', '');
    const m2b = await mut<typeof AG>(tmp, 'audio-graph.ts', 'opts?.doc && opts.doc.hidden', 'false');
    assert.ok((await ck2(AG)) && !(await ck2(m2a)) && !(await ck2(m2b)));
    const [ex, ins] = [async () => null, async () => true];
    const tp = new LocalFakeNetwork(1, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 }).createPeer(0);
    const core = { pause: z, resume: z, exportResyncSnapshot: ex, installResyncSnapshot: ins };
    const o3 = { doc, transport: tp, core, getView: () => null, getLocalSlot: () => 0, getAttemptId: () => 1 };
    const ck3 = (m: typeof RC) => ((btn.a = 0), m.mountResyncCoordinator(o3).dispose(), btn.a === 0);
    const r3 = `PLAY_IDS.optResync); opts.doc.getElementById(PLAY_IDS.manualResyncBtn)?.addEventListener('click',()=>{});`;
    const m3 = await mut<typeof RC>(tmp, 'resync-coordinator.ts', 'PLAY_IDS.optResync);', r3);
    assert.ok(ck3(RC) && !ck3(m3) && /play-notices[\s\S]*v2-desync-banner/.test(rd('play-v2.html')));
  } finally {
    Object.assign(globalThis, { AudioContext: prevAC });
    rmSync(tmp, { recursive: true, force: true });
  }
});
