import type {
  ClientWsMessage,
  DeviceType,
  InputType,
  RoomView,
  TrainingConsentStatus,
} from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { hashRoomPassword, verifyRoomPassword } from '../auth/password.ts';
import { issueReconnectToken, issueSpectatorSfuToken, verifySpectatorSfuToken } from '../auth/tokens.ts';
import { moderateRoomMember } from '../domain/room-moderation.ts';
import type { RoomDomain, SeatRecord } from '../domain/room-state.ts';
import {
  buildJoinedOutcome,
  buildRoomViewOutcome,
  collectUnbroadcastedSealRequests,
  validateJoinReconnectToken,
} from './room-do-http.ts';
import type { RoomBroadcastEvent, RoomSocketAttachment, RoomWsOutcome } from './room-do-storage.ts';

export interface PlayerProfile {
  readonly name: string;
  readonly sfuOnlyPreferred: boolean;
  readonly deviceType?: DeviceType | undefined;
  readonly inputType?: InputType | undefined;
  readonly trainingConsent?: TrainingConsentStatus | undefined;
}

export interface LobbyWsContext {
  readonly room: RoomDomain;
  readonly connectionId: string;
  readonly attachment: RoomSocketAttachment | undefined;
  readonly nowMs: number;
  readonly wakeBroadcasts: readonly RoomBroadcastEvent[];
  readonly tokenSigningSecret: string;
  readonly reconnectTokenTtlSec: number;
  readonly passwordHash: string | null;
  readonly passwordSalt: string | null;
  readonly viewOf: (room: RoomDomain) => RoomView;
  readonly setAttachment: (att: RoomSocketAttachment) => void;
  readonly setGameTitle: (title: string) => void;
  readonly getPlayerProfile: (pid: string) => PlayerProfile | undefined;
  readonly setPlayerProfile: (pid: string, profile: PlayerProfile) => void;
  readonly setRoomPassword?: (hash: string | null, salt: string | null) => void;
  readonly bumpPasswordEpoch?: () => number;
  readonly getPasswordEpoch?: () => number;
  readonly attachments?: Map<string, RoomSocketAttachment>;
  readonly activeSealBroadcasted?: Set<string>;
  readonly pruneSfu: () => void;
  readonly commitAndPublish: (nowMs: number, forceRepublish: boolean) => Promise<void>;
}

export function upsertPlayerProfile(
  profiles: Map<string, PlayerProfile>,
  room: RoomDomain,
  pid: string,
  profile: PlayerProfile,
): void {
  if (!profiles.has(pid) && profiles.size >= 32) {
    for (const k of profiles.keys()) {
      if (!room.spectators.has(k) && !room.seats.some((s) => s.pid === k)) profiles.delete(k);
    }
  }
  profiles.set(pid, profile);
}

export type LobbyClientWsMessage = Extract<
  ClientWsMessage,
  {
    readonly type:
      | 'rom-ready'
      | 'set-name'
      | 'set-input-type'
      | 'set-training-consent'
      | 'update-room-settings'
      | 'kick'
      | 'ban'
      | 'claim-slot'
      | 'release-slot';
  }
>;

const LOBBY_MSG_TYPES = new Set([
  'rom-ready',
  'set-name',
  'set-input-type',
  'set-training-consent',
  'update-room-settings',
  'kick',
  'ban',
  'claim-slot',
  'release-slot',
]);

export function isLobbyClientWsMessage(msg: ClientWsMessage): msg is LobbyClientWsMessage {
  return LOBBY_MSG_TYPES.has(msg.type);
}

