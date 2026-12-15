import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ClientWsMessage } from '../../shared/protocol/room-schemas.ts';
import { KNOWN_ROMS, VANILLA_SSB64_SHA256 as SSB } from '../../shared/roms/known-roms.ts';
import { parseServerWsMessage, type ServerWsMessage } from '../../web/transport/room-ws-client.ts';
import * as Do from '../../worker/src/do/room-do.ts';
import { MAX_SPECTATORS, RoomDomain } from '../../worker/src/domain/room-state.ts';
const BASE = { mode: 'rollback' as const, listed: true, hasPassword: false, captureAllowed: false };
const UP = { listed: true, captureAllowed: true, romSharing: true };
const eq: typeof assert.deepEqual = assert.deepEqual;
const jB = { type: 'join', wireVersion: WIRE_VERSION, sfuOnlyPreferred: false } as const;
const j = (p: string, n: string) => ({ ...jB, pid: p, name: n, role: 'player' as const, capabilities: [] });
const vw = (m: ServerWsMessage) => (assert.ok(m.type === 'room-view' || m.type === 'joined'), m.view);
const ec = (m: ServerWsMessage) => (m.type === 'error' ? m.code : m.type);
class Sock implements Do.WorkerWebSocketLike {
  readonly sent: string[] = [];
  att: Do.RoomSocketAttachment | null = null;
  send = (d: string) => void this.sent.push(d);
  close = () => {};
  serializeAttachment = (a: Do.RoomSocketAttachment) => void (this.att = a);
  deserializeAttachment = () => this.att;
}
type V = string | number | null | Uint8Array;
const toE = ([k, v]: [string, V | bigint]): [string, V][] => (typeof v === 'bigint' ? [] : [[k, v]]);
const q = (db = new DatabaseSync(':memory:')) => ({
  exec(s: string, ...b: V[]) {
    const p = db.prepare(s);
    if (!/^\s*(SELECT|PRAGMA)/i.test(s)) return (p.run(...b), { toArray: () => [] });
    return { toArray: () => p.all(...b).map((r) => Object.fromEntries<V>(Object.entries(r).flatMap(toE))) };
  },
});
test('Room lobby ops: #734 owner restore, password clamp, PID collisions, RoomDO & hibernation', async () => {
  const d = new RoomDomain({ ...BASE, roomId: 'R1', nowMs: 1000 });
  for (const p of ['p1', 'p2']) d.joinPlayer(p, p, p, false, 1000);
  eq([d.joinSpectator('p2', 'x', 1050).code, d.releaseSlot('p2', 'x', 1050).code], ['JOIN_REJECTED', 'UNAUTHORIZED']);
  eq([d.claimSlot('p2', 'X', 3, 'x', false, 1050).code, d.seats[1]?.pid], ['UNAUTHORIZED', 'p2']);
  for (const sl of [1, 0]) d.handleSocketClose(sl, 1, sl ? 'p2' : 'p1', 1200 - sl * 100, sl === 0);
  eq([d.roomOwnerId, d.matchHostSlot, (d.ownerDisconnectedAtMs = 1250)], [null, null, 1250]);
  const r = d.joinPlayer('p2', 'Guest', 'c2b', false, 1300);
  eq([r.ok, d.roomOwnerId, d.matchHostSlot, d.ownerDisconnectedAtMs], [true, 'p2', 1, null]);
  const w = new RoomDomain({ ...BASE, roomId: 'PW', listed: false, hasPassword: true, nowMs: 1000 });
  w.joinPlayer('p1', 'O', 'c1', false, 1000);
  eq([w.updateRoomSettings('p1', UP, 1100).ok, w.listed, w.captureAllowed, w.romSharing], [true, false, false, true]);
  const z: Sock[] = [];
  const t: string[] = [];
  const gt = async (rq: Request) => t.push((/"gameTitle":"([^"]*)"/.exec(await rq.text()) ?? [])[1] ?? '');
  const fetch = async (rq: Request) => (await gt(rq), Response.json({ accepted: true, reason: 'accepted' }));
  const env = {
    TOKEN_SIGNING_SECRET: '0'.repeat(32),
    ENVIRONMENT: 'test',
    LOBBY_DO: { idFromName: () => 'l', get: () => ({ fetch }) },
  };
  const st = { storage: { sql: q() }, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), getWebSockets: () => z };
  const room = new Do.RoomDO(st, env);
  const mk = () => (z.push(new Sock()), z.at(-1)!);
  const body = JSON.stringify({ ...BASE, roomId: 'SLOT1', roomName: 'Ops' });
  assert.equal((await room.fetch(new Request('https://r.internal/allocate', { method: 'POST', body }))).status, 201);
  const send = async (s: Sock, m: ClientWsMessage, d = room) => (
    await ((s.sent.length = 0), d.webSocketMessage(s, JSON.stringify(m))),
    parseServerWsMessage(s.sent[0]!)!
  );
  const [s1, s2, sSpec] = [mk(), mk(), mk()];
  await send(s1, j('p1', 'O'));
  await send(s2, { ...j('p2', 'G'), sfuOnlyPreferred: true });
  await send(sSpec, { ...j('sp0', 'W'), role: 'spectator' });
  await send(s1, { type: 'rom-ready', ready: true, sha256: SSB, name: 'S.z64', size: 12_582_912 });
  let v = vw(await send(s2, { type: 'rom-ready', ready: true, sha256: SSB }));
  eq([v.gameId, v.romSha256, v.romName, v.romSize], ['ssb64', SSB, 'S.z64', 12_582_912]);
  eq([v.seats[0]?.romReady, v.seats[1]?.romReady, t.at(-1)], [true, true, 'Super Smash Bros.']);
  v = vw(await send(s1, { type: 'rom-ready', ready: true, sha256: KNOWN_ROMS[1]!.sha256 }));
  eq([v.gameId, Boolean(v.romSha256), v.seats[0]?.romReady, v.seats[1]?.romReady], ['smash-remix', true, true, false]);
  await send(s2, { type: 'set-name', name: 'HibName' });
  v = vw(await send(s1, { type: 'rom-ready', ready: false }));
  eq([v.roomVersion >= 9, t.at(-1), v.romSha256, v.romName, v.romSize, v.gameId], [true, '', null, null, null, null]);
  eq(ec(await send(s2, { type: 'update-room-settings', listed: false })), 'UNAUTHORIZED');
  v = vw(await send(s1, { type: 'update-room-settings', ...UP, mode: 'lockstep' }));
  eq([v.mode, v.listed, v.captureAllowed, v.romSharing], ['lockstep', true, true, true]);
  v = vw(await send(s1, { type: 'update-room-settings', mode: 'streaming', romSharing: true }));
  eq([v.mode, v.romSharing], ['streaming', false]);
  v = vw(await send(s1, { type: 'claim-slot', slot: 2 }));
  eq([v.roomOwnerId, v.matchHostSlot, v.seats[0]?.pid, v.seats[2]?.pid, s1.att?.slot], ['p1', 2, null, 'p1', 2]);
  const cl = await send(sSpec, { type: 'claim-slot', slot: 0 });
  assert.ok(cl.type === 'joined' && cl.reconnectToken && cl.reconnectToken.length > 20);
  eq(ec(await send(mk(), { ...j('p2', 'Imp'), role: 'spectator' })), 'JOIN_REJECTED');
  for (let i = 0; i < MAX_SPECTATORS; i++) await send(mk(), { ...j(`c${i}`, `S${i}`), role: 'spectator' });
  eq(ec(await send(s2, { type: 'release-slot' })), 'spectator_capacity_reached');
  await send(z[4]!, { type: 'leave' });
  await send(s2, { type: 'release-slot' });
  eq([s2.att?.role, s2.att?.slot, s2.att?.playerName, s2.att?.sfuOnlyPreferred], ['spectator', null, 'HibName', true]);
  const r3 = vw(await send(s2, { type: 'claim-slot', slot: 3 }, new Do.RoomDO(st, env))).seats[3];
  eq([r3?.pid, r3?.name, r3?.sfuOnlyPreferred], ['p2', 'HibName', true]);
});

