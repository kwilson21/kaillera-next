import { MAX_PLAYERS } from '../../../shared/constants.ts';
import {
  MAX_SPECTATORS,
  type DeviceType,
  type GameMode,
  type InputType,
  type RoomView,
  type SeatView,
  type SpectatorView,
  type TrainingConsentStatus,
} from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import type * as T from './room-types.ts';

export { MAX_SPECTATORS };
export const PER_IP_SPECTATOR_CAP = 3;

// oxlint-disable-next-line no-control-regex -- intentionally stripping ASCII/C1 control and Unicode Bidi_Control (D17)
const BIDI_AND_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function normalizeName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.normalize('NFKC').replace(BIDI_AND_CONTROL_RE, '').trim().slice(0, 24);
  return clean.length > 0 ? clean : null;
}

const OK: T.LobbyOpResult = { ok: true, code: null, reason: null };
const fail = (code: string, reason: string): T.LobbyOpResult => ({ ok: false, code, reason });
const claimErr = (code: string, reason: string) => ({ ok: false, code, reason, changed: false, seat: null }) as const;
const releaseErr = (code: string, reason: string) => ({ ok: false, code, reason, changed: false }) as const;

const bump = (room: T.RoomLobbyState, nowMs?: number) => {
  if (nowMs !== undefined) room.lastActivityMs = nowMs;
  room.roomVersion += 1;
};

const EMPTY_SEAT = {
  pid: null,
  name: null,
  connected: false,
  connectionId: null,
  disconnectedAtMs: null,
  sfuOnlyPreferred: false,
  romReady: false,
  sealedAtFrame: null,
  deviceType: undefined,
  inputType: undefined,
  trainingConsent: undefined,
};

/** Construct 4 empty initial lobby seats. */
export function createInitialSeats(): T.SeatRecord[] {
  return Array.from({ length: MAX_PLAYERS }, (_, slot) => ({ slot, seatGeneration: 0, ...EMPTY_SEAT }));
}

/** Project internal `SeatRecord` onto wire `SeatView` without stripping optional profile badges. */
export function projectSeatView(s: T.SeatRecord): SeatView {
  const out: SeatView = {
    slot: s.slot,
    pid: s.pid,
    name: s.name,
    seatGeneration: s.seatGeneration,
    connected: s.connected,
    disconnectedAtMs: s.disconnectedAtMs,
    sfuOnlyPreferred: s.sfuOnlyPreferred,
    romReady: s.romReady,
    sealedAtFrame: s.sealedAtFrame,
  };
  if (s.deviceType !== undefined) out.deviceType = s.deviceType;
  if (s.inputType !== undefined) out.inputType = s.inputType;
  if (s.trainingConsent !== undefined) out.trainingConsent = s.trainingConsent;
  return out;
}

/** Monotonically versioned view pushed to LobbyDO (D5). */
export function projectRoomView(room: T.RoomLobbyState, spectators: SpectatorView[]): RoomView {
  const view: RoomView = {
    roomId: room.roomId,
    roomVersion: room.roomVersion,
    engineVersion: 'v2',
    mode: room.mode,
    listed: room.listed,
    hasPassword: room.hasPassword,
    captureAllowed: room.captureAllowed,
    roomOwnerId: room.roomOwnerId,
    matchHostSlot: room.matchHostSlot,
    attemptId: room.attemptId,
    delay: room.delay,
    gameId: room.gameId,
    romSha256: room.romSha256,
    romName: room.romName,
    romSize: room.romSize,
    romSharing: room.romSharing,
    sessionSaveHash: room.sessionSaveHash,
    seats: room.seats.map(projectSeatView),
    sfuProvider: room.sfuProvider ?? 'cloudflare-realtime',
    spectatorCount: spectators.length,
    spectators,
    state: room.state,
  };
  if (room.attemptSlots !== null) view.attemptSlots = [...room.attemptSlots];
  if (
    room.attemptContributorWithdrawn ||
    room.seats.some((s) => s.pid !== null && s.trainingConsent === 'withdrawn') ||
    Array.from(room.attemptContributors.values()).some((c) => c === 'withdrawn')
  ) {
    view.anyContributorWithdrawn = true;
  }
  return view;
}

export function setSeatProfile(
  room: T.RoomLobbyState,
  pid: string,
  deviceType: DeviceType | undefined,
  inputType: InputType | undefined,
  nowMs: number,
): T.SeatProfileResult {
  if (room.state === 'closed') return { ...fail('INVALID_STATE', 'Room is closed'), changed: false };
  const seat = room.seats.find((s) => s.pid === pid);
  if (!seat) return { ...fail('UNAUTHORIZED', 'Seated player required'), changed: false };
  let changed = false;
  if (deviceType !== undefined && seat.deviceType !== deviceType) {
    seat.deviceType = deviceType;
    changed = true;
  }
  if (inputType !== undefined && seat.inputType !== inputType) {
    seat.inputType = inputType;
    changed = true;
  }
  if (changed) bump(room, nowMs);
  return { ...OK, changed };
}