export function restoreLobbySocketAttachment(
  room: RoomDomain | null,
  playerProfiles: Map<string, PlayerProfile>,
  att: RoomSocketAttachment,
): void {
  if (!room || !att.joined || room.bannedPids.has(att.pid)) return;
  if (att.playerName) {
    const prev = playerProfiles.get(att.pid);
    playerProfiles.set(att.pid, {
      name: att.playerName,
      sfuOnlyPreferred: Boolean(att.sfuOnlyPreferred),
      deviceType: att.deviceType ?? prev?.deviceType,
      inputType: att.inputType ?? prev?.inputType,
      trainingConsent: att.trainingConsent ?? prev?.trainingConsent,
    });
  }
  if (att.role === 'player' && att.slot !== null) {
    const seat = room.seats[att.slot];
    if (seat && seat.pid === att.pid && seat.seatGeneration === att.seatGeneration && seat.connected) {
      seat.connectionId = att.connectionId;
      if (att.deviceType !== undefined && seat.deviceType === undefined) seat.deviceType = att.deviceType;
      if (att.inputType !== undefined && seat.inputType === undefined) seat.inputType = att.inputType;
      if (att.trainingConsent !== undefined && seat.trainingConsent === undefined) {
        seat.trainingConsent = att.trainingConsent;
      }
    }
  } else if (att.role === 'spectator' && att.pid) {
    const name = sanitizeUserText(att.playerName ?? '', 24) || room.spectators.get(att.pid)?.name || null;
    const prevIp = room.spectators.get(att.pid)?.clientIp;
    room.spectators.set(att.pid, {
      pid: att.pid,
      name,
      connectionId: att.connectionId,
      clientIp: att.clientIp ?? prevIp,
    });
  }
}

const PW_WIN_MS = 300_000;
type PwAttempt = { fails: number; inflight: number; winMs: number; lockMs: number };
const PW_FAILS = new WeakMap<RoomDomain, Map<string, PwAttempt>>();
async function verifyJoinPassword(ctx: LobbyWsContext, key: string, pw?: string): Promise<RoomWsOutcome | null> {
  const { room, nowMs, passwordHash: h, passwordSalt: s } = ctx;
  let map = PW_FAILS.get(room);
  const cur = map?.get(key);
  const inWin = cur !== undefined && nowMs - cur.winMs < PW_WIN_MS;
  const fails = cur && inWin ? cur.fails : 0;
  const put = (m: Map<string, PwAttempt>, v: PwAttempt) => (m.delete(key), m.set(key, v));
  if ((cur && nowMs < cur.lockMs) || fails + (cur?.inflight ?? 0) >= 5) {
    if (map && cur) put(map, cur);
    return wsErr('RATE_LIMITED', 'Too many failed password attempts; try again later', ctx.wakeBroadcasts);
  }
  if (!map) PW_FAILS.set(room, (map = new Map()));
  if (!cur && map.size >= 256) {
    for (const [k, v] of map) if (!v.inflight && nowMs >= v.lockMs && nowMs - v.winMs >= PW_WIN_MS) map.delete(k);
    if (map.size >= 256) for (const [k, v] of map) if (!v.inflight && nowMs >= v.lockMs && map.delete(k)) break;
    if (map.size >= 256) for (const [k, v] of map) if (!v.inflight && map.delete(k)) break;
  }
  const rec = { fails, inflight: (cur?.inflight ?? 0) + 1, winMs: cur && inWin ? cur.winMs : nowMs, lockMs: 0 };
  put(map, rec);
  let ok = false;
  try {
    if (h && s && pw) ok = await verifyRoomPassword(pw, h, s);
  } finally {
    const c = map.get(key) ?? rec;
    const inflight = Math.max(0, c.inflight - 1);
    const w = ok || nowMs - c.winMs < PW_WIN_MS;
    const f = ok ? 0 : (w ? c.fails : 0) + 1;
    if (ok && !inflight) map.delete(key);
    else put(map, { fails: f, inflight, winMs: w ? c.winMs : nowMs, lockMs: f >= 5 ? nowMs + PW_WIN_MS : 0 });
  }
  return ok ? null : wsErr('INVALID_PASSWORD', 'Room password required or incorrect', ctx.wakeBroadcasts);
}

const mintSpecToken = (ctx: LobbyWsContext, pid: string) =>
  issueSpectatorSfuToken(
    {
      kind: 'spectator-sfu',
      roomId: ctx.room.roomId,
      pid,
      attemptId: 0,
      exp: Math.floor(ctx.nowMs / 1000) + ctx.reconnectTokenTtlSec,
    },
    ctx.tokenSigningSecret,
  );

