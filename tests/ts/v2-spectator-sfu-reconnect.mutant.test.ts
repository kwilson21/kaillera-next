import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import * as IS from '../../web/input/input-sab.ts';
import * as TR from '../../web/play/transport-runtime.ts';
import { DeferredSfuTransport } from '../../web/transport/deferred-sfu-transport.ts';
import * as RW from '../../web/transport/room-ws-client.ts';
const [z, seq, dir] = [() => {}, [0], new URL('../../web', import.meta.url).pathname];
const bo = { bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' } as const;
const mu = async <T>(t: string, r: string, f: string, p: string): Promise<T> => {
  const [o, u] = [readFileSync(`${dir}/${r}`, 'utf8'), `${t}/${++seq[0]!}.mjs`];
  const s = { contents: o.replaceAll(f, p), resolveDir: `${dir}/${r.split('/')[0]}`, loader: 'ts' as const };
  return (assert.notEqual(s.contents, o, r), await build({ ...bo, stdin: s, outfile: u }), import(u));
};
const js = (v: number, p: number | null) =>
  `{"roomId":"R01","roomVersion":${v},"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p","matchHostSlot":null,"attemptId":0,"delay":2,"gameId":"g","romSha256":null,"sessionSaveHash":null,"spectatorCount":0,"state":"lobby","seats":[${[0, 1, 2, 3].map((i) => `{"slot":${i},"pid":${i === p ? '"p"' : 'null'},"name":null,"seatGeneration":0,"connected":false,"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":false,"sealedAtFrame":null}`).join(',')}]}`;
const vw = (v: number, p: number | null) => RoomViewSchema.parse(JSON.parse(js(v, p)));
const c1 = (m: typeof RW, w: RW.MinimalWebSocket | null = null) => {
  const w0 = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, close: z, send: z };
  const o0 = { url: 'wss://x', pid: 'p', name: 'A', role: 'player' as const, sfuOnlyPreferred: false };
  const cb = { createWebSocket: () => (w = { ...w0 }), scheduleReconnect: z, onRoomView: z, scheduleTimeout: () => z };
  const c = new m.RoomWsClient({ ...o0, ...cb, capabilities: [] });
  const jn = { type: 'joined', role: 'player', slot: 0, seatGeneration: 1, reconnectToken: 'tok', view: vw(1, 0) };
  const ok = (c.connect(), w!.onopen?.(), w!.onmessage?.({ data: JSON.stringify(jn) }), c.sendReleaseSlot());
  return (c.close(), ok && c.getReconnectToken() === 'tok');
};
const c2 = async (m: typeof TR, cl = 0, slots: number[] = []) => {
  const p0 = { dispose: z, turnIce: { noteInitialIceServers: z }, track: (p: Promise<never>) => p, onSfuConnected: z };
  // SAFETY: minimal MountedPlayTransport stub for createRoomSfuConnector role-transition check.
  const pt = Object.assign(Object.create(null), p0) satisfies object as TR.MountedPlayTransport;
  const ac: DeferredSfuTransport['attachAndConnect'] = async (s, _c, f) => (await f('livekit', s), true);
  const tp = Object.assign(new DeferredSfuTransport(), { attachAndConnect: ac });
  const cA = { provider: 'livekit', roomId: 'R01', attemptId: 1, slot: 0, canPublishMedia: true, canSendInputs: true };
  type Ad = Awaited<ReturnType<TR.RoomSfuConnectorOptions['createTransport']>>;
  // SAFETY: minimal SfuTransportAdapter stub counting close() calls on role switch.
  const ct = async () => ({ close: () => void (cl += 1) }) satisfies object as Ad;
  const oA = { roomId: 'R01', pid: 'p', role: 'player' as const, sfuProvider: 'livekit' as const, transport: tp };
  const fi = async () => Response.json({ ...cA, endpointUrl: 'wss://x', token: 't' });
  const oB = { ...oA, fetchImpl: fi, playTransport: pt, getReconnectToken: () => 'tok', createTransport: ct };
  const run = m.createRoomSfuConnector({ ...oB, onConnected: (s) => void slots.push(s), onError: z });
  for (let i = (run(vw(1, 1)), 0); i < 40 && slots.length < 1; i += 1) await new Promise((r) => setTimeout(r, 2));
  for (let i = (run(vw(2, null)), 0); i < 40 && slots.length < 2; i += 1) await new Promise((r) => setTimeout(r, 2));
  return (pt.dispose(), tp.close(), slots.join() === '1,0' && cl === 2);
};
const c3 = (m: typeof IS) => new Promise((r) => r(!new m.InputSabReader(null).consumeForward().buttons)).catch(() => 0);
test('K4 spectator SFU reconnect mutants fail RED: release-slot, SFU role-reconnect, and null-SAB watch mode', async () => {
  const t = mkdtempSync(`${process.env.TMPDIR || '/tmp'}/kn-spec-sfu-`);
  try {
    const r1 = "(([this.currentRole, this.reconnectToken] = ['spectator', null]), this.send({ type: 'release-slot' }))";
    const m1 = await mu<typeof RW>(t, 'transport/room-ws-client.ts', "this.send({ type: 'release-slot' })", r1);
    const m2 = await mu<typeof TR>(t, 'play/transport-runtime.ts', 'wasPlayer || ', '');
    const m3 = await mu<typeof IS>(t, 'input/input-sab.ts', 'this.view = null;\n      return;', "throw Error('null');");
    const ok = c1(RW) && !c1(m1) && (await c2(TR)) && !(await c2(m2)) && (await c3(IS)) && !(await c3(m3));
    assert.ok(ok && /onWatchInstead[\s\S]*watchOnly/.test(readFileSync(`${dir}/play/index.ts`, 'utf8')));
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});
