import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { build } from 'esbuild';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import * as TR from '../../web/play/transport-runtime.ts';
import * as SS from '../../web/streaming/stream-session.ts';
import * as SV from '../../web/streaming/stream-viewer.ts';
import * as CR from '../../web/transport/cf-realtime-channels.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
const [z, seq, bo] = [() => {}, [0], { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' } as const];
const [dir, ti] = [new URL('../../web', import.meta.url).pathname, { noteInitialIceServers: z }];
const mu = async <T>(t: string, r: string, f: string, p: string): Promise<T> => {
  const [o, u] = [readFileSync(`${dir}/${r}`, 'utf8'), `${t}/${++seq[0]!}.mjs`];
  const s = { contents: o.replace(f, p), resolveDir: `${dir}/${r.split('/')[0]}`, loader: 'ts' as const };
  return (assert.notEqual(s.contents, o, r), await build({ ...bo, stdin: s, outfile: u }), import(u));
};
const tk = (k: string) => ({ kind: k, readyState: 'live', enabled: true, stop: z });
const st0 = { getTracks: () => [tk('v'), tk('a')], getVideoTracks: () => [tk('v')], getAudioTracks: () => [tk('a')] };
const st = { id: PLAY_IDS.stage, hidden: false, parentNode: null, addEventListener: z, removeEventListener: z };
const md = { ...st, id: '', autoplay: false, muted: false, paused: true, srcObject: null };
const [s0, ge] = [[{ slot: 0, pid: 'p', sealedAtFrame: null }], (i: string) => (i === st.id ? st : null)];
const doc = { getElementById: ge, createElement: () => ({ ...md }), addEventListener: z, removeEventListener: z };
const v0 = { mode: 'rollback', state: 'playing', matchHostSlot: 0, attemptId: 1, attemptSlots: [0], seats: s0 };
// SAFETY: minimal RoomView fixture supplying fields read by StreamSession and createRoomSfuConnector.
const v = v0 satisfies object as Parameters<SS.StreamSession['syncRoomView']>[0];
const cr = { provider: 'livekit', roomId: 'R', attemptId: 1, slot: 0, canPublishMedia: true, canSendInputs: true };
const cA = { roomId: 'R', pid: 'p', role: 'player' as const, onConnected: z, onError: z, getReconnectToken: () => 't' };
const o = { viewer: SV.createStreamViewer({ doc }), getLocalSlot: () => null, sendInputPacket: z };
const c1 = (m: typeof SS, s = new m.StreamSession(o), r = s.syncRoomView(v).role) => (s.dispose(), r === 'watcher');
const pc0 = { ontrack: (_e: { track: ReturnType<typeof tk>; receiver: { playoutDelayHint: number } }) => {}, close: z };
const set0: CR.MinimalPeerConnection['ontrack'] = (e) => void (e.receiver && (e.receiver.playoutDelayHint = 0));
const c2a = (x: typeof CR, r = { playoutDelayHint: 0.4 }, e = { track: tk('v'), receiver: r }) =>
  ((w) => ((w.ontrack = set0), pc0.ontrack(e), w.close(), !r.playoutDelayHint))(x.createDefaultPeerConnection());
const c2b = (m: typeof SV, op = false, u = (x: boolean) => void (x && (op = true))) =>
  ((vw) => (vw.attachStream(st0), vw.dispose(), op))(m.createStreamViewer({ doc, stage: st, onUnmuteBannerChange: u }));
test('K4 streaming SFU cooldown mutants fail RED: stream-session, receiver/unmute, and #736 cooldown', async () => {
  const prevRtc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  const t = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-stream-sfu-`);
  try {
    Reflect.set(globalThis, 'RTCPeerConnection', new Proxy(Object, { construct: () => pc0 }));
    const c3 = async (m: typeof TR) => {
      let [now, attempts] = [10_000, 0];
      const p0 = { dispose: z, turnIce: ti, track: (p: Promise<never>) => p, onSfuConnected: z };
      // SAFETY: minimal MountedPlayTransport stub for createRoomSfuConnector cooldown check.
      const pt = Object.assign(Object.create(null), p0) satisfies object as TR.MountedPlayTransport;
      const tp = Object.assign(new DeferredSfuTransport(), { attachAndConnect: async () => false });
      const fi = async () => (++attempts, Response.json({ ...cr, endpointUrl: 'wss://lk.test', token: 't' }));
      const co = { ...cA, sfuProvider: 'livekit' as const, nowMs: () => now, transport: tp, playTransport: pt };
      const run = m.createRoomSfuConnector({ ...co, fetchImpl: fi, createTransport: () => Promise.reject(Error('x')) });
      await (run(v), wait(10));
      return ((now = 11_990), run(v), (now = 12_010), await wait(35), pt.dispose(), tp.close(), attempts >= 2);
    };
    const m1 = await mu<typeof SS>(t, 'streaming/stream-session.ts', "state !== 'playing'", "mode !== 'streaming'");
    const m2 = await mu<typeof CR>(t, 'transport/cf-realtime-channels.ts', ', receiver: ev.receiver', '');
    const m2b = await mu<typeof SV>(t, 'streaming/stream-viewer.ts', 'BannerChange(open)', 'BannerChange(false)');
    const m3 = await mu<typeof TR>(t, 'play/transport-runtime.ts', 'if (!pendingRetry)', 'if (false)');
    assert.ok(c1(SS) && !c1(m1) && c2a(CR) && !c2a(m2) && c2b(SV) && !c2b(m2b) && (await c3(TR)) && !(await c3(m3)));
  } finally {
    if (prevRtc) Object.defineProperty(globalThis, 'RTCPeerConnection', prevRtc);
    else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
    rmSync(t, { recursive: true, force: true });
  }
});
