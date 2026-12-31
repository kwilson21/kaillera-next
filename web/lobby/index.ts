import { z } from '../../shared/zod-jitless.ts';
import {
  GameModeSchema,
  LobbyListItemSchema,
  LobbyListResponseSchema,
  PlayerNameSchema,
  RoomIdSchema,
  RoomViewSchema,
  type GameMode,
} from '../../shared/protocol/room-schemas.ts';

export const EngineVersionSchema = z.enum(['v1', 'v2']);
export type EngineVersion = z.infer<typeof EngineVersionSchema>;

export type LobbyListItem = z.infer<typeof LobbyListItemSchema>;

export const CreateRoomRequestSchema = z
  .object({
    roomName: z.string().trim().min(1).max(64),
    hostName: PlayerNameSchema,
    mode: GameModeSchema,
    engineVersion: EngineVersionSchema,
    listed: z.boolean(),
    captureAllowed: z.boolean(),
    hasPassword: z.boolean().optional(),
    password: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((d) => !d.hasPassword || Boolean(d.password), {
    message: 'password is required when hasPassword is true',
    path: ['password'],
  });

export type CreateRoomRequest = z.infer<typeof CreateRoomRequestSchema>;

export const WorkerCreateRoomResponseSchema = z
  .object({
    roomId: RoomIdSchema,
    roomVersion: z.number().int().min(1),
    view: RoomViewSchema,
  })
  .strict();

export interface CreateRoomResponse {
  readonly roomId: string;
  readonly engineVersion: EngineVersion;
  readonly roomVersion?: number;
  readonly resolvedPlayUrl: string;
}

export interface PlayUrlIdentity {
  readonly name?: string;
  readonly pid?: string;
  readonly sfuProvider?: 'cloudflare-realtime' | 'livekit' | undefined;
}

export function resolvePlayUrl(roomId: string, engineVersion: EngineVersion, identity?: PlayUrlIdentity): string {
  const params = new URLSearchParams();
  params.set('room', roomId);
  if (identity?.name) params.set('name', identity.name);
  if (identity?.pid) params.set('pid', identity.pid);
  if (identity?.sfuProvider === 'livekit') params.set('sfu', 'livekit');
  const query = params.toString();
  return engineVersion === 'v2' ? `/play/play-v2.html?${query}` : `/play.html?${query}`;
}

export function resolveJoinUrl(roomId: string): string {
  return `/join?room=${encodeURIComponent(roomId)}`;
}

function generateCreatorPid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `p-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  return `p-${Math.random().toString(36).slice(2, 12)}`;
}

function generateV1RoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.byteLength; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let code = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    code += alphabet[bytes[i]! % alphabet.length]!;
  }
  return code;
}

export interface LobbyClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Pure-ESM V2 Lobby API client (ADR v3.1 D3, D10, Phase 2 coexistence).
 * - Lists rooms via backward-compatible `GET /list`
 * - Allocates v2 rooms via `POST /api/v2/rooms` (strict Worker schema) and routes v1 coexistence directly to `/play.html`
 * - Strictly zero Encore queue or lobby chat endpoints
 */
export class LobbyClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: LobbyClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? '').replace(/\/$/, '');
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async listRooms(): Promise<LobbyListItem[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/list`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch room list (HTTP ${res.status})`);
    }
    const raw: unknown = await res.json();
    return LobbyListResponseSchema.parse(raw);
  }

  async createRoom(request: CreateRoomRequest, creatorPid: string = generateCreatorPid()): Promise<CreateRoomResponse> {
    const validated = CreateRoomRequestSchema.parse(request);
    if (validated.engineVersion === 'v1') {
      const roomId = generateV1RoomCode();
      return {
        roomId,
        engineVersion: 'v1',
        resolvedPlayUrl: resolvePlayUrl(roomId, 'v1', { name: validated.hostName, pid: creatorPid }),
      };
    }

    const basePayload = {
      roomName: validated.roomName,
      mode: validated.mode,
      listed: validated.listed,
      hasPassword: Boolean(validated.password),
      captureAllowed: validated.captureAllowed,
    };
    const payload = validated.password !== undefined ? { ...basePayload, password: validated.password } : basePayload;
    const res = await this.fetchImpl(`${this.baseUrl}/api/v2/rooms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Failed to create room (HTTP ${res.status})`);
    }
    const raw: unknown = await res.json();
    const parsed = WorkerCreateRoomResponseSchema.parse(raw);
    if (validated.password) {
      try {
        globalThis.sessionStorage?.setItem(`kn-room-pw:${parsed.roomId}`, validated.password);
      } catch {
        // Storage unavailable
      }
    }
    return {
      roomId: parsed.roomId,
      engineVersion: parsed.view.engineVersion,
      roomVersion: parsed.roomVersion,
      resolvedPlayUrl: resolvePlayUrl(parsed.roomId, parsed.view.engineVersion, {
        name: validated.hostName,
        pid: creatorPid,
        sfuProvider: parsed.view.sfuProvider,
      }),
    };
  }
}

export interface LobbyDomMountOptions {
  readonly client?: LobbyClient;
  readonly onNavigate?: (url: string) => void;
}

function parseGameMode(raw: string): GameMode {
  if (raw === 'lockstep' || raw === 'streaming') return raw;
  return 'rollback';
}

function parseEngineVersion(raw: string): EngineVersion {
  return raw === 'v1' ? 'v1' : 'v2';
}

function renderRoomList(doc: Document, listEl: HTMLUListElement, rooms: readonly LobbyListItem[]): void {
  listEl.replaceChildren();
  if (rooms.length === 0) {
    const empty = doc.createElement('li');
    empty.className = 'v2-room-item';
    empty.textContent = 'No public rooms active right now.';
    listEl.appendChild(empty);
    return;
  }

  for (const room of rooms) {
    const li = doc.createElement('li');
    li.className = 'v2-room-item';

    const info = doc.createElement('div');
    const title = doc.createElement('strong');
    title.textContent = room.room_name;
    const meta = doc.createElement('div');
    meta.className = 'v2-room-meta';
    meta.textContent =
      `Host: ${room.host_name} · ${room.player_count}/${room.max_players} players · ${room.status}` +
      (room.has_password ? ' · Password' : '');
    info.appendChild(title);
    info.appendChild(meta);

    li.appendChild(info);

    if (room.room_code) {
      const link = doc.createElement('a');
      link.className = 'v2-btn';
      // Preserve v1/v2 coexistence routing: /list omits engineVersion so /join resolves the room version.
      link.href = resolveJoinUrl(room.room_code);
      link.textContent = 'Join';
      li.appendChild(link);
    }

    listEl.appendChild(li);
  }
}

export function mountLobbyDom(
  doc: Document = globalThis.document,
  opts: LobbyDomMountOptions = {},
): (() => void) | null {
  const listEl = doc.querySelector<HTMLUListElement>('#v2-lobby-rooms');
  const statusEl = doc.querySelector<HTMLElement>('#v2-lobby-status');
  const refreshBtn = doc.querySelector<HTMLButtonElement>('#v2-lobby-refresh-btn');
  const formEl = doc.querySelector<HTMLFormElement>('#v2-create-room-form');
  const roomNameInput = doc.querySelector<HTMLInputElement>('#v2-create-room-name');
  const playerNameInput = doc.querySelector<HTMLInputElement>('#v2-create-player-name');
  const modeSelect = doc.querySelector<HTMLSelectElement>('#v2-create-mode');
  const engineSelect = doc.querySelector<HTMLSelectElement>('#v2-create-engine');
  const listedCheckbox = doc.querySelector<HTMLInputElement>('#v2-create-listed');
  const captureCheckbox = doc.querySelector<HTMLInputElement>('#v2-create-capture-allowed');
  const passwordInput = doc.querySelector<HTMLInputElement>('#v2-create-password');

  if (
    !listEl ||
    !statusEl ||
    !refreshBtn ||
    !formEl ||
    !roomNameInput ||
    !playerNameInput ||
    !modeSelect ||
    !engineSelect ||
    !listedCheckbox ||
    !captureCheckbox
  ) {
    return null;
  }

  const client = opts.client ?? new LobbyClient();
  const navigate =
    opts.onNavigate ??
    ((url: string) => {
      globalThis.location.assign(url);
    });

  const refresh = async (): Promise<void> => {
    statusEl.textContent = 'Refreshing room list…';
    try {
      const rooms = await client.listRooms();
      renderRoomList(doc, listEl, rooms);
      statusEl.textContent = `Showing ${rooms.length} room(s).`;
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : 'Unable to load room list.';
    }
  };

  const onRefreshClick = (): void => {
    void refresh();
  };

  const onFormSubmit = (event: SubmitEvent): void => {
    event.preventDefault();
    const pw = passwordInput?.value ?? '';
    const request: CreateRoomRequest = {
      roomName: roomNameInput.value.trim(),
      hostName: playerNameInput.value.trim(),
      mode: parseGameMode(modeSelect.value),
      engineVersion: parseEngineVersion(engineSelect.value),
      listed: listedCheckbox.checked,
      captureAllowed: captureCheckbox.checked,
    };
    if (pw.length > 0) {
      request.hasPassword = true;
      request.password = pw;
    }

    statusEl.textContent = `Creating ${request.engineVersion} room…`;
    void client
      .createRoom(request)
      .then((created) => {
        statusEl.textContent = `Created room ${created.roomId} (${created.engineVersion}).`;
        navigate(created.resolvedPlayUrl);
      })
      .catch((err) => {
        statusEl.textContent = err instanceof Error ? err.message : 'Unable to create room.';
      });
  };

  refreshBtn.addEventListener('click', onRefreshClick);
  formEl.addEventListener('submit', onFormSubmit);
  void refresh();

  return () => {
    refreshBtn.removeEventListener('click', onRefreshClick);
    formEl.removeEventListener('submit', onFormSubmit);
  };
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    mountLobbyDom(document);
  });
}
