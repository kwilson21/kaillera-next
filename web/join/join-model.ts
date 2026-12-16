/**
 * DOM-free decisions for the v2 `/join` invite page (Stage 3 S2). Mirrors the prod landing invite
 * (`web/src/landing/join.ts`) wording, minus the server-wake flow: the Worker is always up.
 */
import type { JoinStorage, RoomLookup } from './join-io.ts';

export type SfuChoice = 'cloudflare-realtime' | 'livekit';

export interface InviteParams {
  /** The room code, or '' when the link carries none that could be a room. */
  readonly code: string;
  readonly spectate: boolean;
  readonly sfu: SfuChoice | null;
}

/** Room IDs are case-sensitive and match the server's `/^[A-Za-z0-9]{3,16}$/`. */
export function parseInviteParams(search: string): InviteParams {
  const params = new URLSearchParams(search);
  const raw = params.get('room') ?? '';
  const sfu = params.get('sfu');
  return {
    code: /^[A-Za-z0-9]{3,16}$/.test(raw) ? raw : '',
    spectate: params.get('spectate') === '1',
    sfu: sfu === 'cloudflare-realtime' || sfu === 'livekit' ? sfu : null,
  };
}

const IN_APP: readonly (readonly [RegExp, string])[] = [
  [/Discord/i, 'Discord'],
  [/Instagram/i, 'Instagram'],
  [/FB_IAB|FBAN|FBAV|Messenger/i, 'Facebook'],
  [/musical_ly|TikTok|BytedanceWebview/i, 'TikTok'],
  [/Twitter/i, 'X'],
];

/** The app whose built-in browser this is, by its user agent, or null for a real browser. */
export const detectInAppBrowser = (userAgent: string): string | null =>
  IN_APP.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;

export const inAppBannerText = (app: string): string =>
  `You're in ${app}'s built-in browser. Open this link in Safari or Chrome for the game to run.`;

export interface PlayLinkOptions {
  readonly spectate?: boolean | undefined;
  readonly sfu?: string | null | undefined;
  readonly returnHost?: boolean | undefined;
  readonly returnPlayer?: string | null | undefined;
}

/** The v2 room link (`role=spectator` matches `parsePlayLaunchParams`, `?sfu=` kept). */
export function buildPlayLink(code: string, opts: PlayLinkOptions = {}): string {
  const params = new URLSearchParams({ room: code });
  if (opts.spectate === true) params.set('role', 'spectator');
  if (opts.returnHost === true) params.set('returnHost', '1');
  if (opts.sfu === 'cloudflare-realtime' || opts.sfu === 'livekit') params.set('sfu', opts.sfu);
  const hash = opts.returnPlayer ? `#returnPlayer=${encodeURIComponent(opts.returnPlayer)}` : '';
  return `/play/play-v2.html?${params.toString()}${hash}`;
}

export const HOST_RETURN_PREFIX = 'kn-host-return:';
export const PLAYER_RETURN_PREFIX = 'kn-player-return:';

const TOKEN_FORMAT_RE = /^([A-Za-z0-9_-]+)\.(?:[A-Za-z0-9_-]+|[a-f0-9]{64})$/;

interface ParsedTokenClaims {
  readonly room: string;
  readonly exp: number;
  readonly pid: string | null;
}

function parseReturnClaims(token: string | null, code: string, nowMs: number): ParsedTokenClaims | null {
  const body = token ? TOKEN_FORMAT_RE.exec(token)?.[1] : undefined;
  if (!body || !code) return null;
  try {
    const padded = body.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (body.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof payload !== 'object' || payload === null) return null;
    const k =
      'k' in payload && typeof payload.k === 'string'
        ? payload.k
        : 'kind' in payload && typeof payload.kind === 'string'
          ? payload.kind
          : null;
    const room =
      'room' in payload && typeof payload.room === 'string'
        ? payload.room
        : 'roomId' in payload && typeof payload.roomId === 'string'
          ? payload.roomId
          : null;
    const exp =
      'exp' in payload && typeof payload.exp === 'number' && Number.isSafeInteger(payload.exp) ? payload.exp : null;
    if (k !== 'reconnect' || room !== code || exp === null || exp * 1000 <= nowMs) return null;
    const pid = 'pid' in payload && typeof payload.pid === 'string' && payload.pid.length > 0 ? payload.pid : null;
    return { room, exp, pid };
  } catch {
    return null;
  }
}

export interface ReturnTokenEntry {
  readonly key: string;
  readonly role: 'host' | 'player';
  readonly pid: string;
  readonly token: string;
  readonly href: string;
}