export function setTrainingConsent(
  room: T.RoomLobbyState,
  pid: string,
  consent: TrainingConsentStatus,
  nowMs: number,
): T.SeatProfileResult {
  if (room.state === 'closed') return { ...fail('INVALID_STATE', 'Room is closed'), changed: false };
  const seat = room.seats.find((s) => s.pid === pid);
  if (!seat) return { ...fail('UNAUTHORIZED', 'Seated player required'), changed: false };
  const prevLatched = room.attemptContributorWithdrawn;
  const changed = seat.trainingConsent !== consent;
  seat.trainingConsent = consent;
  if (room.attemptId > 0 && (room.state === 'playing' || room.attemptContributors.has(pid))) {
    room.attemptContributors.set(pid, consent);
    if (consent === 'withdrawn') room.attemptContributorWithdrawn = true;
  }
  if (changed || room.attemptContributorWithdrawn !== prevLatched) {
    bump(room, nowMs);
    return { ...OK, changed: true };
  }
  return { ...OK, changed: false };
}

/** Clear a lobby seat and reassign roomOwnerId/matchHostSlot to the lowest connected seat, or null. */
export function vacateLobbySeat(room: T.RoomLobbyState, slot: number): void {
  const seat = room.seats[slot]!;
  const expiredPid = seat.pid;
  Object.assign(seat, EMPTY_SEAT);
  if (expiredPid !== null && room.roomOwnerId === expiredPid) {
    room.roomOwnerId = room.seats.find((s) => s.pid !== null && s.connected)?.pid ?? null;
    room.ownerDisconnectedAtMs = null;
  }
  if (room.matchHostSlot === slot)
    room.matchHostSlot = room.seats.find((s) => s.pid !== null && s.connected)?.slot ?? null;
  room.roomVersion += 1;
}

/** Evict seats whose occupying player was kicked or banned mid-match once returning to the lobby. */
export function clearModeratedSeats(room: T.RoomLobbyState): void {
  for (const s of room.seats) {
    if (s.pid !== null && !s.connected && (room.bannedPids.has(s.pid) || room.moderatedInPlayPids.has(s.pid))) {
      vacateLobbySeat(room, s.slot);
    }
  }
  room.moderatedInPlayPids.clear();
}

export function setRomReady(
  room: T.RoomLobbyState,
  pid: string,
  ready: boolean,
  romMeta?: T.RomMetaInput,
  nowMs?: number,
): T.LobbyOpResult {
  if (room.state !== 'lobby') return fail('INVALID_STATE', 'ROM readiness can only change in the lobby');
  const seat = room.seats.find((s) => s.pid === pid);
  if (!seat) return fail('UNAUTHORIZED', 'Seated player required');

  if (pid === room.roomOwnerId) {
    if (ready && romMeta?.sha256) {
      if (room.romSha256 !== romMeta.sha256 || (romMeta.size !== undefined && room.romSize !== romMeta.size)) {
        for (const s of room.seats) if (s.pid !== pid) s.romReady = false;
      }
      Object.assign(room, {
        romSha256: romMeta.sha256,
        romName: romMeta.name ?? null,
        romSize: romMeta.size ?? null,
        gameId: findKnownRom(romMeta.sha256)?.gameId ?? null,
      });
    } else if (!ready) {
      Object.assign(room, { romSha256: null, romName: null, romSize: null, gameId: null });
      for (const s of room.seats) s.romReady = false;
    }
    seat.romReady = ready;
  } else if (ready) {
    if (!romMeta?.sha256 || (room.romSha256 !== null && romMeta.sha256 !== room.romSha256)) {
      return fail('ROM_MISMATCH', 'Guest ROM SHA-256 does not match host ROM');
    }
    if (room.romSize !== null && romMeta.size !== undefined && romMeta.size !== null && romMeta.size !== room.romSize) {
      return fail('ROM_MISMATCH', 'Guest ROM size does not match host ROM');
    }
    seat.romReady = true;
  } else {
    seat.romReady = false;
  }
  bump(room, nowMs);
  return OK;
}

export function setPlayerName(room: T.RoomLobbyState, pid: string, cleanName: string, nowMs?: number): T.LobbyOpResult {
  if (room.state === 'closed') return fail('INVALID_STATE', 'Room is closed');
  const normalized = normalizeName(cleanName);
  if (!normalized) return fail('BAD_MESSAGE', 'Player name cannot be empty');
  const seat = room.seats.find((s) => s.pid === pid);
  if (seat) {
    seat.name = normalized;
    bump(room, nowMs);
    return OK;
  }
  const spec = room.spectators.get(pid);
  if (spec) {
    spec.name = normalized;
    bump(room, nowMs);
    return OK;
  }
  return fail('UNAUTHORIZED', 'Room member required');
}

