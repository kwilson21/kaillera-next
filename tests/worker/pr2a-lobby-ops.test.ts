import assert from 'node:assert/strict';
import test from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ClientWsMessage } from '../../shared/protocol/room-schemas.ts';
import { VANILLA_SSB64_SHA256 as SSB } from '../../shared/roms/known-roms.ts';
import { parseServerWsMessage, type ServerWsMessage } from '../../web/transport/room-ws-client.ts';
import * as Do from '../../worker/src/do/room-do.ts';
import { updateRoomSettings } from '../../worker/src/domain/room-lobby-ops.ts';
import { MAX_SPECTATORS, RoomDomain } from '../../worker/src/domain/room-state.ts';

const SECRET = 'pr2a-lobby-ops-signing-secret-at-least-32b!';
const RMX = '73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130';
const BASE = { mode: 'rollback' as const, listed: true, hasPassword: false, captureAllowed: false };
const jB = { type: 'join', wireVersion: WIRE_VERSION, sfuOnlyPreferred: false } as const;
type R = 'player' | 'spectator';
const j = (pid: string, name: string, role: R = 'player') => ({ ...jB, pid, name, role, capabilities: [] });
const asView = (m: ServerWsMessage) => (assert.ok(m.type === 'room-view' || m.type === 'joined'), m.view);
const jP = (d: RoomDomain, pid: string, name: string, cid: string, t: number) => d.joinPlayer(pid, name, cid, false, t);
class Sock implements Do.WorkerWebSocketLike {
  readonly sent: string[] = [];
  att: Do.RoomSocketAttachment | null = null;
  send = (d: string) => void this.sent.push(d);
  close = () => {};
  serializeAttachment = (a: Do.RoomSocketAttachment) => void (this.att = a);
  deserializeAttachment = () => this.att;
}

test('#734 owner restore: vacateLobbySeat -> reserved joinPlayer restores roomOwnerId and clears ownerDisconnectedAtMs', () => {
  const d = new RoomDomain({ ...BASE, roomId: 'R734', nowMs: 1000 });
  for (const p of ['p1', 'p2']) jP(d, p, p, p, 1000);
  d.handleSocketClose(1, 1, 'p2', 1100, false);
  d.handleSocketClose(0, 1, 'p1', 1200, true);
  assert.deepEqual([d.roomOwnerId, d.matchHostSlot], [null, null]);
  d.ownerDisconnectedAtMs = 1250;
  const r = jP(d, 'p2', 'Guest', 'c2b', 1300);
  assert.deepEqual([r.ok, d.roomOwnerId, d.matchHostSlot, d.ownerDisconnectedAtMs], [true, 'p2', 1, null]);
});

