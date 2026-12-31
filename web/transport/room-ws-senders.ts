import { WIRE_VERSION } from '../../shared/constants.ts';
import { z } from '../../shared/zod-jitless.ts';
import { AttemptIdSchema, ControlRtcSignalSchema, SlotSchema } from '../../shared/protocol/control-schemas.ts';
import {
  RoomViewSchema,
  type ClientWsMessage,
  type DeviceType,
  type GameMode,
  type InputType,
  type RoomView,
} from '../../shared/protocol/room-schemas.ts';

export interface MinimalWebSocket {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export interface RoomWsClientOptions {
  readonly url: string;
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuOnlyPreferred: boolean;
  readonly capabilities: readonly string[];
  readonly createWebSocket: (url: string) => MinimalWebSocket;
  readonly scheduleReconnect: (delayMs: number, fn: () => void) => void;
  readonly onRoomView: (view: RoomView) => void;
  readonly onJoined?: ((info: JoinedReplyInfo) => void) | undefined;
  readonly initialReconnectToken?: string | null | undefined;
  readonly password?: string | undefined;
  readonly deviceType?: DeviceType | undefined;
  readonly inputType?: InputType | undefined;
  /** `deadlineMs` is the absolute epoch-ms report deadline (the server's `deadlineAtMs`). */
  readonly onSealRequest?: (req: {
    readonly attemptId: number;
    readonly departedSlot: number;
    readonly deadlineMs: number;
  }) => void;
  readonly onError?: (code: string, message: string) => void;
  readonly onReconnectingChange?: ((reconnecting: boolean) => void) | undefined;
  readonly nowMs?: () => number;
  readonly scheduleTimeout?: (delayMs: number, fn: () => void) => () => void;
  readonly connectDeadlineMs?: number;
  readonly reconnectDeadlineMs?: number;
}

export interface JoinedReplyInfo {
  readonly role: 'player' | 'spectator';
  readonly slot: number | null;
  readonly reconnectToken: string | null;
  readonly view: RoomView;
}
export interface RomReadyMeta {
  readonly sha256?: string | null;
  readonly name?: string | null;
  readonly size?: number | null;
}
export type RomReadyParams = RomReadyMeta & { readonly ready: boolean };
export interface RoomSettingsPatch {
  readonly listed?: boolean | undefined;
  readonly captureAllowed?: boolean | undefined;
  readonly mode?: GameMode | undefined;
  readonly romSharing?: boolean | undefined;
  readonly password?: string | null | undefined;
}
export interface JoinMsgInput {
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuOnlyPreferred: boolean;
  readonly capabilities: readonly string[];
  readonly reconnectToken: string | null;
  readonly spectatorToken?: string | null | undefined;
  readonly password?: string | undefined;
  readonly deviceType?: DeviceType | undefined;
  readonly inputType?: InputType | undefined;
}
export function buildJoinMsg(i: JoinMsgInput): ClientWsMessage {
  const m: Extract<ClientWsMessage, { readonly type: 'join' }> = {
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid: i.pid,
    name: i.name,
    role: i.role,
    sfuOnlyPreferred: i.sfuOnlyPreferred,
    capabilities: [...i.capabilities],
  };
  if (i.role === 'player' && i.reconnectToken) m.reconnectToken = i.reconnectToken;
  if (i.role === 'spectator' && i.spectatorToken) m.spectatorToken = i.spectatorToken;
  if (i.password) m.password = i.password;
  if (i.deviceType !== undefined) m.deviceType = i.deviceType;
  if (i.inputType !== undefined) m.inputType = i.inputType;
  return m;
}
export function buildSetInputTypeMsg(inputType: InputType): ClientWsMessage {
  return { type: 'set-input-type', inputType };
}
export function buildRomReadyMsg(params: RomReadyParams | boolean, meta?: RomReadyMeta): ClientWsMessage {
  const p = typeof params === 'boolean' ? { ready: params, ...meta } : params;
  const msg: Extract<ClientWsMessage, { readonly type: 'rom-ready' }> = { type: 'rom-ready', ready: p.ready };
  if (p.sha256 !== undefined) msg.sha256 = p.sha256;
  if (p.name !== undefined) msg.name = typeof p.name === 'string' ? p.name.slice(0, 128) : p.name;
  if (p.size !== undefined) msg.size = p.size;
  return msg;
}
export function buildKickMsg(targetPid: string): ClientWsMessage {
  return { type: 'kick', targetPid };
}
export function buildBanMsg(targetPid: string): ClientWsMessage {
  return { type: 'ban', targetPid };
}
export function buildRoomSettingsMsg(patch: RoomSettingsPatch): ClientWsMessage | null {
  const msg: Extract<ClientWsMessage, { readonly type: 'update-room-settings' }> = { type: 'update-room-settings' };
  if (patch.listed !== undefined) msg.listed = patch.listed;
  if (patch.captureAllowed !== undefined) msg.captureAllowed = patch.captureAllowed;
  if (patch.mode !== undefined) msg.mode = patch.mode;
  if (patch.romSharing !== undefined) msg.romSharing = patch.romSharing;
  if (patch.password !== undefined) msg.password = patch.password;
  return Object.keys(msg).length > 1 ? msg : null;
}

const SealFrameSchema = z.number().int().min(0).max(0x80000000);
const ResultSettlementSchema = z
  .object({
    attemptId: AttemptIdSchema,
    status: z.enum(['pending', 'settled', 'unconfirmed-conflict']),
    winnerSlot: SlotSchema.nullable(),
  })
  .strict();

export const ServerWsMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('joined'),
      role: z.enum(['player', 'spectator']),
      slot: SlotSchema.nullable(),
      seatGeneration: z.number().int().min(0),
      reconnectToken: z.string().min(1).max(512).nullable(),
      spectatorToken: z.string().min(1).max(512).nullable().optional(),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('room-view'),
      spectatorToken: z.string().min(1).max(512).nullable().optional(),
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('attempt-started'),
      attemptId: AttemptIdSchema,
      view: RoomViewSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-request'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      deadlineAtMs: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-finalized'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      sealFrame: SealFrameSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('seal-report-ack'),
      attemptId: AttemptIdSchema,
      departedSlot: SlotSchema,
      finalizedSealFrame: SealFrameSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('match-result-status'),
      settlement: ResultSettlementSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('match-result-settled'),
      attemptId: AttemptIdSchema,
      status: z.enum(['settled', 'unconfirmed-conflict']),
      winnerSlot: SlotSchema.nullable(),
    })
    .strict(),
  z.object({ type: z.literal('left'), ignoredStale: z.boolean() }).strict(),
  ControlRtcSignalSchema,
  z.object({ type: z.literal('rtc-signal-ack'), accepted: z.boolean() }).strict(),
  z.object({ type: z.literal('error'), code: z.string().min(1), message: z.string().min(1) }).strict(),
]);

export type ServerWsMessage = z.infer<typeof ServerWsMessageSchema>;

export function parseServerWsMessage(frame: string): ServerWsMessage | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(frame);
  } catch {
    return null;
  }
  const parsed = ServerWsMessageSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
