import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeClaimSlotPayload,
  decodeEndGamePayload,
  decodeGameEnded,
  decodeGameStarted,
  decodeJoinRoomAck,
  decodeJoinRoomPayload,
  decodeOpenRoomPayload,
  decodeRomReadyPayload,
  decodeRenegotiateRequest,
  decodeRomSharingUpdated,
  decodeSessionLogAck,
  decodeSetModePayload,
  decodeSetNamePayload,
  decodeStartGamePayload,
  decodeTokenMessage,
  decodeUsersUpdated,
  GameMode,
  RoomStatus,
  serverEvents,
  UsersUpdated,
} from '../../web/src/protocol.ts';
import { KNCore } from '../../web/src/index.ts';

const ROM_HASH = `S${'ab'.repeat(32)}`;
const MATCH_ID = '5b0c9a4e-7f1d-4c55-9a53-0e6f1f2f7a10';

const hostRom = { hash: ROM_HASH, name: 'Smash.z64', size: 16777216, gameId: 'ssb64', game_id: 'ssb64' };

const usersUpdated = {
  players: {
    'pid-host': {
      socketId: 'sid-host',
      playerName: 'Host',
      slot: 0,
      romReady: true,
      inputType: 'gamepad',
      deviceType: 'desktop',
    },
    'pid-guest': {
      socketId: 'sid-guest',
      playerName: 'Guest',
      slot: 1,
      romReady: false,
      inputType: 'keyboard',
      deviceType: 'mobile',
    },
  },
  spectators: { 'pid-spec': { socketId: 'sid-spec', playerName: 'Watcher' } },
  owner: 'sid-host',
  romSharing: false,
  romHash: ROM_HASH,
  romName: 'Smash.z64',
  rom_name: 'Smash.z64',
  romSize: 16777216,
  rom_size: 16777216,
  hostRom,
  gameId: 'ssb64',
  game_id: 'ssb64',
  mode: 'rollback',
  status: 'lobby',
  listed: false,
};

/** A room just opened: no ROM, no mode, nobody but the host. */
const freshRoom = {
  ...usersUpdated,
  players: { 'pid-host': { ...usersUpdated.players['pid-host'], romReady: false } },
  spectators: {},
  romHash: null,
  romName: null,
  rom_name: null,
  romSize: null,
  rom_size: null,
  hostRom: { hash: null, name: null, size: null, gameId: 'ssb64', game_id: 'ssb64' },
  mode: null,
};

const gameStarted = {
  mode: 'rollback',
  resyncEnabled: true,
  romHash: ROM_HASH,
  romName: 'Smash.z64',
  rom_name: 'Smash.z64',
  romSize: 16777216,
  rom_size: 16777216,
  hostRom,
  gameId: 'ssb64',
  matchId: MATCH_ID,
};

const joinAck = { ...usersUpdated, rom_hash: ROM_HASH, rom_sharing: false, matchId: null };

const without = <T extends object, K extends keyof T>(payload: T, key: K): Omit<T, K> => {
  const { [key]: _dropped, ...rest } = payload;
  return rest;
};

// ── server → client ─────────────────────────────────────────────────────────

test('users-updated as the server sends it decodes', () => {
  const decoded = decodeUsersUpdated(usersUpdated);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.value.players['pid-host']?.slot, 0);
    assert.equal(decoded.value.spectators['pid-spec']?.playerName, 'Watcher');
    assert.equal(decoded.value.hostRom.size, 16777216);
  }
});

test('users-updated for a room with no ROM and no mode decodes', () => {
  assert.equal(decodeUsersUpdated(freshRoom).ok, true);
});

test('a player with no slot decodes', () => {
  const guest = { ...usersUpdated.players['pid-guest'], slot: null };
  assert.equal(decodeUsersUpdated({ ...usersUpdated, players: { 'pid-guest': guest } }).ok, true);
});

test('an unknown status is a decode failure, not a silent pass-through', () => {
  assert.equal(decodeUsersUpdated({ ...usersUpdated, status: 'paused' }).ok, false);
});

test('users-updated of the wrong shape is rejected', () => {
  assert.equal(decodeUsersUpdated(null).ok, false);
  assert.equal(decodeUsersUpdated('lobby').ok, false);
  assert.equal(decodeUsersUpdated(without(usersUpdated, 'owner')).ok, false);
  assert.equal(decodeUsersUpdated(without(usersUpdated, 'hostRom')).ok, false);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, players: [] }).ok, false);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, romSize: '16777216' }).ok, false);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, romSize: 1.5 }).ok, false);
  const noSocket = without(usersUpdated.players['pid-host'], 'socketId');
  assert.equal(decodeUsersUpdated({ ...usersUpdated, players: { 'pid-host': noSocket } }).ok, false);
  const slotAsString = { ...usersUpdated.players['pid-host'], slot: '0' };
  assert.equal(decodeUsersUpdated({ ...usersUpdated, players: { 'pid-host': slotAsString } }).ok, false);
});