export function updateRoomSettings(
  room: T.RoomLobbyState,
  requesterPid: string,
  patch: T.RoomSettingsPatch,
  nowMs?: number,
): T.LobbyOpResult {
  if (room.roomOwnerId !== requesterPid) return fail('UNAUTHORIZED', 'Only roomOwnerId can update room settings');
  if (room.state !== 'lobby') return fail('INVALID_STATE', 'Room settings can only be updated in the lobby');
  if (patch.romSharing === true && !room.romSharingAllowed) {
    return fail('FORBIDDEN', 'ROM sharing is disabled in this environment');
  }
  if (patch.mode !== undefined) room.mode = patch.mode;
  if (patch.password !== undefined) {
    room.hasPassword = typeof patch.password === 'string' && patch.password.length > 0;
  }
  if (patch.listed !== undefined) room.listed = patch.listed;
  if (patch.captureAllowed !== undefined) room.captureAllowed = patch.captureAllowed;
  if (patch.romSharing !== undefined) room.romSharing = patch.romSharing;
  if (room.hasPassword) Object.assign(room, { listed: false, captureAllowed: false });
  if (!room.romSharingAllowed || room.mode === 'streaming') room.romSharing = false;
  bump(room, nowMs);
  return OK;
}

export function claimSlot(
  room: T.RoomLobbyState,
  pid: string,
  cleanName: string | null,
  slot: number,
  connectionId: string,
  sfuOnlyPreferred: boolean,
  nowMs: number,
): T.ClaimSlotResult {
  if (room.state === 'closed') return claimErr('INVALID_STATE', 'Room is closed');
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_PLAYERS) return claimErr('INVALID_SLOT', 'Invalid slot');
  const cur = room.seats.find((s) => s.pid === pid);
  if (cur && cur.connectionId !== connectionId) return claimErr('UNAUTHORIZED', 'Seat belongs to another connection');
  if (cur && cur.slot === slot) return { ok: true, code: null, reason: null, changed: false, seat: cur };
  if (room.state !== 'lobby') return claimErr('INVALID_STATE', 'Slots can only be claimed in the lobby');
  const target = room.seats[slot];
  if (!target || target.pid !== null) return claimErr('SLOT_OCCUPIED', 'Slot is already occupied');

  const specName = !cur ? (room.spectators.get(pid)?.name ?? null) : null;
  const name = cur?.name ?? normalizeName(cleanName) ?? specName;
  const sfu = cur ? cur.sfuOnlyPreferred : sfuOnlyPreferred;
  const prevDevice = cur?.deviceType;
  const prevInput = cur?.inputType;
  const prevConsent = cur?.trainingConsent;
  if (cur) {
    const oldSlot = cur.slot;
    Object.assign(cur, EMPTY_SEAT);
    if (room.matchHostSlot === oldSlot) room.matchHostSlot = slot;
  } else {
    room.spectators.delete(pid);
  }
  Object.assign(target, {
    ...EMPTY_SEAT,
    pid,
    name,
    seatGeneration: target.seatGeneration + 1,
    connectionId,
    connected: true,
    sfuOnlyPreferred: sfu,
  });
  if (prevDevice !== undefined) target.deviceType = prevDevice;
  if (prevInput !== undefined) target.inputType = prevInput;
  if (prevConsent !== undefined) target.trainingConsent = prevConsent;
  if (room.roomOwnerId === null) {
    room.roomOwnerId = pid;
    room.ownerDisconnectedAtMs = null;
  }
  if (room.matchHostSlot === null) room.matchHostSlot = slot;
  bump(room, nowMs);
  return { ok: true, code: null, reason: null, changed: true, seat: target };
}

function normalizeSpectatorIp(clientIp: string | undefined): string | undefined {
  return clientIp && clientIp !== 'unknown' ? clientIp : undefined;
}

function isSpectatorIpCapped(room: T.RoomLobbyState, pid: string, clientIp: string | undefined): boolean {
  const normalized = normalizeSpectatorIp(clientIp);
  if (!normalized) return false;
  let sameIpCount = 0;
  for (const spec of room.spectators.values()) {
    if (spec.pid !== pid && spec.clientIp === normalized) sameIpCount += 1;
  }
  return sameIpCount >= PER_IP_SPECTATOR_CAP;
}

