import { z } from '../../shared/zod-jitless.ts';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const POLL_MS = 10_000;
export const POLL_HIDDEN_MS = 30_000;
export const IDLE_STOP_MS = 10 * 60 * 1000;
export const STATS_EVERY = 6;
export const STALE_FRAME_S = 30;
export const REQUEST_DEADLINE_MS = 8_000;

export type BoardState = 'loading' | 'live' | 'empty' | 'error';
export const BOARD_STATES: readonly BoardState[] = ['loading', 'live', 'empty', 'error'];

export type SfuChoice = 'cloudflare-realtime' | 'livekit';

export interface BoardRoom {
  readonly room_code: string;
  readonly status: string;
  readonly player_count: number;
  readonly max_players: number;
  readonly spectator_count: number;
  readonly max_spectators: number;
  readonly host_name?: string | null | undefined;
  readonly game?: string | null | undefined;
  readonly started_at?: number | null | undefined;
  readonly frame_url?: string | null | undefined;
  readonly frame_age_s?: number | null | undefined;
}

export interface PublicStats {
  readonly matches_this_week?: number | null | undefined;
  readonly people_playing_now?: number | null | undefined;
}

export interface RoomAction {
  readonly act: 'watch' | 'join';
  readonly label: string;
  readonly primary: boolean;
  readonly spectate: boolean;
  readonly ariaLabel: string;
}

export interface ShotSpec {
  readonly src: string;
  readonly w: number;
  readonly h: number;
  readonly alt: string;
}

export const SHOTS: readonly ShotSpec[] = [
  {
    src: '/static/shots/s1-room.webp',
    w: 1056,
    h: 1856,
    alt: 'The room page: room code KAZ64, "Play link copied!", Kaz and Agent 21 both with the ROM loaded, Start Game ready.',
  },
  {
    src: '/static/shots/s2-invite.webp',
    w: 1170,
    h: 1700,
    alt: 'The invite link on a phone: "Kaz invited you to play Super Smash Bros. 64", 1 of 4 in the room, Join the room or Watch instead.',
  },
  {
    src: '/static/shots/s3-match.webp',
    w: 1651,
    h: 498,
    alt: 'The same moment of one match on a laptop and on a phone with on-screen controls: Mario at the ledge, Donkey Kong mid-stage, both at 0%.',
  },
];

const BoardRoomSchema = z.object({
  room_code: z.string().min(1),
  status: z.string(),
  player_count: z.number(),
  max_players: z.number(),
  spectator_count: z.number().catch(0),
  max_spectators: z.number().catch(16),
  host_name: z.string().nullable().optional(),
  game: z.string().nullable().optional(),
  started_at: z.number().nullable().optional(),
  frame_url: z.string().nullable().optional(),
  frame_age_s: z.number().nullable().optional(),
});

const PublicStatsSchema = z.object({
  matches_this_week: z.number().nullable().optional(),
  people_playing_now: z.number().nullable().optional(),
});

const CreatedRoomSchema = z.object({ roomId: z.string().min(1) });

const SeatLookupSchema = z.object({
  role: z.enum(['host', 'player']),
  room_name: z.string().nullable().optional(),
  returnDeadline: z.number().nullable(),
  serverTime: z.number(),
  player_name: z.string(),
  slot: z.number().nullable(),
});

export type SeatLookup = z.infer<typeof SeatLookupSchema>;

