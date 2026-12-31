import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ClientWsMessage, TrainingConsentStatus } from '../../shared/protocol/room-schemas.ts';
import { VANILLA_SSB64_SHA256 as SSB } from '../../shared/roms/known-roms.ts';
import { issueSpectatorSfuToken } from '../../worker/src/auth/tokens.ts';
import type { PortableSqlStorage, SqlValue } from '../../worker/src/do/do-schema.ts';
import { loadPersistedRoomState } from '../../worker/src/do/room-do-persistence.ts';
import { RoomDOController } from '../../worker/src/do/room-do.ts';

const [SEC, T0] = ['s'.repeat(32), 1_700_000_000_000];
const eq: typeof assert.deepEqual = assert.deepEqual;
const BASE = { mode: 'rollback' as const, listed: true, hasPassword: false, captureAllowed: true, nowMs: T0 };
const kv = ([k, v]: [string, SqlValue | bigint]): [string, SqlValue][] => (typeof v === 'bigint' ? [] : [[k, v]]);
const mkSql = (db = new DatabaseSync(':memory:')): PortableSqlStorage => ({
  exec(q, ...b) {
    const s = db.prepare(q);
    if (!/^\s*(SELECT|PRAGMA)/i.test(q)) return (s.run(...b), { toArray: () => [] });
    return { toArray: () => s.all(...b).map((r) => Object.fromEntries<SqlValue>(Object.entries(r).flatMap(kv))) };
  },
});
const mk = (sql: PortableSqlStorage) => new RoomDOController({ sql, tokenSigningSecret: SEC, nowMs: () => T0 });
const j = (p: string, n: string, r: 'player' | 'spectator', tc?: TrainingConsentStatus): ClientWsMessage => {
  const m: Extract<ClientWsMessage, { readonly type: 'join' }> = {
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid: p,
    name: n,
    role: r,
    sfuOnlyPreferred: false,
    capabilities: [],
  };
  return (tc && (m.trainingConsent = tc), m);
};
const LEGACY = [
  'CREATE TABLE room_meta (id INTEGER PRIMARY KEY, room_id TEXT NOT NULL, room_version INTEGER NOT NULL, mode TEXT NOT NULL, listed INTEGER NOT NULL, has_password INTEGER NOT NULL, capture_allowed INTEGER NOT NULL, room_owner_id TEXT, match_host_slot INTEGER, attempt_id INTEGER NOT NULL, delay INTEGER NOT NULL, game_id TEXT, rom_sha256 TEXT, rom_name TEXT, rom_size INTEGER, rom_sharing INTEGER NOT NULL DEFAULT 0, session_save_hash TEXT, state TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, attempt_slots_json TEXT, sfu_provider TEXT)',
  "INSERT INTO room_meta VALUES (1,'LEG01',1,'rollback',1,0,0,NULL,NULL,0,2,NULL,NULL,NULL,NULL,0,NULL,'lobby',1000,NULL,NULL)",
];