export function releaseSlot(
  room: T.RoomLobbyState,
  pid: string,
  connectionId: string,
  nowMs: number,
  clientIp?: string,
): T.ReleaseSlotResult {
  if (room.state !== 'lobby') return releaseErr('INVALID_STATE', 'Seats can only be released in the lobby');
  const cur = room.seats.find((s) => s.pid === pid);
  if (cur && cur.connectionId !== connectionId) return releaseErr('UNAUTHORIZED', 'Seat belongs to another connection');
  if (!cur) {
    if (room.spectators.has(pid)) return { ok: true, code: null, reason: null, changed: false };
    return releaseErr('UNAUTHORIZED', 'Room member required');
  }
  if (!room.spectators.has(pid) && room.spectators.size >= MAX_SPECTATORS) {
    return releaseErr('spectator_capacity_reached', `Room spectator capacity (${MAX_SPECTATORS}) reached`);
  }
  if (isSpectatorIpCapped(room, pid, clientIp)) {
    return releaseErr('SPECTATOR_IP_CAP', `Too many spectators from this IP (max ${PER_IP_SPECTATOR_CAP})`);
  }
  const curName = cur.name;
  vacateLobbySeat(room, cur.slot);
  room.spectators.set(pid, { pid, name: curName, connectionId, clientIp: normalizeSpectatorIp(clientIp) });
  room.lastActivityMs = nowMs;
  return { ok: true, code: null, reason: null, changed: true };
}

export function joinSpectator(
  room: T.RoomLobbyState,
  pid: string,
  connectionId: string,
  nowMs: number,
  name: string | null = null,
  clientIp?: string,
): T.JoinSpectatorResult {
  if (room.state === 'closed') return fail('JOIN_REJECTED', 'Room is closed');
  if (room.seats.some((s) => s.pid === pid)) return fail('JOIN_REJECTED', 'PID belongs to an active player seat');
  if (!room.spectators.has(pid) && room.spectators.size >= MAX_SPECTATORS) {
    return fail('spectator_capacity_reached', `Room spectator capacity (${MAX_SPECTATORS}) reached`);
  }
  if (isSpectatorIpCapped(room, pid, clientIp)) {
    return fail('SPECTATOR_IP_CAP', `Too many spectators from this IP (max ${PER_IP_SPECTATOR_CAP})`);
  }
  room.spectators.set(pid, { pid, name: normalizeName(name), connectionId, clientIp: normalizeSpectatorIp(clientIp) });
  bump(room, nowMs);
  return OK;
}

export function validateStartAttempt(
  room: T.RoomLobbyState,
  requesterPid: string,
  mode: GameMode,
  delay: number,
  romSha256: string,
  maxDelay: number,
): T.StartAttemptResult {
  if (room.state === 'closed') return { ok: false, attemptId: room.attemptId, reason: 'Room is closed' };
  if (room.state !== 'lobby')
    return { ok: false, attemptId: room.attemptId, reason: 'Attempt already in progress; end current attempt first' };
  if (room.roomOwnerId !== requesterPid)
    return { ok: false, attemptId: room.attemptId, reason: 'Only roomOwnerId can start an attempt' };
  if (!Number.isInteger(delay) || delay < 0 || delay > maxDelay)
    return { ok: false, attemptId: room.attemptId, reason: `Invalid delay ${delay}` };
  const occupied = room.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  if (occupied.length === 0) return { ok: false, attemptId: room.attemptId, reason: 'No connected players' };
  if (occupied.length === 1 && delay !== 0)
    return { ok: false, attemptId: room.attemptId, reason: 'Solo attempt delay must be 0' };
  if (occupied.length > 1 && delay < 1)
    return { ok: false, attemptId: room.attemptId, reason: 'Multiplayer delay must be >= 1' };
  if (room.romSha256 !== null && room.romSha256 !== romSha256)
    return { ok: false, attemptId: room.attemptId, reason: 'Attempt ROM hash does not match lobby ROM' };
  const ownerSeat = room.seats.find((s) => s.pid === room.roomOwnerId);
  if (mode === 'streaming' || room.romSharing) {
    if (!ownerSeat?.romReady)
      return { ok: false, attemptId: room.attemptId, reason: 'Host must load a ROM before starting' };
  } else if (occupied.some((s) => !s.romReady)) {
    return { ok: false, attemptId: room.attemptId, reason: 'All connected players must have a ready ROM' };
  }
  return { ok: true, attemptId: room.attemptId, reason: null };
}

export function validateReconnectClaims(
  room: T.RoomLobbyState,
  pid: string,
  seatGeneration: number,
  attemptId: number,
): number | null {
  if (room.state === 'closed') return null;
  if (room.state === 'playing' && attemptId !== 0 && attemptId !== room.attemptId) return null;
  const seat = room.seats.find(
    (s) =>
      s.pid === pid && s.seatGeneration === seatGeneration && s.sealedAtFrame === null && !room.activeSeals.has(s.slot),
  );
  return seat ? seat.slot : null;
}