test('a key a newer server adds does not break an older page', () => {
  assert.equal(decodeUsersUpdated({ ...usersUpdated, addedLater: { anything: 1 } }).ok, true);
});

test('recordValidator stores __proto__ as an own property without mutating the object prototype', () => {
  const players = JSON.parse(
    JSON.stringify({
      placeholder: {
        socketId: 'sid-x',
        playerName: 'Sneaky',
        slot: 1,
        romReady: false,
        romPrompt: false,
        inputType: 'keyboard',
        deviceType: 'desktop',
      },
    }).replace('"placeholder"', '"__proto__"'),
  );
  const raw = { ...usersUpdated, players };
  const decoded = decodeUsersUpdated(raw);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(Object.getPrototypeOf(decoded.value.players), Object.prototype);
    assert.ok(Object.hasOwn(decoded.value.players, '__proto__'));
    assert.deepEqual(Object.keys(decoded.value.players), ['__proto__']);
  }
});

test('game-started decodes, and only with a known mode and a match id', () => {
  const decoded = decodeGameStarted(gameStarted);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.equal(decoded.value.matchId, MATCH_ID);
  assert.equal(decodeGameStarted({ ...gameStarted, mode: 'streaming' }).ok, true);
  assert.equal(decodeGameStarted({ ...gameStarted, mode: 'lockstep' }).ok, true);
  assert.equal(decodeGameStarted({ ...gameStarted, mode: 'turbo' }).ok, false);
  assert.equal(decodeGameStarted({ ...gameStarted, matchId: null }).ok, false);
  assert.equal(decodeGameStarted(without(gameStarted, 'matchId')).ok, false);
  assert.equal(decodeGameStarted({ ...gameStarted, resyncEnabled: 'yes' }).ok, false);
});

test('game-ended decodes with and without a match id, and rejects a missing key', () => {
  assert.equal(decodeGameEnded({ matchId: MATCH_ID }).ok, true);
  assert.equal(decodeGameEnded({ matchId: null }).ok, true);
  assert.equal(decodeGameEnded({}).ok, false);
  assert.equal(decodeGameEnded({ matchId: 7 }).ok, false);
});

test('the join-room ack decodes in the lobby (null matchId) and mid-match', () => {
  const lobby = decodeJoinRoomAck(joinAck);
  assert.equal(lobby.ok, true);
  if (lobby.ok) assert.equal(lobby.value.matchId, null);
  assert.equal(decodeJoinRoomAck(without(joinAck, 'matchId')).ok, false);
  const playing = decodeJoinRoomAck({ ...joinAck, status: 'playing', matchId: MATCH_ID });
  assert.equal(playing.ok, true);
  if (playing.ok) assert.equal(playing.value.matchId, MATCH_ID);
});

test('a users-updated payload is not a join-room ack', () => {
  assert.equal(decodeJoinRoomAck(usersUpdated).ok, false);
  assert.equal(decodeJoinRoomAck({ ...joinAck, rom_sharing: null }).ok, false);
  assert.equal(decodeJoinRoomAck({ ...joinAck, matchId: 12 }).ok, false);
});

test('rom-sharing-updated and the token messages decode', () => {
  assert.equal(decodeRomSharingUpdated({ romSharing: true }).ok, true);
  assert.equal(decodeRomSharingUpdated({ romSharing: 'true' }).ok, false);
  assert.equal(decodeTokenMessage({ token: '1762992000.9f8e7d' }).ok, true);
  assert.equal(decodeTokenMessage({}).ok, false);
});

test("the server's own webrtc-signal and the session-log ack decode", () => {
  assert.equal(decodeRenegotiateRequest({ requestRenegotiate: true }).ok, true);
  assert.equal(decodeRenegotiateRequest({ requestRenegotiate: false }).ok, false);
  assert.equal(decodeRenegotiateRequest({ sender: 'sid-guest', target: 'sid-host', offer: {} }).ok, false);
  assert.equal(decodeSessionLogAck({ lastSeq: 41, auditLastSeq: -1 }).ok, true);
  assert.equal(decodeSessionLogAck({ lastSeq: 41 }).ok, false);
  assert.equal(decodeSessionLogAck(null).ok, false);
});

test('a room mode accepts both Classic spellings and null before selection', () => {
  assert.equal(decodeUsersUpdated({ ...usersUpdated, mode: 'streaming' }).ok, true);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, mode: 'lockstep' }).ok, true);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, mode: 'classic' }).ok, true);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, mode: null }).ok, true);
  assert.equal(decodeUsersUpdated({ ...usersUpdated, mode: 'turbo' }).ok, false);
  assert.deepEqual(GameMode.literals, ['rollback', 'classic', 'lockstep', 'streaming']);
});