type SpecAtt = Pick<
  RoomSocketAttachment,
  'playerName' | 'sfuOnlyPreferred' | 'deviceType' | 'inputType' | 'trainingConsent' | 'clientIp'
>;
const specAtt = (connectionId: string, pid: string, extra: SpecAtt): RoomSocketAttachment => ({
  connectionId,
  pid,
  role: 'spectator',
  slot: null,
  seatGeneration: 0,
  joined: true,
  ...extra,
});

function profileOf(ctx: LobbyWsContext, att: RoomSocketAttachment, patch: Partial<PlayerProfile> = {}) {
  const s = att.slot !== null ? ctx.room.seats[att.slot] : undefined;
  const p = ctx.getPlayerProfile(att.pid);
  const name = patch.name ?? s?.name ?? p?.name ?? att.playerName;
  const sfuOnlyPreferred =
    patch.sfuOnlyPreferred ?? s?.sfuOnlyPreferred ?? p?.sfuOnlyPreferred ?? att.sfuOnlyPreferred ?? false;
  return {
    name: name ?? 'Player',
    hasName: name !== undefined,
    sfuOnlyPreferred,
    deviceType: patch.deviceType ?? s?.deviceType ?? p?.deviceType,
    inputType: patch.inputType ?? s?.inputType ?? p?.inputType,
    trainingConsent: patch.trainingConsent ?? s?.trainingConsent ?? p?.trainingConsent ?? att.trainingConsent,
  };
}
function saveProfile(ctx: LobbyWsContext, att: RoomSocketAttachment, patch: Partial<PlayerProfile> = {}) {
  const { hasName: _, ...next } = profileOf(ctx, att, patch);
  return (ctx.setPlayerProfile(att.pid, next), next);
}

const wsErr = (code: string, message: string, broadcasts: readonly RoomBroadcastEvent[]): RoomWsOutcome =>
  ({ ok: false, error: message, reply: { type: 'error', code, message }, broadcasts }) as const;

async function commitView(ctx: LobbyWsContext): Promise<RoomWsOutcome> {
  await ctx.commitAndPublish(ctx.nowMs, false);
  return buildRoomViewOutcome(ctx.viewOf(ctx.room), ctx.wakeBroadcasts);
}

async function finalizePlayerJoin(ctx: LobbyWsContext, pid: string, seat: SeatRecord): Promise<RoomWsOutcome> {
  const { room, connectionId, nowMs, wakeBroadcasts } = ctx;
  const { slot, seatGeneration } = seat;
  const profile = ctx.getPlayerProfile(pid);
  ctx.setAttachment({
    connectionId,
    pid,
    role: 'player',
    slot,
    seatGeneration,
    joined: true,
    playerName: seat.name ?? profile?.name ?? 'Player',
    sfuOnlyPreferred: seat.sfuOnlyPreferred,
    deviceType: seat.deviceType ?? profile?.deviceType,
    inputType: seat.inputType ?? profile?.inputType,
    trainingConsent: seat.trainingConsent ?? profile?.trainingConsent,
    clientIp: ctx.attachment?.clientIp,
  });
  const exp = Math.floor(nowMs / 1000) + ctx.reconnectTokenTtlSec;
  const token = await issueReconnectToken(
    {
      kind: 'reconnect',
      roomId: room.roomId,
      pid,
      seatGeneration,
      attemptId: room.state === 'playing' ? room.attemptId : 0,
      exp,
    },
    ctx.tokenSigningSecret,
  );
  await ctx.commitAndPublish(nowMs, false);
  return buildJoinedOutcome(ctx.viewOf(room), wakeBroadcasts, 'player', slot, seatGeneration, token);
}

