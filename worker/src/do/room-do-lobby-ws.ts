import type { ClientWsMessage, RoomView } from '../../../shared/protocol/room-schemas.ts';
import { findKnownRom } from '../../../shared/roms/known-roms.ts';
import { sanitizeUserText } from '../auth/admin.ts';
import { issueReconnectToken } from '../auth/tokens.ts';
import type { RoomDomain, SeatRecord } from '../domain/room-state.ts';
import { buildJoinedOutcome, buildRoomViewOutcome, validateJoinReconnectToken } from './room-do-http.ts';
import type { RoomBroadcastEvent, RoomSocketAttachment, RoomWsOutcome } from './room-do-storage.ts';

export interface LobbyWsContext {
  readonly room: RoomDomain;
  readonly connectionId: string;
  readonly attachment: RoomSocketAttachment | undefined;
  readonly nowMs: number;
  readonly wakeBroadcasts: readonly RoomBroadcastEvent[];
  readonly tokenSigningSecret: string;
  readonly reconnectTokenTtlSec: number;
  readonly viewOf: (room: RoomDomain) => RoomView;
  readonly setAttachment: (att: RoomSocketAttachment) => void;
  readonly setGameTitle: (title: string) => void;
  readonly getPlayerProfile: (pid: string) => { readonly name: string; readonly sfuOnlyPreferred: boolean } | undefined;
  readonly setPlayerProfile: (pid: string, name: string, sfuOnlyPreferred: boolean) => void;
  readonly pruneSfu: () => void;
  readonly commitAndPublish: (nowMs: number, forceRepublish: boolean) => Promise<void>;
}

export type LobbyClientWsMessage = Extract<
  ClientWsMessage,
  { readonly type: 'rom-ready' | 'set-name' | 'update-room-settings' | 'claim-slot' | 'release-slot' }
>;

const wsErr = (code: string, message: string, broadcasts: readonly RoomBroadcastEvent[]): RoomWsOutcome =>
  ({ ok: false, error: message, reply: { type: 'error', code, message }, broadcasts }) as const;

async function commitView(ctx: LobbyWsContext): Promise<RoomWsOutcome> {
  await ctx.commitAndPublish(ctx.nowMs, false);
  return buildRoomViewOutcome(ctx.viewOf(ctx.room), ctx.wakeBroadcasts);
}

async function finalizePlayerJoin(ctx: LobbyWsContext, pid: string, seat: SeatRecord): Promise<RoomWsOutcome> {
  const { room, connectionId, nowMs, wakeBroadcasts } = ctx;
  const { slot, seatGeneration } = seat;
  ctx.setAttachment({ connectionId, pid, role: 'player', slot, seatGeneration, joined: true });
  const exp = Math.floor(nowMs / 1000) + ctx.reconnectTokenTtlSec;
  const token = await issueReconnectToken(
    { kind: 'reconnect', roomId: room.roomId, pid, seatGeneration, attemptId: room.attemptId, exp },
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
  const cleanName = sanitizeUserText(msg.name, 24) || 'Player';
  ctx.setPlayerProfile(msg.pid, cleanName, msg.sfuOnlyPreferred);

  if (msg.role === 'spectator') {
    const specJoin = room.joinSpectator(msg.pid, connectionId, nowMs);
    if (!specJoin.ok)
      return wsErr(specJoin.code ?? 'JOIN_REJECTED', specJoin.reason ?? 'Join rejected', wakeBroadcasts);
    ctx.setAttachment({ connectionId, pid: msg.pid, role: 'spectator', slot: null, seatGeneration: 0, joined: true });
    await ctx.commitAndPublish(nowMs, false);
    return buildJoinedOutcome(ctx.viewOf(room), wakeBroadcasts, 'spectator', null, 0, null);
  }

  const tokenCheck = await validateJoinReconnectToken(room, msg.pid, msg.reconnectToken, ctx.tokenSigningSecret, nowMs);
  if (!tokenCheck.ok) return wsErr(tokenCheck.code, tokenCheck.message, wakeBroadcasts);
  const joined = room.joinPlayer(msg.pid, cleanName, connectionId, msg.sfuOnlyPreferred, nowMs);
  if (!joined.ok || !joined.seat) return wsErr('JOIN_REJECTED', joined.reason ?? 'Join rejected', wakeBroadcasts);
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
    if (isOwner && (!msg.ready || msg.sha256))
      ctx.setGameTitle(msg.ready && msg.sha256 ? (findKnownRom(msg.sha256)?.game ?? '') : '');
    return commitView(ctx);
  }

  if (msg.type === 'set-name') {
    if (!seated || att.slot === null) return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
    const cleanName = sanitizeUserText(msg.name, 24);
    if (!cleanName) return wsErr('BAD_MESSAGE', 'Player name cannot be empty', wakeBroadcasts);
    const res = room.setPlayerName(att.pid, cleanName, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'SET_NAME_REJECTED', res.reason ?? 'Set name rejected', wakeBroadcasts);
    ctx.setPlayerProfile(att.pid, cleanName, room.seats[att.slot]?.sfuOnlyPreferred ?? false);
    return commitView(ctx);
  }

  if (msg.type === 'update-room-settings') {
    if (att.role !== 'player') return wsErr('UNAUTHORIZED', 'Player join required', wakeBroadcasts);
    const res = room.updateRoomSettings(att.pid, msg, nowMs);
    if (!res.ok) return wsErr(res.code ?? 'UPDATE_SETTINGS_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    return commitView(ctx);
  }

  if (msg.type === 'claim-slot') {
    const profile = ctx.getPlayerProfile(att.pid);
    const cur = seated && att.slot !== null ? room.seats[att.slot] : undefined;
    const sfu = cur ? cur.sfuOnlyPreferred : (profile?.sfuOnlyPreferred ?? false);
    const res = room.claimSlot(att.pid, cur?.name ?? profile?.name ?? 'Player', msg.slot, connectionId, sfu, nowMs);
    if (!res.ok || !res.seat) return wsErr(res.code ?? 'CLAIM_SLOT_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
    if (!res.changed) return buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
    ctx.pruneSfu();
    return finalizePlayerJoin(ctx, att.pid, res.seat);
  }

  const res = room.releaseSlot(att.pid, connectionId, nowMs);
  if (!res.ok) return wsErr(res.code ?? 'RELEASE_SLOT_REJECTED', res.reason ?? 'Rejected', wakeBroadcasts);
  ctx.setAttachment({ connectionId, pid: att.pid, role: 'spectator', slot: null, seatGeneration: 0, joined: true });
  if (!res.changed) return buildRoomViewOutcome(ctx.viewOf(room), wakeBroadcasts);
  ctx.pruneSfu();
  return commitView(ctx);
}