export interface FindReturnTokensOptions {
  readonly storage?: JoinStorage | null | undefined;
  readonly sfu?: SfuChoice | string | null | undefined;
  readonly spectate?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Scan `localStorage` for un-expired host/player return tokens matching `code` when `!spectate`.
 * Matches `web/play/host-return-runtime.ts` (`kn-host-return:${code}`, `kn-player-return:${code}`,
 * `kn-player-return:${code}:${pid}`).
 */
export function findValidReturnTokens(code: string, opts: FindReturnTokensOptions = {}): ReturnTokenEntry[] {
  if (opts.spectate === true || !/^[A-Za-z0-9]{3,16}$/.test(code)) return [];
  let storage = opts.storage;
  if (storage === undefined) {
    try {
      storage = globalThis.localStorage ?? null;
    } catch {
      storage = null;
    }
  }
  if (!storage) return [];

  const nowMs = opts.nowMs ?? Date.now();
  const hostKey = `${HOST_RETURN_PREFIX}${code}`;
  const playerBaseKey = `${PLAYER_RETURN_PREFIX}${code}`;
  const playerPidPrefix = `${playerBaseKey}:`;

  const keys: string[] = [hostKey];
  const seenKeys = new Set<string>([hostKey]);
  const addKey = (k: string): void => {
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      keys.push(k);
    }
  };
  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(playerPidPrefix)) addKey(k);
      }
    }
  } catch {
    // Blocked or throwing storage iteration: fall back to direct key lookups.
  }
  addKey(playerBaseKey);

  const out: ReturnTokenEntry[] = [];
  const seenPids = new Set<string>();
  for (const key of keys) {
    let token: string | null = null;
    try {
      token = storage.getItem(key);
    } catch {
      continue;
    }
    const claims = parseReturnClaims(token, code, nowMs);
    if (!token || !claims) continue;
    if (key === hostKey) {
      const pid = claims.pid ?? '';
      if (pid && seenPids.has(pid)) continue;
      if (pid) seenPids.add(pid);
      out.push({
        key,
        role: 'host',
        pid,
        token,
        href: buildPlayLink(code, { returnHost: true, sfu: opts.sfu }),
      });
      continue;
    }
    const suffixPid = key.startsWith(playerPidPrefix) ? key.slice(playerPidPrefix.length) : '';
    if (suffixPid && claims.pid !== null && claims.pid !== suffixPid) continue;
    const pid = claims.pid ?? suffixPid;
    if (!pid || seenPids.has(pid)) continue;
    seenPids.add(pid);
    out.push({
      key,
      role: 'player',
      pid,
      token,
      href: buildPlayLink(code, { returnPlayer: pid, sfu: opts.sfu }),
    });
  }
  return out;
}

/** Use the server's clock for the initial duration and elapsed local time thereafter. */
export function hostReturnClock(
  room: Pick<RoomLookup, 'hostReturnDeadline' | 'serverTime'> | null,
  nowPerfMs = performance.now(),
): number | null {
  const end = room?.hostReturnDeadline;
  const sent = room?.serverTime;
  return typeof end === 'number' && Number.isFinite(end) && typeof sent === 'number' && Number.isFinite(sent)
    ? nowPerfMs + end - sent
    : null;
}

export const hostReturnSeconds = (clock: number | null, nowPerfMs = performance.now()): number =>
  clock === null ? 0 : Math.max(0, Math.ceil((clock - nowPerfMs) / 1000));

export const formatReturnDuration = (seconds: number): string => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export type JoinStateKind = 'waiting' | 'full' | 'closed' | 'holding' | 'unsupported' | 'invalid';
export type JoinSection = 'inv-main' | 'inv-closed' | 'inv-unsupported';

export interface JoinState {
  readonly kind: JoinStateKind;
  readonly section: JoinSection;
  readonly kicker: string;
  readonly title: string;
  readonly line: string;
  readonly playerCount: number;
  readonly maxPlayers: number;
  readonly facts: string;
  readonly fullLineHidden: boolean;
  readonly watchFirst: boolean;
  readonly joinLabel: string;
  readonly watchLabel: string;
  readonly joinHint: string;
  readonly next: string;
  readonly joinHref: string;
  readonly watchHref: string;
  readonly timerHidden: boolean;
  readonly timerText: string;
  readonly returning: boolean;
  /** The page keeps asking the server while the room is open (or the server could not be reached). */
  readonly polling: boolean;
}

export interface JoinInput {
  readonly invite: InviteParams;
  readonly room: RoomLookup | null;
  readonly supported: boolean;
  readonly lookupFailed: boolean;
  readonly holdSeconds?: number | undefined;
  readonly hasReturnToken?: boolean | undefined;
  readonly holdExpired?: boolean | undefined;
}