test('Seat deviceType and inputType persist across join, set-input-type, claim-slot, and clear on vacate', async () => {
  const z: Sock[] = [];
  const fetch = async () => Response.json({ accepted: true, reason: 'accepted' });
  const env = {
    TOKEN_SIGNING_SECRET: '0'.repeat(32),
    ENVIRONMENT: 'test',
    LOBBY_DO: { idFromName: () => 'l', get: () => ({ fetch }) },
  };
  const st = { storage: { sql: q() }, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), getWebSockets: () => z };
  const room = new Do.RoomDO(st, env);
  const mk = () => (z.push(new Sock()), z.at(-1)!);
  const body = JSON.stringify({ ...BASE, roomId: 'DEV01', roomName: 'Badges' });
  assert.equal((await room.fetch(new Request('https://r.internal/allocate', { method: 'POST', body }))).status, 201);
  const send = async (s: Sock, m: ClientWsMessage) => (
    await ((s.sent.length = 0), room.webSocketMessage(s, JSON.stringify(m))),
    parseServerWsMessage(s.sent[0]!)!
  );
  const [sMob, sDesk, sSpec] = [mk(), mk(), mk()];
  let v = vw(await send(sMob, { ...j('p1', 'iPhone'), deviceType: 'mobile', inputType: 'gamepad' }));
  eq([v.seats[0]?.deviceType, v.seats[0]?.inputType], ['mobile', 'gamepad']);
  v = vw(await send(sDesk, { ...j('p2', 'Mac'), deviceType: 'desktop', inputType: 'keyboard' }));
  eq([v.seats[1]?.deviceType, v.seats[1]?.inputType], ['desktop', 'keyboard']);
  v = vw(await send(sDesk, { type: 'set-input-type', inputType: 'gamepad' }));
  eq([v.seats[1]?.deviceType, v.seats[1]?.inputType], ['desktop', 'gamepad']);
  await send(sSpec, { ...j('sp1', 'iPadSpec'), role: 'spectator', deviceType: 'mobile', inputType: 'gamepad' });
  eq(ec(await send(sSpec, { type: 'set-input-type', inputType: 'keyboard' })), 'UNAUTHORIZED');
  v = vw(await send(sSpec, { type: 'claim-slot', slot: 2 }));
  eq([v.seats[2]?.deviceType, v.seats[2]?.inputType], ['mobile', 'gamepad']);
  await send(sMob, { type: 'leave' });
  v = vw(await send(sDesk, { type: 'set-input-type', inputType: 'keyboard' }));
  eq([v.seats[0]?.pid, v.seats[0]?.deviceType, v.seats[0]?.inputType], [null, undefined, undefined]);
  eq(v.seats[1]?.inputType, 'keyboard');
});