describe('RoomDO state invariants (BUG-006, BUG-007)', () => {
  it('clears stale room_bans on re-allocation and persists moderatedInPlayPids and startedAtMs', async () => {
    const sql = mkSql();
    const r = mk(sql);
    await r.allocateRoom({ ...BASE, roomId: 'HIB01', roomName: 'Hib' });
    for (const [c, p] of [
      ['c1', 'p1'],
      ['c2', 'p2'],
    ] as const) {
      await r.handleWsMessage(c, j(p, p, 'player'), T0);
      await r.handleWsMessage(c, { type: 'rom-ready', ready: true, sha256: SSB }, T0);
    }
    const go = {
      type: 'start-attempt' as const,
      mode: 'rollback' as const,
      delay: 2,
      romSha256: SSB,
      sessionSaveHash: null,
    };
    assert.equal((await r.handleWsMessage('c1', go, T0 + 500)).ok, true);
    await r.handleWsMessage('c3', j('bad', 'T', 'spectator'), T0 + 600);
    await r.handleWsMessage('c1', { type: 'ban', targetPid: 'bad' }, T0 + 700);
    await r.handleWsMessage('c1', { type: 'kick', targetPid: 'p2' }, T0 + 800);

    const w = mk(sql);
    const d = (w.ensureInitialized(), w.getDomain()!);
    eq([d.startedAtMs, d.moderatedInPlayPids.has('p2'), d.bannedPids.has('bad')], [T0 + 500, true, true]);
    w.restoreSocketAttachment(r.getAttachment('c1')!);
    assert.equal((await w.handleWsMessage('c1', { type: 'end-attempt', attemptId: 1 }, T0 + 900)).ok, true);
    assert.equal((await w.handleWsMessage('c1', { type: 'leave' }, T0 + 1000)).ok, true);
    eq(w.getDomain()?.state, 'closed');

    await w.allocateRoom({ ...BASE, roomId: 'HIB01', roomName: 'New', nowMs: T0 + 1100 });
    const c = loadPersistedRoomState(sql)!.room;
    eq([c.bannedPids.size, c.startedAtMs, c.moderatedInPlayPids.size], [0, null, 0]);
    const leg = mkSql();
    for (const q of LEGACY) leg.exec(q);
    const lr = loadPersistedRoomState(leg)!.room;
    eq([lr.startedAtMs, lr.moderatedInPlayPids.size], [null, 0]);
  });

  it('preserves withdrawn and consented trainingConsent across set-name, set-input-type, release-slot, and claim-slot', async () => {
    for (const c of ['withdrawn', 'consented'] as const) {
      const r = mk(mkSql());
      await r.allocateRoom({ ...BASE, roomId: 'CON01', roomName: 'C' });
      const s = (m: ClientWsMessage, dt: number) => r.handleWsMessage('c1', m, T0 + dt);
      await s(j('p1', 'A', 'player', c), 0);
      for (const [i, m] of [
        [1, { type: 'set-name', name: 'B' }],
        [2, { type: 'set-input-type', inputType: 'gamepad' }],
        [3, { type: 'release-slot' }],
      ] as const) {
        eq([(await s(m, i)).ok, r.getAttachment('c1')?.trainingConsent], [true, c]);
      }
      for (const sl of [2, 1]) {
        const res = await s({ type: 'claim-slot', slot: sl }, 4 + sl);
        eq([res.ok, r.getDomain()?.seats[sl]?.trainingConsent, r.getAttachment('c1')?.trainingConsent], [true, c, c]);
      }
    }
  });

  it('requires valid matching spectatorToken to rejoin an active spectator PID (SEC-006)', async () => {
    const r = mk(mkSql());
    await r.allocateRoom({ ...BASE, roomId: 'SPEC1', roomName: 'Spec' });
    const specJoin = (pid: string, name: string, tok?: string): ClientWsMessage => {
      const m = j(pid, name, 'spectator');
      return m.type === 'join' && tok !== undefined ? { ...m, spectatorToken: tok } : m;
    };
    const first = await r.handleWsMessage('cs1', specJoin('sp1', 'Watcher'), T0);
    assert.equal(first.ok, true);
    const validTok = typeof first.reply.spectatorToken === 'string' ? first.reply.spectatorToken : '';
    assert.ok(validTok);
    const other = await r.handleWsMessage('cs2', specJoin('sp2', 'Other'), T0 + 1);
    const otherPidTok = typeof other.reply.spectatorToken === 'string' ? other.reply.spectatorToken : '';
    assert.ok(otherPidTok);

    const wrongRoomTok = await issueSpectatorSfuToken(
      { kind: 'spectator-sfu', roomId: 'OTHER', pid: 'sp1', attemptId: 0, exp: Math.floor(T0 / 1000) + 3600 },
      SEC,
    );
    const expiredTok = await issueSpectatorSfuToken(
      { kind: 'spectator-sfu', roomId: 'SPEC1', pid: 'sp1', attemptId: 0, exp: Math.floor(T0 / 1000) - 10 },
      SEC,
    );

    const missing = await r.handleWsMessage('cx0', specJoin('sp1', 'Spoof'), T0 + 2);
    eq([missing.ok, missing.reply.code], [false, 'spectator_token_required']);
    for (const [cid, badTok] of [
      ['cx1', 'not-a-valid-token'],
      ['cx2', otherPidTok],
      ['cx3', wrongRoomTok],
      ['cx4', expiredTok],
    ] as const) {
      const bad = await r.handleWsMessage(cid, specJoin('sp1', 'Spoof', badTok), T0 + 3);
      eq([bad.ok, bad.reply.code], [false, 'INVALID_SPECTATOR_TOKEN']);
    }
    const specAfterReject = r.getDomain()?.spectators.get('sp1');
    eq([specAfterReject?.connectionId, specAfterReject?.name], ['cs1', 'Watcher']);

    const rejoined = await r.handleWsMessage('cs1b', specJoin('sp1', 'Watcher2', validTok), T0 + 4);
    assert.equal(rejoined.ok, true);
    assert.equal(typeof rejoined.reply.spectatorToken, 'string');
    const specAfterRejoin = r.getDomain()?.spectators.get('sp1');
    eq([specAfterRejoin?.connectionId, specAfterRejoin?.name], ['cs1b', 'Watcher2']);
  });
});