const GAMES: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['ssb64', ['Super Smash Bros. 64', 'SSB64']],
  ['smash-remix', ['Smash Remix', 'Smash Remix']],
]);

export function evaluateJoinState(input: JoinInput): JoinState {
  const { invite, room } = input;
  const gone = (
    kind: JoinStateKind,
    title: string,
    line: string,
    polling = false,
    extras: { readonly timerHidden?: boolean; readonly timerText?: string; readonly returning?: boolean } = {},
  ): JoinState => ({
    kind,
    section: kind === 'unsupported' ? 'inv-unsupported' : 'inv-closed',
    kicker: '',
    title,
    line,
    playerCount: 0,
    maxPlayers: 4,
    facts: '',
    fullLineHidden: true,
    watchFirst: false,
    joinLabel: '',
    watchLabel: '',
    joinHint: '',
    next: '',
    joinHref: '#',
    watchHref: '#',
    timerHidden: extras.timerHidden ?? true,
    timerText: extras.timerText ?? '',
    returning: extras.returning ?? false,
    polling,
  });
  if (invite.code === '')
    return gone('invalid', "This invite link isn't valid.", 'Ask for a new link, or open your own.');
  if (!input.supported)
    return gone('unsupported', "This browser can't run the game.", 'Open this link in Safari or Chrome.');
  if (input.lookupFailed) return gone('closed', "Can't reach the room right now.", 'Checking again shortly…', true);

  const holdClock = room !== null && room.status !== 'closed' ? hostReturnClock(room, 0) : null;
  if (holdClock !== null) {
    const seconds = Math.max(0, Math.floor(input.holdSeconds ?? hostReturnSeconds(holdClock, 0)));
    const returning = seconds > 0 && Boolean(input.hasReturnToken) && !invite.spectate;
    return gone(
      'holding',
      returning ? 'Return to your room' : 'Waiting for the host',
      seconds > 0
        ? 'The host disconnected. The room is reserved until the timer ends.'
        : 'The time to return has ended.',
      true,
      {
        timerHidden: returning,
        timerText: formatReturnDuration(seconds),
        returning,
      },
    );
  }

  if (room === null || room.closed || room.status === 'closed') {
    if (room === null && input.holdExpired === true) {
      return gone('closed', 'This room has closed.', 'The host did not return before the timer ended.', false);
    }
    const host = (room?.host_name ?? '').trim();
    const gonePart =
      room === null ? 'This room has closed.' : host ? `${host}'s room has closed.` : 'This room has closed.';
    return gone(
      'closed',
      gonePart,
      host
        ? `Rooms live only while someone's in them. Ask ${host} for a new link, or open your own.`
        : "Rooms live only while someone's in them. Ask for a new link, or open your own.",
      room !== null && room.status !== 'closed',
    );
  }
  const [gameName, rom] = GAMES.get(room.game_id ?? '') ?? [room.romName || 'A retro game', "copy of the host's"];
  const host = (room.host_name ?? '').trim();
  const full = room.player_count >= room.max_players;
  const spectate = invite.spectate;
  const status = room.status === 'playing' ? 'in game' : full ? 'full' : 'waiting for players';
  const pwNote = room.hasPassword === true ? ' · Password required' : '';
  return {
    kind: full ? 'full' : 'waiting',
    section: 'inv-main',
    kicker: spectate
      ? host
        ? `Watch ${host}'s room`
        : 'Watch this room'
      : host
        ? `${host} invited you to play`
        : "You're invited to play",
    title: gameName,
    line: '',
    playerCount: room.player_count,
    maxPlayers: room.max_players,
    facts: ` ${room.player_count} of ${room.max_players} in the room · ${status}${pwNote}`,
    fullLineHidden: !full || spectate,
    watchFirst: spectate || full,
    joinLabel: full ? 'Join when a slot opens' : spectate ? 'Join if a slot opens · needs your ROM' : 'Join the room',
    watchLabel: spectate || full ? 'Watch' : 'Watch instead',
    joinHint: spectate ? `needs your own ${rom} ROM` : `needs your own ${rom} ROM (.z64 / .n64 / .v64 / .zip)`,
    next: spectate
      ? "What happens next: you'll see the game as it plays, with sound. If a slot opens, you can take it with your own ROM."
      : room.status === 'playing'
        ? `What happens next: pick a name and drop your ROM; you join ${host ? `${host}'s` : 'the'} match in progress.`
        : `What happens next: pick a name, drop your ROM, wait for ${host || 'the host'} to press Start.`,
    joinHref: buildPlayLink(invite.code, { sfu: invite.sfu }),
    watchHref: buildPlayLink(invite.code, { spectate: true, sfu: invite.sfu }),
    timerHidden: true,
    timerText: '',
    returning: false,
    polling: true,
  };
}