test('setRomReady, setPlayerName, and updateRoomSettings (owner, password clamp, streaming romSharing=false)', async () => {
  const titles: string[] = [];
  const push = (t: string) => ({ accepted: Boolean(titles.push(t)), reason: 'accepted' as const });
  const c = new Do.RoomDOController({
    tokenSigningSecret: SECRET,
    lobby: { upsertRoom: async (i) => push(i.gameTitle) },
  });
  const msg = (id: string, m: ClientWsMessage, t: number) => c.handleWsMessage(id, m, t);
  await c.allocateRoom({ ...BASE, roomId: 'ROM1', roomName: 'ROM', nowMs: 1000 });
  for (const p of ['p1', 'p2']) await msg(p, j(p, p), 1000);
  await msg('p1', { type: 'rom-ready', ready: true, sha256: SSB, name: 'SSB64.z64', size: 12_582_912 }, 1100);
  await msg('p2', { type: 'rom-ready', ready: true, sha256: SSB }, 1150);
  let v = (await c.getView(1150))!;
  assert.deepEqual([v.gameId, v.romSha256, v.romName, v.romSize], ['ssb64', SSB, 'SSB64.z64', 12_582_912]);
  assert.deepEqual([v.seats[0]?.romReady, v.seats[1]?.romReady, titles.at(-1)], [true, true, 'Super Smash Bros.']);
  await msg('p1', { type: 'rom-ready', ready: true, sha256: RMX, name: 'Remix.z64', size: 67_108_864 }, 1200);
  v = (await c.getView(1200))!;
  const [s0, s1] = v.seats;
  assert.deepEqual([v.gameId, v.romSha256, s0?.romReady, s1?.romReady], ['smash-remix', RMX, true, false]);
  const prevVer = v.roomVersion;
  await msg('p2', { type: 'set-name', name: 'Bobby' }, 1250);
  await msg('p1', { type: 'rom-ready', ready: false }, 1300);
  v = (await c.getView(1300))!;
  assert.ok(v.roomVersion >= prevVer + 2 && v.seats[1]?.name === 'Bobby');
  assert.deepEqual([v.romSha256, v.romName, v.romSize, v.gameId, titles.at(-1)], [null, null, null, null, '']);
  assert.equal((await msg('p2', { type: 'update-room-settings', listed: false }, 1350)).ok, false);
  const up = { type: 'update-room-settings' as const, listed: true, captureAllowed: true, romSharing: true };
  await msg('p1', { ...up, mode: 'lockstep' }, 1400);
  v = (await c.getView(1400))!;
  assert.deepEqual([v.mode, v.listed, v.captureAllowed, v.romSharing], ['lockstep', true, true, true]);
  await msg('p1', { type: 'update-room-settings', mode: 'streaming', romSharing: true }, 1450);
  v = (await c.getView(1450))!;
  assert.deepEqual([v.mode, v.romSharing], ['streaming', false]);
  const pw = new RoomDomain({ ...BASE, roomId: 'PW1', listed: false, hasPassword: true, nowMs: 1000 });
  jP(pw, 'p1', 'Owner', 'c1', 1000);
  const ok = updateRoomSettings(pw, 'p1', up, 1100).ok;
  assert.deepEqual([ok, pw.listed, pw.captureAllowed, pw.romSharing], [true, false, false, true]);
});

test('claimSlot preserves owner & syncs DO attachment; releaseSlot checks spectator capacity before vacate', async () => {
  const socks: Sock[] = [];
  const cb = <T>(f: () => Promise<T>) => f();
  const st = { storage: {}, blockConcurrencyWhile: cb, acceptWebSocket: () => {}, getWebSockets: () => socks };
  const room = new Do.RoomDO(st, { TOKEN_SIGNING_SECRET: SECRET });
  const mk = () => (socks.push(new Sock()), socks.at(-1)!);
  const body = JSON.stringify({ ...BASE, roomId: 'SLOT1', roomName: 'Ops' });
  assert.equal((await room.fetch(new Request('https://r.internal/allocate', { method: 'POST', body }))).status, 201);
  const send = async (s: Sock, msg: ClientWsMessage) => {
    const n = s.sent.length;
    await room.webSocketMessage(s, JSON.stringify(msg));
    const parsed = parseServerWsMessage(s.sent[n]!);
    return (assert.ok(parsed), parsed);
  };
  const [s1, s2, sSpec] = [mk(), mk(), mk()];
  await send(s1, j('p1', 'O'));
  await send(s2, j('p2', 'G'));
  await send(sSpec, j('sp0', 'W', 'spectator'));
  const moved = asView(await send(s1, { type: 'claim-slot', slot: 2 }));
  const [a, , b] = moved.seats;
  assert.deepEqual([moved.roomOwnerId, moved.matchHostSlot, a?.pid, b?.pid, s1.att?.slot], ['p1', 2, null, 'p1', 2]);
  const claimed = await send(sSpec, { type: 'claim-slot', slot: 0 });
  assert.deepEqual([claimed.type, sSpec.att?.role, sSpec.att?.slot], ['joined', 'player', 0]);
  assert.ok(
    claimed.type === 'joined' && typeof claimed.reconnectToken === 'string' && claimed.reconnectToken.length > 20,
  );
  const capSocks = Array.from({ length: MAX_SPECTATORS }, mk);
  for (const [i, cs] of capSocks.entries()) await send(cs, j(`cap-${i + 1}`, `S${i + 1}`, 'spectator'));
  assert.equal((await send(s2, { type: 'release-slot' })).type, 'error');
  assert.equal(asView(await send(s2, { type: 'claim-slot', slot: 1 })).seats[1]?.pid, 'p2');
  await send(capSocks[0]!, { type: 'leave' });
  await send(sSpec, { type: 'release-slot' });
  assert.deepEqual([sSpec.att?.role, sSpec.att?.slot, sSpec.att?.seatGeneration], ['spectator', null, 0]);
});