export function decodeBoardRooms(body: JsonValue): BoardRoom[] {
  if (!Array.isArray(body)) return [];
  const out: BoardRoom[] = [];
  for (const item of body) {
    const parsed = BoardRoomSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function decodePublicStats(body: JsonValue): PublicStats | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const parsed = PublicStatsSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export function parseCreatedRoomResponse(body: JsonValue): string | null {
  const parsed = CreatedRoomSchema.safeParse(body);
  return parsed.success ? parsed.data.roomId : null;
}

export function parseSeatLookup(body: JsonValue): SeatLookup | null {
  const parsed = SeatLookupSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export function parseSfuChoice(search: string): SfuChoice | null {
  const sfu = new URLSearchParams(search).get('sfu');
  return sfu === 'cloudflare-realtime' || sfu === 'livekit' ? sfu : null;
}

export interface PlayUrlOptions {
  readonly role?: 'host' | 'player' | 'spectator' | undefined;
  readonly spectate?: boolean | undefined;
  readonly returnHost?: boolean | undefined;
  readonly returnPlayer?: string | undefined;
  readonly sfu?: SfuChoice | string | null | undefined;
  readonly api?: string | undefined;
}

export function buildPlayUrl(code: string, opts: PlayUrlOptions = {}): string {
  const params = new URLSearchParams({ room: code });
  if (opts.role === 'host') params.set('role', 'host');
  else if (opts.role === 'spectator' || opts.spectate === true) params.set('role', 'spectator');
  if (opts.returnHost === true) params.set('returnHost', '1');
  if (opts.sfu === 'cloudflare-realtime' || opts.sfu === 'livekit') params.set('sfu', opts.sfu);
  const hash = opts.returnPlayer ? `#returnPlayer=${encodeURIComponent(opts.returnPlayer)}` : '';
  return `${opts.api ?? ''}/play/play-v2.html?${params.toString()}${hash}`;
}

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export const pollDelay = (hidden: boolean): number => (hidden ? POLL_HIDDEN_MS : POLL_MS);

export const stopsPollingForIdle = (hidden: boolean, now: number, lastInteraction: number): boolean =>
  hidden && now - lastInteraction > IDLE_STOP_MS;

export const asksForStats = (pollCount: number): boolean => pollCount % STATS_EVERY === 0;

export const stateAfterFailedList = (state: BoardState): BoardState => (state === 'loading' ? 'error' : state);

export const refreshesOnReturn = (hidden: boolean, state: BoardState): boolean => !hidden && state !== 'loading';

export const liveText = (people: number, empty: boolean): string =>
  people > 0 ? `${plural(people, 'person', 'people')} playing right now` : empty ? 'no open rooms right now' : '';

export const weekText = (matches: number | null | undefined): string =>
  matches == null ? '' : `${plural(matches, 'match', 'matches')} this week`;

export const statusText = (room: BoardRoom, nowMs: number): string => {
  if (room.status === 'playing') {
    if (!room.started_at) return 'in game';
    const min = Math.max(1, Math.floor((nowMs / 1000 - room.started_at) / 60));
    return `in game · ${min} min`;
  }
  return room.player_count >= room.max_players ? 'full' : 'waiting for players';
};

export const rowSignature = (room: BoardRoom): string =>
  [
    room.status,
    room.player_count,
    room.max_players,
    room.spectator_count < room.max_spectators,
    room.host_name,
    room.game,
  ].join('|');

export const roomActions = (room: BoardRoom, featured: boolean): RoomAction[] => {
  const host = room.host_name || 'this player';
  const open = room.max_players - room.player_count;
  const actions: RoomAction[] = [];
  if (room.spectator_count < room.max_spectators) {
    actions.push({
      act: 'watch',
      label: 'Watch',
      primary: featured,
      spectate: true,
      ariaLabel: `Watch ${host}'s room`,
    });
  }
  if (open > 0) {
    actions.push({
      act: 'join',
      label: featured ? `Join · ${plural(open, 'slot', 'slots')} open` : 'Join',
      primary: !featured,
      spectate: false,
      ariaLabel: `Join ${host}'s room, needs your ROM`,
    });
  }
  return actions;
};

export const frameUrl = (api: string, room: BoardRoom): string =>
  room.frame_url && room.status === 'playing' ? api + room.frame_url : '';

export const isStaleFrame = (room: BoardRoom): boolean => (room.frame_age_s ?? Number.NaN) > STALE_FRAME_S;

export const featuredRoom = (rooms: readonly BoardRoom[]): BoardRoom | null => {
  const ingame = rooms.filter((r) => r.status === 'playing');
  const newest = (a: BoardRoom, b: BoardRoom): number => (b.started_at || 0) - (a.started_at || 0);
  return ingame.filter((r) => r.player_count < r.max_players).sort(newest)[0] || ingame.sort(newest)[0] || null;
};

export const featuredWhy = (room: BoardRoom): string =>
  room.player_count < room.max_players
    ? 'Watch drops you in as a spectator. Join takes the open slot, mid-game, with your own ROM.'
    : 'Watch drops you in as a spectator. Join opens up when a slot does.';

export const codeFromInput = (value: string): string => {
  const val = value.trim();
  const m = val.match(/room=([A-Za-z0-9]+)/);
  return m?.[1] ?? val.toUpperCase().replace(/[^A-Z0-9]/g, '');
};

export const isVideoId = (id: string | undefined): id is string => /^[A-Za-z0-9_-]{6,20}$/.test(id || '');

export const MARKS = ['seats', 'ports', 'dpad', 'wheel', 'ko', 'stick', 'letters'] as const;
export type Mark = (typeof MARKS)[number];

export const stillAt = (mark: Mark): number => (mark === 'seats' ? 3.0 : mark === 'ports' ? 1.5 : 0);

const hashFnv1a = (str: string): number => {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
};

export const markIndexFor = (nowMs: number, visitor: string): number =>
  hashFnv1a(`${Math.floor(nowMs / 864e5)}:${visitor}`) % MARKS.length;

export const nextMarkIndex = (index: number): number => (index + 1) % MARKS.length;

export const savedVisitor = (saved: string | null | undefined): string | null => saved || null;

export const newVisitor = (random: number): string => random.toString(36).slice(2, 10);

export interface StickPose {
  readonly dx: number;
  readonly dy: number;
  readonly dir: '' | 'n' | 'e' | 's' | 'w';
}

export const stickPose = (x: number, y: number): StickPose => {
  let dx = x - 16;
  let dy = y - 16;
  const d = Math.hypot(dx, dy);
  const m = Math.min(d, 8);
  if (d > 0) {
    dx = (dx / d) * m;
    dy = (dy / d) * m;
  }
  const dir = m > 5 ? (Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'e' : 'w') : dy > 0 ? 's' : 'n') : '';
  return { dx, dy, dir };
};

export const HOST_RETURN_PREFIX = 'kn-host-return:';
export const PLAYER_RETURN_PREFIX = 'kn-player-return:';

export interface ReconnectClaims {
  readonly persistentId: string;
  readonly token: string;
}

export function parseReconnectClaims(room: string, token: string | null, nowMs: number): ReconnectClaims | null {
  const body = token && /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
  if (!body || !token || !room) return null;
  try {
    const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
    const parsed: unknown = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('kind' in parsed) ||
      parsed.kind !== 'reconnect' ||
      !('roomId' in parsed) ||
      parsed.roomId !== room ||
      !('exp' in parsed) ||
      typeof parsed.exp !== 'number' ||
      !Number.isSafeInteger(parsed.exp) ||
      parsed.exp * 1000 <= nowMs ||
      !('pid' in parsed) ||
      typeof parsed.pid !== 'string' ||
      parsed.pid.length === 0
    ) {
      return null;
    }
    return { persistentId: parsed.pid, token };
  } catch {
    return null;
  }
}

export interface HostReturnSource {
  readonly key: string;
  readonly code: string;
  readonly pid: string;
  readonly room: SeatLookup;
  readonly remainingSec: number;
}

export interface HostReturnLink {
  readonly key: string;
  readonly caption: string;
  readonly href: string;
  readonly timerText: string;
}

function formatDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function buildHostReturnLinks(
  sources: readonly HostReturnSource[],
  opts: { readonly api?: string | undefined; readonly sfu?: SfuChoice | null | undefined } = {},
): HostReturnLink[] {
  const out: HostReturnLink[] = [];
  for (const entry of sources) {
    if (entry.remainingSec <= 0) continue;
    let caption = '';
    if (sources.length >= 2) {
      const sameRoom = sources.filter((o) => o !== entry && o.code === entry.code);
      const name = entry.room.room_name?.trim();
      const duplicate = sources.some((o) => o.code !== entry.code && o.room.room_name?.trim() === name);
      const roomLabel = name && !duplicate ? name : entry.code;
      if (!sameRoom.length) {
        caption = roomLabel;
      } else {
        const seat = entry.room.player_name || (entry.room.role === 'host' ? 'Host' : 'Player');
        const sameName = sameRoom.some((o) => o.room.player_name === entry.room.player_name);
        const player = sameName && entry.room.slot !== null ? `${seat} (P${entry.room.slot + 1})` : seat;
        caption = sameRoom.length === sources.length - 1 ? player : `${roomLabel} · ${player}`;
      }
    }
    const href =
      entry.room.role === 'host'
        ? buildPlayUrl(entry.code, { returnHost: true, sfu: opts.sfu, api: opts.api })
        : buildPlayUrl(entry.code, { returnPlayer: entry.pid, sfu: opts.sfu, api: opts.api });
    const prefix = entry.room.role === 'host' ? 'Room closes in ' : 'Seat reserved for ';
    out.push({ key: entry.key, caption, href, timerText: prefix + formatDuration(entry.remainingSec) });
  }
  return out;
}
