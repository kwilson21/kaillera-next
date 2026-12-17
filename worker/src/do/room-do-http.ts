import type { ControlRtcSignal } from '../../../shared/protocol/control-schemas.ts';
import { ClientWsMessageSchema, type ClientWsMessage, type RoomView } from '../../../shared/protocol/room-schemas.ts';
import { verifyReconnectToken } from '../auth/tokens.ts';
import type { RoomDomain } from '../domain/room-state.ts';
import { parseStrictJson, validationErrorResponse } from '../http/zod-middleware.ts';
import type { UpsertRoomResult } from './lobby-view-store.ts';
import { handleRoomMatchHttpFetch, type RoomMatchHttpController } from './room-match-history.ts';
import * as S from './room-do-storage.ts';

export function parseClientWsMessage(
  rawMessage: string | ClientWsMessage,
):
  | { readonly ok: true; readonly data: ClientWsMessage }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  let candidate: unknown = rawMessage;
  if (typeof rawMessage === 'string') {
    try {
      candidate = JSON.parse(rawMessage);
    } catch {
      return { ok: false, code: 'BAD_JSON', message: 'Malformed JSON' };
    }
  }
  const parsed = ClientWsMessageSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, code: 'BAD_MESSAGE', message: 'Schema validation failed' };
  return { ok: true, data: parsed.data };
}

export function collectUnbroadcastedSealRequests(
  room: RoomDomain,
  activeSealBroadcasted: Set<string>,
): S.SealRequestEvent[] {
  const sealRequests: S.SealRequestEvent[] = [];
  for (const [slot, col] of room.activeSeals.entries()) {
    const key = `${col.attemptId}:${slot}`;
    if (col.finalizedSealFrame === null && !activeSealBroadcasted.has(key)) {
      activeSealBroadcasted.add(key);
      sealRequests.push({
        type: 'seal-request',
        attemptId: col.attemptId,
        departedSlot: slot,
        deadlineAtMs: col.deadlineAtMs,
      });
    }
  }
  return sealRequests;
}

export function isSocketConnectionSuperseded(room: RoomDomain, att: S.RoomSocketAttachment): boolean {
  if (att.role === 'spectator') {
    const spec = room.spectators.get(att.pid);
    return !spec || spec.connectionId !== att.connectionId;
  }
  if (att.slot === null) return true;
  const seat = room.seats[att.slot];
  return (
    !seat ||
    seat.pid !== att.pid ||
    seat.seatGeneration !== att.seatGeneration ||
    seat.connectionId !== att.connectionId
  );
}

export async function validateJoinReconnectToken(
  room: RoomDomain,
  pid: string,
  reconnectToken: string | undefined,
  tokenSigningSecret: string,
  nowMs: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }> {
  const existingSeat = room.seats.find((s) => s.pid === pid);
  if (existingSeat) {
    if (reconnectToken === undefined) {
      return {
        ok: false,
        code: 'reconnect_token_required',
        message: 'Valid reconnect token required to reclaim an occupied seat',
      };
    }
    const claims = await verifyReconnectToken(reconnectToken, tokenSigningSecret, Math.floor(nowMs / 1000));
    if (!claims || claims.roomId !== room.roomId || claims.pid !== pid) {
      return { ok: false, code: 'INVALID_RECONNECT_TOKEN', message: 'Invalid or expired reconnect token' };
    }
    const matchedSlot = room.validateReconnectClaims(claims.pid, claims.seatGeneration, claims.attemptId);
    if (matchedSlot === null || matchedSlot !== existingSeat.slot) {
      return { ok: false, code: 'STALE_RECONNECT_TOKEN', message: 'Reconnect token does not match an active seat' };
    }
    return { ok: true };
  }
  if (reconnectToken !== undefined) {
    const claims = await verifyReconnectToken(reconnectToken, tokenSigningSecret, Math.floor(nowMs / 1000));
    if (!claims || claims.roomId !== room.roomId || claims.pid !== pid) {
      return { ok: false, code: 'INVALID_RECONNECT_TOKEN', message: 'Invalid or expired reconnect token' };
    }
    if (room.validateReconnectClaims(claims.pid, claims.seatGeneration, claims.attemptId) === null) {
      return { ok: false, code: 'STALE_RECONNECT_TOKEN', message: 'Reconnect token does not match an active seat' };
    }
  }
  return { ok: true };
}

