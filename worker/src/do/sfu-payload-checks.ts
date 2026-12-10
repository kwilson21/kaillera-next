import { CF_SESSION_ID_REGEX } from './room-do-storage.ts';

const CF_SCOPED_SESSION_PATH_REGEX =
  /^sessions\/([A-Za-z0-9_-]{4,128})\/(?:datachannels\/(?:new|establish)|tracks\/new|renegotiate)$/;

const SDP_DIRECTION_RE = /^a=(sendrecv|sendonly|recvonly|inactive)\s*$/i;

export interface ExtractedRemoteSessions {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly remoteSessionIds: readonly string[];
}

export interface ExtractedRemoteTracks extends ExtractedRemoteSessions {
  readonly hasPublishTrack: boolean;
  readonly hasSessionDescription: boolean;
}

/** Extract Cloudflare Realtime `sessionId` from session-scoped signalling subpaths; `null` for `sessions/new`. */
export function extractCfSessionId(subpath: string): string | null {
  return CF_SCOPED_SESSION_PATH_REGEX.exec(subpath.replace(/^\/+/, ''))?.[1] ?? null;
}

/** Parse and validate `sessionId` from a 2xx Cloudflare Realtime `/sessions/new` JSON response. */
export function parseCfSessionIdFromResponse(bodyText: string): string | null {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed !== 'object' || parsed === null || !('sessionId' in parsed)) return null;
    const raw = parsed.sessionId;
    return typeof raw === 'string' && CF_SESSION_ID_REGEX.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Parse CF `/datachannels/new` JSON and extract validated `location: 'remote'` sessionIds; fail-closed on malformed payloads. */
export function extractRemoteCfSessionIds(bodyText: string): ExtractedRemoteSessions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: 'Malformed JSON in DataChannel allocation body', remoteSessionIds: [] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'Invalid DataChannel allocation payload', remoteSessionIds: [] };
  }
  if (!('dataChannels' in parsed) || parsed.dataChannels === undefined) {
    return { ok: true, reason: null, remoteSessionIds: [] };
  }
  if (!Array.isArray(parsed.dataChannels) || parsed.dataChannels.length > 16) {
    return { ok: false, reason: 'Invalid dataChannels array', remoteSessionIds: [] };
  }
  const ids = new Set<string>();
  for (const item of parsed.dataChannels) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: 'Invalid DataChannel descriptor', remoteSessionIds: [] };
    }
    const loc = 'location' in item ? item.location : undefined;
    if (loc !== undefined && loc !== 'local' && loc !== 'remote') {
      return { ok: false, reason: 'Invalid DataChannel location', remoteSessionIds: [] };
    }
    if (loc === 'remote') {
      const sid = 'sessionId' in item ? item.sessionId : undefined;
      if (typeof sid !== 'string' || !CF_SESSION_ID_REGEX.test(sid)) {
        return { ok: false, reason: 'Invalid remote SFU sessionId', remoteSessionIds: [] };
      }
      ids.add(sid);
    }
  }
  return { ok: true, reason: null, remoteSessionIds: [...ids] };
}

