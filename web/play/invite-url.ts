const ROOM_CODE_RE = /^[A-Za-z0-9]{3,16}$/;

export interface BuildInviteUrlOptions {
  readonly origin: string;
  readonly roomCode: string;
  readonly spectate?: boolean | undefined;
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
 * Pure invite URL builder matching prod `/join?room=CODE[&spectate=1]` (`web/src/landing/join.ts`).
 * Never emits a `game` query parameter and injects `origin` cleanly without touching globals.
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
  return url.toString();
}

/** Returns Play and Watch invite entries matching production copy labels and share titles. */
export function buildInviteLinks(origin: string, roomCode: string): InviteLinks {
  return {
    play: {
      url: buildInviteUrl({ origin, roomCode }),
      label: 'Play link',
      shareTitle: 'Join my game on Kaillera Next',
    },
    watch: {
      url: buildInviteUrl({ origin, roomCode, spectate: true }),
      label: 'Watch link',
      shareTitle: 'Watch my game on Kaillera Next',
    },
  };
}
