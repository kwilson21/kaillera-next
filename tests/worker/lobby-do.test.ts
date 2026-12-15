import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { LobbyListResponseSchema, type RoomView } from '../../shared/protocol/room-schemas.ts';
import { LobbyDOController } from '../../worker/src/do/lobby-do.ts';
import { LobbyViewStore } from '../../worker/src/do/lobby-view-store.ts';
import { RoomDomain } from '../../worker/src/domain/room-state.ts';
import { DISCONNECT_GRACE_S } from '../../shared/constants.ts';
import { parseStrictJson, parseStrictQuery, validationErrorResponse } from '../../worker/src/http/zod-middleware.ts';

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'ROOM1',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: [
      {
        slot: 0,
        pid: 'p1',
        name: 'Alice',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
      },
      {
        slot: 1,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 2,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 3,
        pid: null,
        name: null,
        seatGeneration: 0,
        connected: false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
    ],
    spectatorCount: 1,
    state: 'lobby',
    ...overrides,
  };
}

describe('LobbyViewStore (D10 monotonic roomVersion + v1 GET /list compat)', () => {
  it('enforces monotonic roomVersion and supports cold-restart republish', () => {
    const store = new LobbyViewStore();

    const r1 = store.upsertRoom({
      view: makeRoomView({ roomVersion: 5 }),
      roomName: 'Smash East',
      gameTitle: 'Super Smash Bros.',
      nowMs: 1000,
    });
    assert.equal(r1.accepted, true);

    // Older or equal version rejected
    const stale = store.upsertRoom({
      view: makeRoomView({ roomVersion: 5, spectatorCount: 99 }),
      roomName: 'Smash East',
      gameTitle: 'Super Smash Bros.',
      nowMs: 2000,
    });
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, 'stale-version');

    // Cold-restart forceRepublish accepted
    const republish = store.upsertRoom({
      view: makeRoomView({ roomVersion: 5, spectatorCount: 3 }),
      roomName: 'Smash East',
      gameTitle: 'Super Smash Bros.',
      nowMs: 3000,
      forceRepublish: true,
    });
    assert.equal(republish.accepted, true);
    assert.equal(store.getEntry('ROOM1')?.view.spectatorCount, 3);
  });

  it('serializes GET /list excluding unlisted/closed rooms and prunes expired rooms', () => {
    const store = new LobbyViewStore();
    store.upsertRoom({
      view: makeRoomView({ roomId: 'PUB01', roomVersion: 1, listed: true }),
      roomName: 'Public',
      gameTitle: 'SSB64',
      nowMs: 1000,
    });
    store.upsertRoom({
      view: makeRoomView({ roomId: 'PRIV1', roomVersion: 1, listed: false }),
      roomName: 'Private',
      gameTitle: 'SSB64',
      nowMs: 1000,
    });

    const list = store.toLobbyListResponse();
    assert.equal(list.length, 1);
    const first = list[0];
    assert.ok(first);
    assert.equal(first.room_code, 'PUB01');
    assert.equal(first.player_count, 1);
    assert.equal(first.max_players, 4);
    assert.equal(first.host_name, 'Alice');

    // Closed room removes entry
    const closed = store.upsertRoom({
      view: makeRoomView({ roomId: 'PUB01', roomVersion: 2, state: 'closed' }),
      roomName: 'Public',
      gameTitle: 'SSB64',
      nowMs: 2000,
    });
    assert.equal(closed.reason, 'removed-closed');
    assert.equal(store.toLobbyListResponse().length, 0);

    // Prune stale PRIV1
    assert.equal(store.pruneExpired(200_000, 60_000), 1);
    assert.equal(store.getEntry('PRIV1'), null);
  });

  it('tracks started_at (Unix s), frame_url, and frame_age_s and clears on lobby return or privacy change', () => {
    const store = new LobbyViewStore();
    const [s0, f0, now] = [1_700_000_000_000, 1_700_000_005_500, 1_700_000_012_500];
    const put = (ver: number, ov: Partial<RoomView>, ts: number, st?: number | null) => {
      const view = makeRoomView({ roomId: 'PLAY01', roomVersion: ver, listed: true, captureAllowed: true, ...ov });
      const b = { view, roomName: 'Play', gameTitle: 'SSB64', nowMs: ts };
      return store.upsertRoom(st !== undefined ? { ...b, startedAtMs: st } : b);
    };
    const top = (ts: number) => store.toLobbyListResponse(ts)[0];
    put(1, { state: 'lobby' }, s0 - 1000);
    assert.equal(store.noteRoomFrame('PLAY01', f0), false);
    assert.ok(top(s0)?.started_at === null && top(s0)?.frame_url === null);
    put(2, { state: 'playing' }, s0, s0);
    assert.equal(store.noteRoomFrame('PLAY01', f0), true);
    assert.ok(top(now)?.started_at === 1_700_000_000 && top(now)?.frame_age_s === 7);
    assert.equal(top(now)?.frame_url, '/room/PLAY01/frame.jpg?t=1700000005');
    put(3, { state: 'playing', captureAllowed: false }, now, s0);
    assert.equal(store.noteRoomFrame('PLAY01', now + 1000), false);
    assert.equal(top(now + 1000)?.frame_url, null);
    put(4, { state: 'playing', captureAllowed: true }, now + 2000, s0);
    assert.equal(top(now + 2000)?.frame_url, null);
    assert.equal(store.noteRoomFrame('PLAY01', now + 3000), true);
    put(5, { state: 'lobby' }, now + 4000, null);
    const rst = top(now + 4000);
    assert.ok(rst?.started_at === null && rst.frame_url === null && rst.frame_age_s === null);
  });

  it('handles LobbyDOController POST /rooms/frame and GET /list with controller clock', async () => {
    let clk = 1_750_000_000_000;
    const ctrl = new LobbyDOController({ nowMs: () => clk });
    const post = (p: string, b: string) =>
      ctrl.handleFetch(new Request(`https://lobby.internal${p}`, { method: 'POST', body: b }));
    const view = makeRoomView({ roomId: 'DO001', roomVersion: 1, state: 'playing', captureAllowed: true });
    const ub = JSON.stringify({ view, roomName: 'DO', gameTitle: 'SSB64', nowMs: clk, startedAtMs: clk });
    assert.equal((await post('/rooms/upsert', ub)).status, 200);
    clk += 4000;
    const f = await post('/rooms/frame', JSON.stringify({ roomId: 'DO001', updatedAtMs: clk }));
    assert.equal(f.status, 200);
    assert.deepEqual(await f.json(), { updated: true });
    clk += 9000;
    const l = await ctrl.handleFetch(new Request('https://lobby.internal/list'));
    assert.equal(l.status, 200);
    const items = LobbyListResponseSchema.parse(await l.json());
    assert.ok(items.length === 1 && items[0]?.started_at === 1_750_000_000);
    assert.ok(items[0]?.frame_url === '/room/DO001/frame.jpg?t=1750000004' && items[0]?.frame_age_s === 9);
  });

  it('sets RoomDomain.startedAtMs on startAttempt and clears on endAttempt and sweepDeadlines lobby return', () => {
    const sha = 'a'.repeat(64);
    const cfg = { roomId: 'STR01', mode: 'streaming' as const, listed: true, hasPassword: false, captureAllowed: true };
    const d = new RoomDomain({ ...cfg, nowMs: 1000 });
    assert.equal(d.startedAtMs, null);
    assert.ok(d.joinPlayer('p1', 'Host', 'c1', false, 1100).ok && d.joinPlayer('p2', 'Guest', 'c2', false, 1200).ok);
    assert.equal(d.setRomReady('p1', true, { sha256: sha }, 1300).ok, true);
    assert.equal(d.startAttempt('p1', 'streaming', 1, sha, null, 5000).ok, true);
    assert.equal(d.startedAtMs, 5000);
    d.handleSocketClose(0, 1, 'c1', 6000);
    d.sweepDeadlines(6000 + DISCONNECT_GRACE_S * 1000);
    assert.ok(d.state === 'lobby' && d.startedAtMs === null);
    assert.equal(d.joinPlayer('p1', 'Host', 'c1b', false, 40_000).ok, true);
    assert.equal(d.setRomReady('p1', true, { sha256: sha }, 40_500).ok, true);
    assert.equal(d.startAttempt('p1', 'streaming', 1, sha, null, 41_000).ok, true);
    assert.equal(d.startedAtMs, 41_000);
    assert.equal(d.endAttempt('p1', d.attemptId, 45_000).ok, true);
    assert.ok(d.state === 'lobby' && d.startedAtMs === null);
  });

  it('omits ghost/disconnected rooms from GET /list and resolves exact Smash Remix 2.0.1 title from romSha256', () => {
    const store = new LobbyViewStore();
    const base = makeRoomView({
      roomId: 'RM201',
      roomVersion: 1,
      listed: true,
      gameId: 'smash-remix',
      romSha256: '7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403',
    });
    store.upsertRoom({
      view: base,
      roomName: 'Remix 2.0.1 Room',
      gameTitle: 'Smash Remix 2.0.0', // stale title must be overridden by romSha256
      nowMs: 1000,
    });
    store.upsertRoom({
      view: makeRoomView({
        roomId: 'GHOST1',
        roomVersion: 1,
        listed: true,
        seats: base.seats.map((s) => ({ ...s, connected: false })),
      }),
      roomName: 'Disconnected Room',
      gameTitle: 'Super Smash Bros.',
      nowMs: 1000,
    });
    store.upsertRoom({
      view: makeRoomView({
        roomId: 'EMPTY2',
        roomVersion: 2,
        listed: true,
        seats: base.seats.map((s) => ({
          ...s,
          pid: null,
          name: null,
          connected: false,
          seatGeneration: 0,
          romReady: false,
        })),
      }),
      roomName: 'Emptied After Join',
      gameTitle: 'Super Smash Bros.',
      nowMs: 1000,
    });
    store.upsertRoom({
      view: makeRoomView({
        roomId: 'PWD001',
        roomVersion: 1,
        listed: true,
        hasPassword: true,
      }),
      roomName: 'Passworded Room',
      gameTitle: 'Super Smash Bros.',
      nowMs: 1000,
    });
    const list = store.toLobbyListResponse(1500);
    assert.equal(list.length, 1);
    assert.equal(list[0]?.room_code, 'RM201');
    assert.equal(list[0]?.game, 'Smash Remix 2.0.1');

    // Long (>64 char) custom view.romName fallback must clamp to 64 chars so LobbyListResponseSchema never throws
    store.upsertRoom({
      view: makeRoomView({
        roomId: 'LONG01',
        roomVersion: 1,
        listed: true,
        romSha256: 'c'.repeat(64),
        romName: 'X'.repeat(120),
      }),
      roomName: 'Long ROM',
      gameTitle: '',
      nowMs: 1600,
    });
    const listWithLong = store.toLobbyListResponse(1700);
    assert.equal(listWithLong.find((r) => r.room_code === 'LONG01')?.game?.length, 64);
  });
});