export function seedActiveSealBroadcasts(room: RoomDomain, activeSealBroadcasted: Set<string>): void {
  activeSealBroadcasted.clear();
  for (const [slot, col] of room.activeSeals.entries()) {
    if (col.finalizedSealFrame === null) {
      activeSealBroadcasted.add(`${col.attemptId}:${slot}`);
    }
  }
}

export function collectWakeBroadcasts(attemptId: number, alarmRes: S.RoomAlarmOutcome): S.RoomBroadcastEvent[] {
  const wakeBroadcasts: S.RoomBroadcastEvent[] = [...alarmRes.sealRequests];
  for (const sealed of alarmRes.finalizedSeals) {
    wakeBroadcasts.push({
      type: 'seal-finalized',
      attemptId,
      departedSlot: sealed.slot,
      sealFrame: sealed.sealFrame,
    });
  }
  return wakeBroadcasts;
}

export function buildJoinedOutcome(
  view: RoomView,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
  role: 'player' | 'spectator',
  slot: number | null,
  seatGeneration: number,
  reconnectToken: string | null,
  spectatorToken: string | null = null,
) {
  const reply =
    spectatorToken !== null
      ? { type: 'joined', role, slot, seatGeneration, reconnectToken, spectatorToken, view }
      : { type: 'joined', role, slot, seatGeneration, reconnectToken, view };
  return { ok: true, error: null, reply, broadcasts: [...wakeBroadcasts, { type: 'room-view', view }] } as const;
}
export interface RoomDoHttpController extends RoomMatchHttpController {
  ensureInitialized(): void;
  allocateRoom(input: S.AllocateRoomInput): Promise<RoomView>;
  getView(): Promise<RoomView | null>;
  validateUploadScope(check: S.UploadScopeCheck): Promise<S.UploadScopeResult>;
  verifyMember(input: S.VerifyMemberInput): Promise<S.VerifyMemberResult>;
  registerSfuSession(input: S.RegisterSfuSessionInput): Promise<S.RegisterSfuSessionResult>;
  recordSfuSessionMids(input: S.RecordSfuSessionMidsInput): Promise<S.RecordSfuSessionMidsResult>;
  verifySfuSessionOwner(input: S.VerifySfuSessionInput): Promise<S.VerifySfuSessionResult>;
  republishToLobby(): Promise<UpsertRoomResult | null>;
}

