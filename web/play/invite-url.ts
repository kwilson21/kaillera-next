import type { SfuProviderKind } from '../transport/sfu-adapter.ts';

const ROOM_CODE_RE = /^[A-Za-z0-9]{3,16}$/;

export interface BuildInviteUrlOptions {
  readonly origin: string;
  readonly roomCode: string;
  readonly spectate?: boolean | undefined;
  readonly sfuProvider?: SfuProviderKind | undefined;
}

export interface InviteLinkEntry {
  readonly url: string;
  readonly label: string;
  readonly shareTitle: string;
}

export interface InviteLinks {
  readonly play: InviteLinkEntry;
  readonly watch: InviteLinkEntry;
}

/**
 * Pure invite URL builder targeting `/join?room=CODE[&spectate=1][&sfu=livekit]`.
 */
export function buildInviteUrl(opts: BuildInviteUrlOptions): string {
  const roomCode = opts.roomCode.trim();
  if (!ROOM_CODE_RE.test(roomCode)) {
    throw new Error(`Invalid room code for invite URL: "${opts.roomCode}"`);
  }
  const url = new URL('/join', opts.origin);
  url.searchParams.set('room', roomCode);
  if (opts.spectate === true) {
    url.searchParams.set('spectate', '1');
  }
  if (opts.sfuProvider === 'livekit') {
    url.searchParams.set('sfu', 'livekit');
  }
  return url.toString();
}

export interface OptionalInviteUrlOptions {
  readonly origin?: string | undefined;
  readonly roomCode?: string | undefined;
  readonly spectate?: boolean | undefined;
  readonly sfuProvider?: SfuProviderKind | undefined;
}

/** Builds an invite URL or returns `null` when `origin`/`roomCode` is missing or invalid. */
export function tryBuildInviteUrl(opts: OptionalInviteUrlOptions): string | null {
  if (!opts.origin || !opts.roomCode) return null;
  try {
    return buildInviteUrl({
      origin: opts.origin,
      roomCode: opts.roomCode,
      spectate: opts.spectate,
      sfuProvider: opts.sfuProvider,
    });
  } catch {
    return null;
  }
}

function buildDirectSpectateUrl(opts: OptionalInviteUrlOptions): string | null {
  if (!opts.origin || !opts.roomCode) return null;
  const roomCode = opts.roomCode.trim();
  if (!ROOM_CODE_RE.test(roomCode)) return null;
  try {
    const url = new URL('/play/play-v2.html', opts.origin);
    url.searchParams.set('room', roomCode);
    url.searchParams.set('role', 'spectator');
    if (opts.sfuProvider === 'livekit') {
      url.searchParams.set('sfu', 'livekit');
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** Navigates directly to the in-page spectator URL when `origin`/`roomCode` is valid; otherwise a no-op. */
export function navigateToSpectate(
  opts: OptionalInviteUrlOptions & { readonly navigate?: ((url: string) => void) | undefined },
): boolean {
  const url = buildDirectSpectateUrl(opts);
  if (!url) return false;
  const go = opts.navigate ?? ((target: string) => globalThis.location?.assign?.(target));
  go(url);
  return true;
}

/** Returns Play and Watch invite entries matching production copy labels and share titles. */
export function buildInviteLinks(origin: string, roomCode: string, sfuProvider?: SfuProviderKind): InviteLinks {
  return {
    play: {
      url: buildInviteUrl({ origin, roomCode, sfuProvider }),
      label: 'Play link',
      shareTitle: 'Join my game on Kaillera Next',
    },
    watch: {
      url: buildInviteUrl({ origin, roomCode, spectate: true, sfuProvider }),
      label: 'Watch link',
      shareTitle: 'Watch my game on Kaillera Next',
    },
  };
}