/** Parse CF `/tracks/new` JSON, extracting `location: 'remote'` sessionIds and flagging any local/publish intent. */
export function extractRemoteTrackChecks(bodyText: string): ExtractedRemoteTracks {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      reason: 'Malformed JSON in track allocation body',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription: false,
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'Invalid track allocation payload',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription: false,
    };
  }
  const hasSessionDescription = 'sessionDescription' in parsed && parsed.sessionDescription !== undefined;
  if (!('tracks' in parsed) || parsed.tracks === undefined) {
    return { ok: true, reason: null, remoteSessionIds: [], hasPublishTrack: false, hasSessionDescription };
  }
  if (!Array.isArray(parsed.tracks) || parsed.tracks.length > 16) {
    return {
      ok: false,
      reason: 'Invalid tracks array',
      remoteSessionIds: [],
      hasPublishTrack: false,
      hasSessionDescription,
    };
  }
  const ids = new Set<string>();
  let hasPublishTrack = false;
  for (const item of parsed.tracks) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return {
        ok: false,
        reason: 'Invalid track descriptor',
        remoteSessionIds: [],
        hasPublishTrack: false,
        hasSessionDescription,
      };
    }
    const loc = 'location' in item ? item.location : undefined;
    if (loc !== undefined && loc !== 'local' && loc !== 'remote') {
      return {
        ok: false,
        reason: 'Invalid track location',
        remoteSessionIds: [],
        hasPublishTrack: false,
        hasSessionDescription,
      };
    }
    if (loc !== 'remote') {
      hasPublishTrack = true;
    } else {
      const sid = 'sessionId' in item ? item.sessionId : undefined;
      if (typeof sid !== 'string' || !CF_SESSION_ID_REGEX.test(sid)) {
        return {
          ok: false,
          reason: 'Invalid remote SFU sessionId',
          remoteSessionIds: [],
          hasPublishTrack,
          hasSessionDescription,
        };
      }
      ids.add(sid);
    }
  }
  return { ok: true, reason: null, remoteSessionIds: [...ids], hasPublishTrack, hasSessionDescription };
}

export interface SpectatorSdpValidation {
  readonly ok: boolean;
  readonly reason: string | null;
}

type SdpDirection = 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';

function hasOnlyReadOnlyMediaSections(sdp: string): boolean {
  let sessionDir: SdpDirection = 'sendrecv';
  let inMedia = false;
  let mediaCount = 0;
  let mediaDir: SdpDirection | null = null;
  const finishMedia = (): boolean => {
    const effective = mediaDir ?? sessionDir;
    return effective === 'recvonly' || effective === 'inactive';
  };
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('m=')) {
      if (inMedia && !finishMedia()) return false;
      inMedia = true;
      mediaCount += 1;
      mediaDir = null;
      continue;
    }
    const dirMatch = SDP_DIRECTION_RE.exec(line);
    if (!dirMatch) continue;
    const rawDir = (dirMatch[1] ?? '').toLowerCase();
    const dir: SdpDirection =
      rawDir === 'recvonly' || rawDir === 'inactive' || rawDir === 'sendonly' ? rawDir : 'sendrecv';
    if (!inMedia) {
      if (dir === 'sendonly' || dir === 'sendrecv') return false;
      sessionDir = dir;
    } else {
      if (mediaDir !== null) return false;
      mediaDir = dir;
    }
  }
  if (inMedia && !finishMedia()) return false;
  return mediaCount > 0;
}

/** Validate spectator `/renegotiate` payload: valid `offer`/`answer` SDP where every `m=` section resolves to `recvonly` or `inactive` (RFC 8866 §6.7). */
export function validateSpectatorRenegotiateSdp(bodyText: string): SpectatorSdpValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: 'Malformed JSON in renegotiate body' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || !('sessionDescription' in parsed)) {
    return { ok: false, reason: 'Spectator renegotiate requires sessionDescription' };
  }
  const sd = parsed.sessionDescription;
  if (typeof sd !== 'object' || sd === null || Array.isArray(sd)) {
    return { ok: false, reason: 'Invalid sessionDescription in renegotiate body' };
  }
  const sdType = 'type' in sd ? sd.type : undefined;
  const sdp = 'sdp' in sd ? sd.sdp : undefined;
  if ((sdType !== 'offer' && sdType !== 'answer') || typeof sdp !== 'string' || sdp.trim().length === 0) {
    return { ok: false, reason: 'Invalid SDP type or body for spectator renegotiate' };
  }
  if (!hasOnlyReadOnlyMediaSections(sdp)) {
    return { ok: false, reason: 'Spectators cannot negotiate send-capable or undirected SDP' };
  }
  return { ok: true, reason: null };
}
