/**
 * DOM-free decisions for the v2 `/join` invite page (Stage 3 S2). Mirrors the prod landing invite
 * (`web/src/landing/join.ts`) wording, minus the server-wake flow: the Worker is always up.
 */
import type { RoomLookup } from './join-io.ts';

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
  readonly spectate?: boolean;
  readonly sfu?: string | null;
}

/**
 * The v2 room page link. Spectators use `role=spectator` (what `parsePlayLaunchParams` reads, not the
 * legacy `spectate=1`), and the provider choice is kept: `?sfu=` survives the hop (#574).
 */
export function buildPlayLink(code: string, opts: PlayLinkOptions = {}): string {
  const params = new URLSearchParams({ room: code });
  if (opts.spectate === true) params.set('role', 'spectator');
  if (opts.sfu === 'cloudflare-realtime' || opts.sfu === 'livekit') params.set('sfu', opts.sfu);
  return `/play/play-v2.html?${params.toString()}`;
}

export type JoinStateKind = 'waiting' | 'full' | 'closed' | 'unsupported' | 'invalid';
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
  /** The page keeps asking the server while the room is open (or the server could not be reached). */
  readonly polling: boolean;
}

export interface JoinInput {
  readonly invite: InviteParams;
  readonly room: RoomLookup | null;
  readonly supported: boolean;
  readonly lookupFailed: boolean;
}

const GAMES: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['ssb64', ['Super Smash Bros. 64', 'SSB64']],
  ['smash-remix', ['Smash Remix', 'Smash Remix']],
]);

export function evaluateJoinState(input: JoinInput): JoinState {
  const { invite, room } = input;
  const gone = (kind: JoinStateKind, title: string, line: string, polling = false): JoinState => ({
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
    polling,
  });
  if (invite.code === '')
    return gone('invalid', "This invite link isn't valid.", 'Ask for a new link, or open your own.');
  if (!input.supported)
    return gone('unsupported', "This browser can't run the game.", 'Open this link in Safari or Chrome.');
  if (input.lookupFailed) return gone('closed', "Can't reach the room right now.", 'Checking again shortly…', true);
  if (room === null || room.closed || room.status === 'closed') {
    const host = (room?.host_name ?? '').trim();
    const gonePart =
      room === null ? 'This room has closed.' : host ? `${host}'s room has closed.` : 'This room has closed.';
    return gone(
      'closed',
      gonePart,
      host
        ? `Rooms live only while someone's in them. Ask ${host} for a new link, or open your own.`
        : "Rooms live only while someone's in them. Ask for a new link, or open your own.",
    );
  }
  const [gameName, rom] = GAMES.get(room.game_id ?? '') ?? [room.romName || 'A retro game', "copy of the host's"];
  const host = (room.host_name ?? '').trim();
  const full = room.player_count >= room.max_players;
  const spectate = invite.spectate;
  const status = room.status === 'playing' ? 'in game' : full ? 'full' : 'waiting for players';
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
    facts: ` ${room.player_count} of ${room.max_players} in the room · ${status}`,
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
    polling: true,
  };
}
