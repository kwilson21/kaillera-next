import { WIRE_VERSION } from '../../shared/constants.ts';
import type { ControlRtcSignal } from '../../shared/protocol/control-schemas.ts';
import type { ClientWsMessage, GameMode, RoomView } from '../../shared/protocol/room-schemas.ts';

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
}
export interface JoinMsgInput {
  readonly pid: string;
  readonly name: string;
  readonly role: 'player' | 'spectator';
  readonly sfuOnlyPreferred: boolean;
  readonly capabilities: readonly string[];
  readonly reconnectToken: string | null;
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
  return m;
}
export function buildRomReadyMsg(params: RomReadyParams | boolean, meta?: RomReadyMeta): ClientWsMessage {
  const p = typeof params === 'boolean' ? { ready: params, ...meta } : params;
  const msg: Extract<ClientWsMessage, { readonly type: 'rom-ready' }> = { type: 'rom-ready', ready: p.ready };
  if (p.sha256 !== undefined) msg.sha256 = p.sha256;
  if (p.name !== undefined) msg.name = typeof p.name === 'string' ? p.name.slice(0, 128) : p.name;
  if (p.size !== undefined) msg.size = p.size;
  return msg;
}
export function buildRoomSettingsMsg(patch: RoomSettingsPatch): ClientWsMessage | null {
  const msg: Extract<ClientWsMessage, { readonly type: 'update-room-settings' }> = { type: 'update-room-settings' };
  if (patch.listed !== undefined) msg.listed = patch.listed;
  if (patch.captureAllowed !== undefined) msg.captureAllowed = patch.captureAllowed;
  if (patch.mode !== undefined) msg.mode = patch.mode;
  if (patch.romSharing !== undefined) msg.romSharing = patch.romSharing;
  return Object.keys(msg).length > 1 ? msg : null;
}

export interface LeaveAckWaiter {
  readonly promise: Promise<void>;
  resolve(): void;
}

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

/** Bounds awaiting server `{ type: 'left' }` acknowledgement via `AbortSignal.timeout` (zero `setTimeout`). */
export function createLeaveAckWaiter(deadlineMs: number, onSettled: () => void): LeaveAckWaiter {
  let done = false;
  let settle: (() => void) | null = null;
  const sig = AbortSignal.timeout(Math.max(1, deadlineMs));
  const finish = (): void => {
    if (done) return;
    done = true;
    sig.removeEventListener('abort', finish);
    try {
      onSettled();
    } finally {
      settle?.();
    }
  };
  sig.addEventListener('abort', finish, { once: true });
  const promise = new Promise<void>((resolve) => {
    if (done) resolve();
    else settle = resolve;
  });
  return { promise, resolve: finish };
}