export function evaluateUploadScope(room: RoomDomain, check: S.UploadScopeCheck): S.UploadScopeResult {
  if (room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  if (room.attemptId !== check.attemptId) return { ok: false, reason: 'Attempt has closed or changed' };
  if (check.tokenAttemptId !== undefined && check.tokenAttemptId !== 0 && check.tokenAttemptId !== room.attemptId) {
    return { ok: false, reason: 'Reconnect token attempt has closed or changed' };
  }
  const seat = room.seats.find((s) => s.pid === check.pid && s.sealedAtFrame === null);
  if (!seat) return { ok: false, reason: 'Seat is empty or sealed' };
  if (check.slot !== undefined && seat.slot !== check.slot) {
    return { ok: false, reason: 'Slot does not match authenticated seat' };
  }
  if (seat.seatGeneration !== check.seatGeneration) {
    return { ok: false, reason: 'Seat has been reassigned' };
  }
  const activeSeats = room.seats.filter((s) => s.pid !== null);
  const contribStates = Array.from(room.attemptContributors.values());
  const allAttemptConsented =
    activeSeats.length > 0 &&
    activeSeats.every((s) => s.trainingConsent === 'consented') &&
    contribStates.every((c) => c === 'consented');
  const anyContributorWithdrawn =
    room.attemptContributorWithdrawn ||
    activeSeats.some((s) => s.trainingConsent === 'withdrawn') ||
    contribStates.some((c) => c === 'withdrawn');
  return {
    ok: true,
    reason: null,
    slot: seat.slot,
    seatGeneration: seat.seatGeneration,
    attemptId: room.attemptId,
    romSha256: room.romSha256,
    sessionSaveHash: room.sessionSaveHash,
    captureAllowed: room.captureAllowed,
    allAttemptConsented,
    anyContributorWithdrawn,
  };
}

function memberOk(
  room: RoomDomain,
  role: 'host' | 'player' | 'spectator',
  slot: number,
  turnEligible: boolean,
): S.VerifyMemberResult {
  const base: S.VerifyMemberResult = { ok: true, reason: null, role, slot, attemptId: room.attemptId };
  const withProvider = room.sfuProvider !== null ? { ...base, pinnedSfuProvider: room.sfuProvider } : base;
  return turnEligible ? { ...withProvider, turnEligible: true } : withProvider;
}

export function evaluateRoomMember(room: RoomDomain, input: S.VerifyMemberInput): S.VerifyMemberResult {
  if (room.state === 'closed') return { ok: false, reason: 'Room is closed' };
  const activeConnected = room.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  const canMintTurn =
    room.state === 'playing' && activeConnected.length >= 2 && !activeConnected.some((s) => s.sfuOnlyPreferred);
  if (input.pid !== undefined && input.seatGeneration !== undefined) {
    if (input.tokenAttemptId !== undefined && input.tokenAttemptId !== 0 && input.tokenAttemptId !== room.attemptId) {
      return { ok: false, reason: 'Stale attempt token' };
    }
    const seat = room.seats.find(
      (s) => s.pid === input.pid && s.seatGeneration === input.seatGeneration && s.sealedAtFrame === null,
    );
    if (!seat) return { ok: false, reason: 'Authenticated player does not hold an active seat' };
    return memberOk(room, seat.slot === room.matchHostSlot ? 'host' : 'player', seat.slot, canMintTurn);
  }
  if (input.spectatorPid !== undefined) {
    if (input.tokenAttemptId !== undefined && input.tokenAttemptId !== 0 && input.tokenAttemptId !== room.attemptId) {
      return { ok: false, reason: 'Stale attempt token' };
    }
    if (!room.spectators.has(input.spectatorPid)) {
      return { ok: false, reason: 'Not a member of this room' };
    }
    return memberOk(room, 'spectator', 0, false);
  }
  return { ok: false, reason: 'Membership credentials required' };
}

type MutableUploadScopeCheck = { -readonly [K in keyof S.UploadScopeCheck]: S.UploadScopeCheck[K] };
type MutableVerifyMemberInput = { -readonly [K in keyof S.VerifyMemberInput]: S.VerifyMemberInput[K] };

function wsErr(code: string, message: string, broadcasts: readonly S.RoomBroadcastEvent[]): S.RoomWsOutcome {
  return { ok: false, error: message, reply: { type: 'error', code, message }, broadcasts };
}

export function evaluateRtcSignalRelay(
  room: RoomDomain,
  att: S.RoomSocketAttachment | undefined,
  msg: ControlRtcSignal,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): S.RoomWsOutcome {
  if (!att || !att.joined || att.role !== 'player' || att.slot === null || att.slot !== msg.fromSlot) {
    return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
  }
  const sender = room.seats[att.slot];
  const target = room.seats[msg.targetSlot];
  const active = room.seats.filter((s) => s.pid !== null && s.connected && s.sealedAtFrame === null);
  const expectedEpoch = sender && target ? (sender.seatGeneration + target.seatGeneration) % 0x1_0000_0000 : -1;
  const eligible =
    sender !== undefined &&
    target !== undefined &&
    msg.targetSlot !== att.slot &&
    msg.attemptId === room.attemptId &&
    room.spectators.size === 0 &&
    active.length === 2 &&
    sender.pid === att.pid &&
    sender.seatGeneration === att.seatGeneration &&
    sender.connected &&
    sender.sealedAtFrame === null &&
    !sender.sfuOnlyPreferred &&
    target.pid !== null &&
    target.connected &&
    target.sealedAtFrame === null &&
    !target.sfuOnlyPreferred &&
    target.connectionId !== null &&
    msg.epoch === expectedEpoch;
  if (!eligible || target?.connectionId === null || target === undefined) {
    return { ok: true, error: null, reply: { type: 'rtc-signal-ack', accepted: false }, broadcasts: wakeBroadcasts };
  }
  return {
    ok: true,
    error: null,
    reply: { type: 'rtc-signal-ack', accepted: true },
    broadcasts: wakeBroadcasts,
    unicasts: [{ connectionId: target.connectionId, payload: { ...msg, type: 'rtc-signal' } }],
  };
}

export function evaluateMatchResult(
  room: RoomDomain,
  att: S.RoomSocketAttachment | undefined,
  msg: Extract<ClientWsMessage, { readonly type: 'match-result' }>,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): S.RoomWsOutcome {
  if (!att || !att.joined || att.role !== 'player' || att.slot === null) {
    return wsErr('UNAUTHORIZED', 'Seated player required', wakeBroadcasts);
  }
  if (room.state !== 'playing' || msg.attemptId !== room.attemptId || room.isAttemptEnded(msg.attemptId)) {
    return wsErr('MATCH_RESULT_REJECTED', 'Match result rejected: attempt has ended or is not active', wakeBroadcasts);
  }
  const settlement = room.reportMatchResult(msg.attemptId, att.slot, msg.winnerSlot);
  const broadcasts: S.RoomBroadcastEvent[] = [...wakeBroadcasts];
  if (settlement.status === 'settled' || settlement.status === 'unconfirmed-conflict') {
    broadcasts.push({
      type: 'match-result-settled',
      attemptId: settlement.attemptId,
      status: settlement.status,
      winnerSlot: settlement.winnerSlot,
    });
  }
  return { ok: true, error: null, reply: { type: 'match-result-status', settlement }, broadcasts };
}

export function evaluateAttemptTransition(
  room: RoomDomain,
  att: S.RoomSocketAttachment | undefined,
  msg: Extract<ClientWsMessage, { readonly type: 'start-attempt' | 'end-attempt' }>,
  nowMs: number,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): { readonly ok: true } | { readonly ok: false; readonly outcome: S.RoomWsOutcome } {
  if (!att || !att.joined || att.role !== 'player') {
    return { ok: false, outcome: wsErr('UNAUTHORIZED', 'Player join required', wakeBroadcasts) };
  }
  const res =
    msg.type === 'start-attempt'
      ? room.startAttempt(att.pid, msg.mode, msg.delay, msg.romSha256, msg.sessionSaveHash, nowMs)
      : room.endAttempt(att.pid, msg.attemptId, nowMs);
  if (!res.ok) {
    const code = msg.type === 'start-attempt' ? 'START_REJECTED' : 'END_REJECTED';
    return { ok: false, outcome: wsErr(code, res.reason ?? 'Attempt transition rejected', wakeBroadcasts) };
  }
  return { ok: true };
}

export function buildSealReportOutcome(
  msg: Extract<ClientWsMessage, { readonly type: 'seal-report' }>,
  finalized: number | null,
  view: RoomView | null,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): S.RoomWsOutcome {
  const broadcasts: S.RoomBroadcastEvent[] = [...wakeBroadcasts];
  if (finalized !== null && view) {
    broadcasts.push(
      { type: 'seal-finalized', attemptId: msg.attemptId, departedSlot: msg.departedSlot, sealFrame: finalized },
      { type: 'room-view', view },
    );
  }
  return {
    ok: true,
    error: null,
    reply: {
      type: 'seal-report-ack',
      attemptId: msg.attemptId,
      departedSlot: msg.departedSlot,
      finalizedSealFrame: finalized,
    },
    broadcasts,
  };
}

export function buildAttemptStartedOutcome(
  attemptId: number,
  view: RoomView,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): S.RoomWsOutcome {
  return {
    ok: true,
    error: null,
    reply: { type: 'attempt-started', attemptId, view },
    broadcasts: [...wakeBroadcasts, { type: 'room-view', view }],
  };
}

export function buildRoomViewOutcome(
  view: RoomView,
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
  spectatorToken?: string | null,
): S.RoomWsOutcome {
  const reply =
    spectatorToken !== undefined && spectatorToken !== null
      ? { type: 'room-view', view, spectatorToken }
      : { type: 'room-view', view };
  return { ok: true, error: null, reply, broadcasts: [...wakeBroadcasts, { type: 'room-view', view }] };
}

export function buildLeftOutcome(
  ignoredStale: boolean,
  closedBroadcasts: readonly S.RoomBroadcastEvent[],
  wakeBroadcasts: readonly S.RoomBroadcastEvent[],
): S.RoomWsOutcome {
  return {
    ok: true,
    error: null,
    reply: { type: 'left', ignoredStale },
    broadcasts: [...wakeBroadcasts, ...closedBroadcasts],
  };
}

export async function handleRoomDoHttpFetch(controller: RoomDoHttpController, request: Request): Promise<Response> {
  controller.ensureInitialized();
  const url = new URL(request.url);

  if (request.method === 'POST' && url.pathname === '/allocate') {
    const parsed = await parseStrictJson(request, S.AllocateRoomRequestSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const d = parsed.data;
    try {
      const view = await controller.allocateRoom({
        roomId: d.roomId,
        roomName: d.roomName,
        mode: d.mode,
        listed: d.listed,
        hasPassword: d.hasPassword,
        captureAllowed: d.captureAllowed,
        gameId: d.gameId ?? null,
        gameTitle: d.gameTitle ?? '',
        sfuProvider: d.sfuProvider,
        passwordHash: d.passwordHash ?? null,
        passwordSalt: d.passwordSalt ?? null,
      });
      return Response.json(view, { status: 201 });
    } catch (err) {
      if (err instanceof S.RoomAlreadyExistsError) return Response.json({ error: err.code }, { status: 409 });
      throw err;
    }
  }

  if (request.method === 'GET' && url.pathname === '/view') {
    const view = await controller.getView();
    return view ? Response.json(view) : Response.json({ error: 'Room not found' }, { status: 404 });
  }

  if (request.method === 'POST' && url.pathname === '/validate-upload') {
    const parsed = await parseStrictJson(request, S.ValidateUploadScopeSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const d = parsed.data;
    const scope: MutableUploadScopeCheck = { pid: d.pid, seatGeneration: d.seatGeneration, attemptId: d.attemptId };
    if (d.tokenAttemptId !== undefined) scope.tokenAttemptId = d.tokenAttemptId;
    if (d.slot !== undefined) scope.slot = d.slot;
    const check = await controller.validateUploadScope(scope);
    return Response.json(check, { status: check.ok ? 200 : 409 });
  }

  if (request.method === 'POST' && url.pathname === '/verify-member') {
    const parsed = await parseStrictJson(request, S.VerifyMemberRequestSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const d = parsed.data;
    const input: MutableVerifyMemberInput = {};
    if (d.pid !== undefined) input.pid = d.pid;
    if (d.seatGeneration !== undefined) input.seatGeneration = d.seatGeneration;
    if (d.tokenAttemptId !== undefined) input.tokenAttemptId = d.tokenAttemptId;
    if (d.spectatorPid !== undefined) input.spectatorPid = d.spectatorPid;
    if (d.forNewSfuSession !== undefined) input.forNewSfuSession = d.forNewSfuSession;
    if (d.forSfuCredentials !== undefined) input.forSfuCredentials = d.forSfuCredentials;
    if (d.forSfuProxy !== undefined) input.forSfuProxy = d.forSfuProxy;
    const res = await controller.verifyMember(input);
    return Response.json(res, { status: res.ok ? 200 : res.rateLimited ? 429 : 403 });
  }

  if (request.method === 'POST' && url.pathname === '/sfu-session/register') {
    const parsed = await parseStrictJson(request, S.RegisterSfuSessionSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const res = await controller.registerSfuSession(parsed.data);
    if (!res.ok) return Response.json(res, { status: res.rateLimited ? 429 : 409 });
    const body = res.evictedSessions
      ? { ok: true, changed: res.changed, rateLimited: false, evictedSessions: res.evictedSessions }
      : { ok: true, changed: res.changed, rateLimited: false };
    return Response.json(body, { status: 201 });
  }

  if (request.method === 'POST' && url.pathname === '/sfu-session/mids') {
    const parsed = await parseStrictJson(request, S.RecordSfuSessionMidsSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const res = await controller.recordSfuSessionMids(parsed.data);
    return Response.json(res, { status: res.ok ? 200 : 403 });
  }

  if (request.method === 'POST' && url.pathname === '/sfu-session/verify') {
    const parsed = await parseStrictJson(request, S.VerifySfuSessionSchema);
    if (!parsed.ok) return validationErrorResponse(parsed);
    const res = await controller.verifySfuSessionOwner(parsed.data);
    return Response.json(res, { status: res.ok ? 200 : 403 });
  }

  if (request.method === 'POST' && url.pathname === '/republish') {
    const result = await controller.republishToLobby();
    return Response.json({ republished: result !== null, result });
  }

  const matchResp = await handleRoomMatchHttpFetch(controller, url, request);
  if (matchResp) return matchResp;

  return Response.json({ error: 'Not found' }, { status: 404 });
}