export async function handleJoinWsMessage(
  ctx: LobbyWsContext,
  msg: Extract<ClientWsMessage, { readonly type: 'join' }>,
): Promise<RoomWsOutcome> {
  const { room, connectionId, attachment, nowMs, wakeBroadcasts } = ctx;
  if (attachment?.joined)
    return wsErr('already_joined', 'WebSocket connection has already joined this room', wakeBroadcasts);
  if (room.bannedPids.has(msg.pid)) return wsErr('BANNED', 'You have been banned from this room', wakeBroadcasts);
  if (room.hasPassword) {
    const validReconnect =
      msg.role === 'player' && msg.reconnectToken !== undefined
        ? (await validateJoinReconnectToken(room, msg.pid, msg.reconnectToken, ctx.tokenSigningSecret, nowMs)).ok
        : false;
    const pwErr =
      !validReconnect && (await verifyJoinPassword(ctx, attachment?.clientIp || connectionId, msg.password));
    if (pwErr) return pwErr;
  }
  if (msg.role === 'spectator' && room.spectators.has(msg.pid)) {
    const claims = msg.spectatorToken
      ? await verifySpectatorSfuToken(msg.spectatorToken, ctx.tokenSigningSecret, Math.floor(nowMs / 1000))
      : null;
    if (!claims || claims.roomId !== room.roomId || claims.pid !== msg.pid) {
      const code = msg.spectatorToken ? 'INVALID_SPECTATOR_TOKEN' : 'spectator_token_required';
      return wsErr(code, 'Valid spectator token required to rejoin an active spectator PID', wakeBroadcasts);
    }
  }
  const cleanName = sanitizeUserText(msg.name, 24) || 'Player';
  const prev = ctx.getPlayerProfile(msg.pid);
  const deviceType = msg.deviceType ?? prev?.deviceType;
  const inputType = msg.inputType ?? prev?.inputType;
  const trainingConsent = msg.trainingConsent ?? prev?.trainingConsent;
  ctx.setPlayerProfile(msg.pid, {
    name: cleanName,
    sfuOnlyPreferred: msg.sfuOnlyPreferred,
    deviceType,
    inputType,
    trainingConsent,
  });

  if (msg.role === 'spectator') {
    const specName = sanitizeUserText(msg.name ?? '', 24) || null;
    const specJoin = room.joinSpectator(msg.pid, connectionId, nowMs, specName, attachment?.clientIp);
    if (!specJoin.ok)
      return wsErr(specJoin.code ?? 'JOIN_REJECTED', specJoin.reason ?? 'Join rejected', wakeBroadcasts);
    ctx.setAttachment(
      specAtt(connectionId, msg.pid, {
        playerName: specName ?? undefined,
        sfuOnlyPreferred: msg.sfuOnlyPreferred,
        deviceType,
        inputType,
        trainingConsent,
        clientIp: attachment?.clientIp,
      }),
    );
    const spectatorToken = await mintSpecToken(ctx, msg.pid);
    await ctx.commitAndPublish(nowMs, false);
    return buildJoinedOutcome(ctx.viewOf(room), wakeBroadcasts, 'spectator', null, 0, null, spectatorToken);
  }

  const tokenCheck = await validateJoinReconnectToken(room, msg.pid, msg.reconnectToken, ctx.tokenSigningSecret, nowMs);
  if (!tokenCheck.ok) return wsErr(tokenCheck.code, tokenCheck.message, wakeBroadcasts);
  const joined = room.joinPlayer(msg.pid, cleanName, connectionId, msg.sfuOnlyPreferred, nowMs);
  if (!joined.ok || !joined.seat) return wsErr('JOIN_REJECTED', joined.reason ?? 'Join rejected', wakeBroadcasts);
  if (deviceType !== undefined || inputType !== undefined) {
    room.setSeatProfile(msg.pid, deviceType, inputType, nowMs);
  }
  if (msg.trainingConsent !== undefined) {
    room.setTrainingConsent(msg.pid, msg.trainingConsent, nowMs);
  } else if (trainingConsent !== undefined && joined.seat.trainingConsent === undefined) {
    room.setTrainingConsent(msg.pid, trainingConsent, nowMs);
  }
  return finalizePlayerJoin(ctx, msg.pid, joined.seat);
}