test('serverEvents maps each server-authored event to its schema, relays left out', () => {
  assert.deepEqual(Object.keys(serverEvents).sort(), [
    'game-ended',
    'game-started',
    'match-return-go',
    'reconnect-token',
    'rom-sharing-updated',
    'room-closed',
    'upload-token',
    'users-updated',
  ]);
  assert.equal(serverEvents['users-updated'], UsersUpdated);
  assert.ok(!('webrtc-signal' in serverEvents));
});

test('RoomStatus keeps its two values for the lifecycle machine', () => {
  assert.deepEqual(RoomStatus.literals, ['lobby', 'playing']);
});

// ── client → server ─────────────────────────────────────────────────────────

test('open-room and join-room as play.js sends them decode', () => {
  const extra = { sessionid: 'ABC123', persistentId: 'pid-host', reconnectToken: '', player_name: 'Host' };
  const open = { extra: { ...extra, room_name: "Host's room", game_id: 'ssb64', fresh: true }, maxPlayers: 4 };
  assert.equal(decodeOpenRoomPayload(open).ok, true);
  assert.equal(decodeOpenRoomPayload({ ...open, password: null }).ok, true);
  assert.equal(decodeJoinRoomPayload({ extra: { ...extra, spectate: true }, password: 'hunter2' }).ok, true);
  assert.equal(decodeOpenRoomPayload({}).ok, true);
  assert.equal(decodeEndGamePayload({}).ok, true);
});

test("the server's bounds are the client's bounds", () => {
  assert.equal(decodeOpenRoomPayload({ maxPlayers: 5 }).ok, false);
  assert.equal(decodeOpenRoomPayload({ maxPlayers: 0 }).ok, false);
  assert.equal(decodeOpenRoomPayload({ maxPlayers: 2.5 }).ok, false);
  assert.equal(decodeOpenRoomPayload({ extra: { player_name: 'x'.repeat(33) } }).ok, false);
  assert.equal(decodeClaimSlotPayload({ slot: 3 }).ok, true);
  assert.equal(decodeClaimSlotPayload({ slot: null }).ok, true);
  assert.equal(decodeClaimSlotPayload({ slot: 4 }).ok, false);
  assert.equal(decodeClaimSlotPayload({ slot: -1 }).ok, false);
  assert.equal(decodeRomReadyPayload({ ready: true, hash: ROM_HASH, name: 'Smash.z64', size: 16777216 }).ok, true);
  assert.equal(decodeRomReadyPayload({ size: 512 * 1024 * 1024 + 1 }).ok, false);
  assert.equal(decodeStartGamePayload({ mode: 'turbo' }).ok, false);
  assert.equal(decodeStartGamePayload({ mode: 'streaming', resyncEnabled: false, romHash: null }).ok, true);
});

test('a host can start or pick any of the three modes, and nothing else', () => {
  // "lockstep" was once the old name of rollback; it is its own mode now.
  for (const mode of ['rollback', 'classic', 'lockstep', 'streaming']) {
    assert.equal(decodeStartGamePayload({ mode }).ok, true);
    assert.equal(decodeSetModePayload({ mode }).ok, true);
  }
  assert.equal(decodeStartGamePayload({ mode: 'turbo' }).ok, false);
  assert.equal(decodeSetModePayload({ mode: 'turbo' }).ok, false);
});

test('a name is measured in code points, as the server measures it', () => {
  assert.equal(decodeSetNamePayload({ name: '🎮'.repeat(24) }).ok, true);
  assert.equal(decodeSetNamePayload({ name: '🎮'.repeat(25) }).ok, false);
});

test('KNCore exposes the decoders to the plain-script pages', () => {
  assert.equal(KNCore.protocol.decodeUsersUpdated, decodeUsersUpdated);
  assert.equal(KNCore.protocol.decodeJoinRoomAck, decodeJoinRoomAck);
  assert.equal(KNCore.protocol.decodeGameStarted(gameStarted).ok, true);
});

test('room snapshots read old servers and decode a sticky match-scoped recovery warning', () => {
  assert.equal(decodeUsersUpdated(usersUpdated).ok, true);
  const live = { ...usersUpdated, status: 'playing', recoveryUnverifiedMatchId: MATCH_ID };
  const roster = decodeUsersUpdated(live);
  assert.equal(roster.ok, true);
  if (roster.ok) assert.equal(roster.value.recoveryUnverifiedMatchId, MATCH_ID);
  const ack = decodeJoinRoomAck({ ...joinAck, ...live, matchId: MATCH_ID });
  assert.equal(ack.ok, true);
  if (ack.ok) assert.equal(ack.value.recoveryUnverifiedMatchId, MATCH_ID);
  assert.equal(decodeUsersUpdated({ ...live, recoveryUnverifiedMatchId: true }).ok, false);
});
