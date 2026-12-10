import { CF_SESSION_ID_REGEX } from './room-do-storage.ts';

const CF_SCOPED_SESSION_PATH_REGEX =
  /^sessions\/([A-Za-z0-9_-]{4,128})\/(?:datachannels\/(?:new|establish)|tracks\/new|renegotiate)$/;

const SEND_DIRECTION_SDP_RE = /^a=(?:sendonly|sendrecv)\b/im;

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

/** Validate spectator `/renegotiate` payload: valid `offer`/`answer` SDP with zero send-capable direction lines. */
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
  if (SEND_DIRECTION_SDP_RE.test(sdp)) {
    return { ok: false, reason: 'Spectators cannot negotiate send-capable SDP' };
  }
  return { ok: true, reason: null };
}