test('Prod RoomDO defaults romSharingAllowed=false (D9) and persists trainingConsent across DO sleep/wake', async () => {
  const z: Sock[] = [];
  const fetch = async () => Response.json({ accepted: true, reason: 'accepted' });
  const sql = q();
  const prodEnv = { TOKEN_SIGNING_SECRET: '0'.repeat(32), LOBBY_DO: { idFromName: () => 'l', get: () => ({ fetch }) } };
  const st = { storage: { sql }, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), getWebSockets: () => z };
  const prodRoom = new Do.RoomDO(st, prodEnv);
  const body = JSON.stringify({ ...BASE, roomId: 'PROD01', roomName: 'Prod Gate' });
  assert.equal(
    (await prodRoom.fetch(new Request('https://r.internal/allocate', { method: 'POST', body }))).status,
    201,
  );
  const sHost: Sock = new Sock();
  z.push(sHost);
  const send = async (m: ClientWsMessage, d = prodRoom) => (
    await ((sHost.sent.length = 0), d.webSocketMessage(sHost, JSON.stringify(m))),
    parseServerWsMessage(sHost.sent[0]!)!
  );
  await send({ ...j('p1', 'Host'), trainingConsent: 'consented' });
  const denied = await send({ type: 'update-room-settings', romSharing: true });
  eq(ec(denied), 'FORBIDDEN');
  await send({
    type: 'start-attempt',
    mode: 'rollback',
    delay: 0,
    romSha256: SSB,
    sessionSaveHash: null,
  });
  await send({ type: 'set-training-consent', consent: 'withdrawn' });

  // Simulate DO cold wake from SQLite storage -> trainingConsent + attemptContributorWithdrawn + romSharingAllowed=false survive.
  const wokenRoom = new Do.RoomDO(st, prodEnv);
  const wokenViewRes = await wokenRoom.fetch(new Request('https://r.internal/view'));
  const wokenBody = await wokenViewRes.json();
  const wokenView = parseServerWsMessage(JSON.stringify({ type: 'room-view', view: wokenBody }));
  assert.ok(wokenView?.type === 'room-view');
  eq(wokenView.view.seats[0]?.trainingConsent, 'withdrawn');
  eq(wokenView.view.anyContributorWithdrawn, true);
  eq(wokenView.view.romSharing, false);
});