describe('zod-middleware strict parsing', () => {
  const BodySchema = z.object({ room: z.string().min(3), delay: z.number().int().min(0).max(12) }).strict();

  it('accepts valid JSON and rejects unknown fields or malformed JSON with 400', async () => {
    const okReq = new Request('https://example.test/api', {
      method: 'POST',
      body: JSON.stringify({ room: 'ABC', delay: 2 }),
    });
    const ok = await parseStrictJson(okReq, BodySchema);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.data.room, 'ABC');

    const extraReq = new Request('https://example.test/api', {
      method: 'POST',
      body: JSON.stringify({ room: 'ABC', delay: 2, injected: true }),
    });
    const extra = await parseStrictJson(extraReq, BodySchema);
    assert.equal(extra.ok, false);
    if (!extra.ok) {
      const resp = validationErrorResponse(extra);
      assert.equal(resp.status, 400);
    }

    const badJson = new Request('https://example.test/api', { method: 'POST', body: '{bad' });
    const bad = await parseStrictJson(badJson, BodySchema);
    assert.equal(bad.ok, false);

    const q = parseStrictQuery(
      new URL('https://example.test/list?mode=rollback'),
      z.object({ mode: z.enum(['rollback', 'lockstep']) }).strict(),
    );
    assert.equal(q.ok, true);
  });
});
