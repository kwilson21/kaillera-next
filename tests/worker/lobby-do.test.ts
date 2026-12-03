import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { LobbyViewStore } from '../../worker/src/do/lobby-view-store.ts';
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
    assert.equal(list.rooms.length, 1);
    const first = list.rooms[0];
    assert.ok(first);
    assert.equal(first.room, 'PUB01');
    assert.equal(first.players, 1);
    assert.equal(first.max_players, 4);
    assert.equal(first.engine, 'v2');

    // Closed room removes entry
    const closed = store.upsertRoom({
      view: makeRoomView({ roomId: 'PUB01', roomVersion: 2, state: 'closed' }),
      roomName: 'Public',
      gameTitle: 'SSB64',
      nowMs: 2000,
    });
    assert.equal(closed.reason, 'removed-closed');
    assert.equal(store.toLobbyListResponse().rooms.length, 0);

    // Prune stale PRIV1
    assert.equal(store.pruneExpired(200_000, 60_000), 1);
    assert.equal(store.getEntry('PRIV1'), null);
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