export async function handleLobbyWsMessage(ctx: LobbyWsContext, msg: LobbyClientWsMessage): Promise<RoomWsOutcome> {
  const { room, connectionId, attachment: att, nowMs, wakeBroadcasts } = ctx;
  if (!att?.joined) return wsErr('UNAUTHORIZED', 'Room join required', wakeBroadcasts);
  const seated = att.role === 'player' && att.slot !== null;

  if (msg.type === 'rom-ready') {
    if (!seated) return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
    const cleanName = msg.name !== undefined && msg.name !== null ? sanitizeUserText(msg.name, 128) || null : null;
    const isOwner = att.pid === room.roomOwnerId;
    const meta = { sha256: msg.sha256 ?? null, name: cleanName, size: msg.size ?? null };
    const res = room.setRomReady(att.pid, msg.ready, meta, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'ROM_READY_REJECTED', res.reason ?? 'ROM ready rejected', wakeBroadcasts);
    if (isOwner && (!msg.ready || msg.sha256)) {
      const known = msg.ready && msg.sha256 ? findKnownRom(msg.sha256) : null;
      ctx.setGameTitle(known?.game ?? (msg.ready && cleanName ? sanitizeUserText(cleanName, 64) : ''));
    }
    return commitView(ctx);
  }

  if (msg.type === 'set-name') {
    const cleanName = sanitizeUserText(msg.name, 24);
    if (!cleanName) return wsErr('BAD_MESSAGE', 'Player name cannot be empty', wakeBroadcasts);
    const res = room.setPlayerName(att.pid, cleanName, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'SET_NAME_REJECTED', res.reason ?? 'Set name rejected', wakeBroadcasts);
    const { sfuOnlyPreferred, trainingConsent } = saveProfile(ctx, att, { name: cleanName });
    ctx.setAttachment({ ...att, playerName: cleanName, sfuOnlyPreferred, trainingConsent });
    return commitView(ctx);
  }

  if (msg.type === 'set-input-type') {
    if (!seated) return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
    const res = room.setSeatProfile(att.pid, undefined, msg.inputType, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'SET_INPUT_TYPE_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    const { trainingConsent } = saveProfile(ctx, att, { inputType: msg.inputType });
    ctx.setAttachment({ ...att, inputType: msg.inputType, trainingConsent });
    return res.changed ? commitView(ctx) : buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
  }

  if (msg.type === 'set-training-consent') {
    if (!seated) return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
    const res = room.setTrainingConsent(att.pid, msg.consent, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'SET_TRAINING_CONSENT_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    saveProfile(ctx, att, { trainingConsent: msg.consent });
    ctx.setAttachment({ ...att, trainingConsent: msg.consent });
    return res.changed ? commitView(ctx) : buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
  }

  if (msg.type === 'update-room-settings') {
    if (att.role !== 'player') return wsErr('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
    if (att.pid !== room.roomOwnerId) {
      return wsErr('UNAUTHORIZED', 'Only roomOwnerId can update room settings', wakeBroadcasts);
    }
    if (room.state !== 'lobby')
      return wsErr('INVALID_STATE', 'Room settings can only be updated in the lobby', wakeBroadcasts);
    let pwEpoch: number | undefined;
    let digest: { readonly hashHex: string; readonly saltHex: string } | null | undefined;
    if (msg.password !== undefined) {
      pwEpoch = ctx.bumpPasswordEpoch?.();
      if (typeof msg.password === 'string' && msg.password.length > 0) {
        digest = await hashRoomPassword(msg.password);
        if (pwEpoch !== undefined && ctx.getPasswordEpoch && ctx.getPasswordEpoch() !== pwEpoch) {
          return wsErr('SUPERSEDED', 'Superseded by a newer password update', wakeBroadcasts);
        }
      } else {
        digest = null;
      }
    }
    const res = room.updateRoomSettings(att.pid, msg, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'UPDATE_SETTINGS_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    if (digest !== undefined) {
      if (digest) ctx.setRoomPassword?.(digest.hashHex, digest.saltHex);
      else ctx.setRoomPassword?.(null, null);
    }
    return commitView(ctx);
  }

  if (msg.type === 'kick' || msg.type === 'ban') {
    if (att.role !== 'player') return wsErr('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
    const mod = moderateRoomMember(room, att.pid, msg.targetPid, msg.type, nowMs);
    if (!mod.ok) return wsErr(mod.code ?? 'MODERATION_REJECTED', mod.reason ?? 'Rejected', wakeBroadcasts);
    const evictedIds = new Set(mod.evictedConnectionIds);
    if (ctx.attachments) {
      for (const [cid, candidate] of ctx.attachments.entries()) {
        if (candidate.joined && candidate.pid === msg.targetPid) evictedIds.add(cid);
      }
    }
    const targetConnectionIds = Array.from(evictedIds);
    for (const cid of targetConnectionIds) ctx.attachments?.delete(cid);
    ctx.pruneSfu();
    const sealRequests =
      mod.departedInPlay && ctx.activeSealBroadcasted
        ? collectUnbroadcastedSealRequests(room, ctx.activeSealBroadcasted)
        : [];
    await ctx.commitAndPublish(nowMs, false);
    const view = ctx.viewOf(room);
    const code = msg.type === 'ban' ? 'BANNED' : 'KICKED';
    const closeCode = msg.type === 'ban' ? 4004 : 4003;
    const message = msg.type === 'ban' ? 'You have been banned from this room' : 'You have been kicked from this room';
    const unicasts = targetConnectionIds.map((cid) => ({
      connectionId: cid,
      payload: { type: 'error' as const, code, message },
    }));
    const closeConnections = targetConnectionIds.map((cid) => ({
      connectionId: cid,
      code: closeCode,
      reason: message,
    }));
    return {
      ok: true,
      error: null,
      reply: { type: 'room-view', view },
      broadcasts: [...wakeBroadcasts, ...sealRequests, { type: 'room-view', view }],
      unicasts,
      closeConnections,
    };
  }

  if (msg.type === 'claim-slot') {
    if (att.role !== 'player' && room.seats.some((s) => s.pid === att.pid)) {
      return wsErr('UNAUTHORIZED', 'Seat belongs to another connection', wakeBroadcasts);
    }
    const profile = ctx.getPlayerProfile(att.pid);
    const cur = seated && att.slot !== null ? room.seats[att.slot] : undefined;
    const specName = !cur ? (room.spectators.get(att.pid)?.name ?? null) : null;
    const sfu = cur ? cur.sfuOnlyPreferred : (profile?.sfuOnlyPreferred ?? att.sfuOnlyPreferred ?? false);
    const deviceType = cur?.deviceType ?? profile?.deviceType;
    const inputType = cur?.inputType ?? profile?.inputType;
    const prevConsent = cur?.trainingConsent ?? profile?.trainingConsent ?? att.trainingConsent;
    const res = room.claimSlot(
      att.pid,
      cur?.name ?? specName ?? profile?.name ?? 'Player',
      msg.slot,
      connectionId,
      sfu,
      nowMs,
    );
    if (!res.ok || !res.seat) return wsErr(res.code ?? 'CLAIM_SLOT_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    if (deviceType !== undefined || inputType !== undefined) {
      room.setSeatProfile(att.pid, deviceType, inputType, nowMs);
    }
    if (prevConsent !== undefined && res.seat.trainingConsent === undefined) {
      room.setTrainingConsent(att.pid, prevConsent, nowMs);
    }
    if (!res.changed) return buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
    ctx.pruneSfu();
    return finalizePlayerJoin(ctx, att.pid, res.seat);
  }

  if (att.role !== 'player' && room.seats.some((s) => s.pid === att.pid)) {
    return wsErr('UNAUTHORIZED', 'Seat belongs to another connection', wakeBroadcasts);
  }
  const { hasName, ...saved } = profileOf(ctx, att);
  const res = room.releaseSlot(att.pid, connectionId, nowMs, att.clientIp);
  if (!res.ok) return wsErr(res.code ?? 'RELEASE_SLOT_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
  if (hasName) ctx.setPlayerProfile(att.pid, saved);
  ctx.setAttachment(
    specAtt(connectionId, att.pid, { ...saved, playerName: hasName ? saved.name : undefined, clientIp: att.clientIp }),
  );
  if (!res.changed) return buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
  ctx.pruneSfu();
  const spectatorToken = await mintSpecToken(ctx, att.pid);
  await ctx.commitAndPublish(nowMs, false);
  return buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts, spectatorToken);
}
