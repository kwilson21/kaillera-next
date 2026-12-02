/**
 * Messages peers send each other: over the WebRTC DataChannels, and through
 * the Socket.IO events the server only forwards (`data-message`,
 * `webrtc-signal`, `rom-signal`).
 */
import { GameMode, RenegotiateRequest } from './protocol.ts';
import { issueFinder, makeDecoder, s, type WirePayload } from './wire.ts';
import { decodeOwnerProof, OWNER_PROOF_REPLY, OWNER_PROOF_REQUEST } from './owner-proof-wire.ts';

// ── control strings ─────────────────────────────────────────────────────────

const INT = String.raw`-?\d+`;
const HEX = '[0-9a-f]';

/**
 * The colon-separated control strings, by channel and prefix. Each pattern is
 * the whole message after the prefix; a bare word has an empty one.
 */
const TEXT_GRAMMAR = {
  lockstep: {
    ready: '',
    'emu-ready': '',
    'late-join-pause': '',
    'late-join-resume': '',
    'late-join-ready': '',
    'late-joiner': '',
    'join-the-start': '',
    leaving: '',
    'peer-resumed': '',
    roster: `:${INT}:(?:\\d+(?:,\\d+)*)?`,
    'left-out': ':\\d+',
    unreachable: ':\\d+',
    'menu-ready': `:${INT}:${INT}`,
    resend: `:${INT}`,
    'inputs-settled': `:${INT}`,
    'recovery-settled': `:${INT}:\\d+`,
    dropped: ':(?:desync|host)',
    'rb-check': `:${INT}:${INT}(?::${INT})?`,
    'rb-blocks': `:${INT}:(?:${HEX}{8})*`,
    'rb-regions': `:${INT}:(?:${HEX}+(?:,${HEX}+)*)?`,
    'rb-subhash': `:${INT}:${INT}:(?:${HEX}+(?:,${HEX}+)*)?`,
    'rb-delay': `:${INT}`,
    'rb-transport': ':(?:reliable|unreliable)',
    'rb-init-frame': `:${INT}`,
    'sync-request-full': '',
    'sync-request-full-at': `:${INT}`,
    'sync-request-id': ':\\d+',
    phase: `:${INT}:${INT}:${INT}`,
    'sync-hash': `:${INT}:${INT}`,
    'sync-request': '',
    'sync-request-regions': '',
    'sync-request-at': `:${INT}`,
  },
  'sync-state': {
    'sync-start': `:${INT}:\\d+:[01]:[01]`,
    'sync-regions-start': `:${INT}:\\d+`,
    'sync-answer-id': ':\\d+',
    'sync-recovery-id': ':\\d+',
    'sync-extras': `:(?:\\d+(?:,\\d+)*)?:(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?`,
    'sync-request-full': '',
    'sync-request-id': ':\\d+',
  },
} as const;

export type PeerChannel = keyof typeof TEXT_GRAMMAR;

const compiled = new Map<string, RegExp>();
for (const [channel, grammar] of Object.entries(TEXT_GRAMMAR)) {
  for (const [kind, rest] of Object.entries(grammar))
    compiled.set(`${channel} ${kind}`, new RegExp(`^${kind}${rest}$`));
}

/** `rb-check:1:2:3` is of kind `rb-check`; `ready` of kind `ready`. */
export const textKind = (text: string): string => {
  const colon = text.indexOf(':');
  return colon < 0 ? text : text.slice(0, colon);
};

// ── JSON messages on a DataChannel ──────────────────────────────────────────

const DelayProbe = s.struct({ ts: s.number() });

const LockstepReady = s.struct({
  delay: s.number(),
  extraDelay: s.optional(s.number()),
  caps: s.optional(s.record(s.unknown)),
});

const Digest = s.struct({
  frame: s.number(),
  hashes: s.array(s.number()),
  replayMeta: s.optional(s.nullOr(s.record(s.unknown))),
});

const Empty = s.struct({});

const RomResume = s.struct({ offset: s.number() });

const RomHeader = s.struct({
  name: s.string(),
  size: s.number(),
  hash: s.optional(s.nullOr(s.string())),
});

// ── data-message: relayed by the server, built by a peer ────────────────────

const Encoded = s.string();
const Sidecar = s.optional(s.nullOr(s.unknown));

const SaveState = s.struct({
  frame: s.number(),
  data: Encoded,
  stateFormat: s.optional(s.string()),
  sourceRuntimeFamily: s.optional(s.string()),
  saveRam: s.optional(s.nullOr(Encoded)),
  hiddenWords: Sidecar,
  audioFifo: Sidecar,
});

const LateJoinState = s.struct({
  targetSid: s.string(),
  frame: s.number(),
  data: Encoded,
  effectiveDelay: s.optional(s.number()),
  cEngine: s.optional(s.boolean),
  rbTransport: s.optional(s.string()),
  rngValues: Sidecar,
  saveRam: s.optional(s.nullOr(Encoded)),
  hiddenWords: Sidecar,
  audioFifo: Sidecar,
  inputBridge: Sidecar,
});

const SyncStateSocket = s.struct({
  targetSid: s.string(),
  senderSid: s.string(),
  frame: s.number(),
  full: s.boolean,
  proactive: s.boolean,
  reason: s.string(),
  rawSize: s.number(),
  compressedSize: s.number(),
  data: Encoded,
  requestId: s.optional(s.number()),
  hiddenWords: s.optional(s.array(s.number())),
  hle: s.optional(s.string()),
});

/** JSON messages by where they travel and their `type`. */
const JSON_MESSAGES = {
  lockstep: {
    'delay-ping': DelayProbe,
    'delay-pong': DelayProbe,
    'lockstep-ready': LockstepReady,
    digest: Digest,
    'rom-accepted': Empty,
    'save-state': SaveState,
    'late-join-state': LateJoinState,
  },
  'rom-transfer': {
    'rom-resume': RomResume,
    'rom-header': RomHeader,
    'rom-complete': Empty,
  },
  'data-message': {
    'mode-select': s.struct({ mode: GameMode }),
    'rom-accepted': s.struct({ sender: s.string() }),
    'save-state': SaveState,
    'late-join-state': LateJoinState,
    'request-late-join': s.struct({ requesterSid: s.string(), delay: s.optional(s.number()) }),
    'sync-request-full-socket': s.struct({
      targetSid: s.string(),
      requesterSid: s.string(),
      reason: s.string(),
      frame: s.number(),
      requestId: s.optional(s.number()),
    }),
    'sync-state-socket': SyncStateSocket,
    'late-join-ready': s.struct({ senderSid: s.string() }),
    'streaming-late-join-ready': s.struct({ senderSid: s.string(), isSpectator: s.boolean }),
  },
} as const;

export type JsonRoute = keyof typeof JSON_MESSAGES;

const jsonFinders = new Map<string, (data: WirePayload) => string | null>();
for (const [route, messages] of Object.entries(JSON_MESSAGES)) {
  for (const [type, schema] of Object.entries(messages)) jsonFinders.set(`${route} ${type}`, issueFinder(schema));
}

/** One peer message, named for a report: where it travelled and what kind it is. */
export type PeerVerdict = {
  /** `lockstep rb-check`, `data-message save-state`, ... */
  readonly kind: string;
  /** What is wrong, or null. Names the kind or a path, never a value. */
  readonly issue: string | null;
};

const decodeTyped = makeDecoder(s.struct({ type: s.string() }));

const typeOf = (message: WirePayload): string | null => {
  const typed = decodeTyped(message);
  return typed.ok ? typed.value.type : null;
};

/** A parsed JSON message that travelled on `route`. */
export const checkPeerJson = (route: JsonRoute, message: WirePayload): PeerVerdict => {
  const type = typeOf(message);
  if (type === null) return { kind: `${route} (no type)`, issue: 'Expected an object with a string "type"' };
  if (route === 'data-message' && (type === OWNER_PROOF_REQUEST || type === OWNER_PROOF_REPLY))
    return { kind: `${route} ${type}`, issue: decodeOwnerProof(message) ? null : 'Invalid bounded owner proof' };
  const find = jsonFinders.get(`${route} ${type}`);
  if (find === undefined) return { kind: `${route} (unknown type)`, issue: 'Unknown message type' };
  return { kind: `${route} ${type}`, issue: find(message) };
};

/** A string a DataChannel delivered: a control string, or JSON text. */
export const checkPeerText = (channel: PeerChannel | 'rom-transfer', text: string): PeerVerdict => {
  if (text.startsWith('{')) {
    if (channel === 'sync-state') return { kind: `${channel} (json)`, issue: 'This channel carries no JSON' };
    let message: WirePayload;
    try {
      message = JSON.parse(text);
    } catch {
      return { kind: `${channel} (json)`, issue: 'Not valid JSON' };
    }
    return checkPeerJson(channel, message);
  }
  if (channel === 'rom-transfer') return { kind: `${channel} (text)`, issue: 'This channel carries only JSON text' };
  const pattern = compiled.get(`${channel} ${textKind(text)}`);
  if (pattern === undefined) return { kind: `${channel} (unknown)`, issue: 'Unknown control string' };
  const kind = `${channel} ${textKind(text)}`;
  return { kind, issue: pattern.test(text) ? null : `Does not match ${pattern.source}` };
};

// ── webrtc-signal and rom-signal: rebuilt by the server from a peer's keys ───

const SessionDescription = s.struct({ type: s.string(), sdp: s.optional(s.string()) });

const SignalRelay = s.struct({
  sender: s.string(),
  target: s.string(),
  offer: s.optional(SessionDescription),
  answer: s.optional(SessionDescription),
  candidate: s.optional(s.nullOr(s.record(s.unknown))),
  reconnect: s.optional(s.boolean),
  startupReconnect: s.optional(s.boolean),
  attemptId: s.optional(s.struct({ page: s.string(), attempt: s.number() })),
});

const signalRelayIssue = issueFinder(SignalRelay);
const renegotiateIssue = issueFinder(RenegotiateRequest);
const senderIssue = issueFinder(s.struct({ sender: s.string() }));

/**
 * A relayed Socket.IO event. Null for an event that is not a relay.
 * `webrtc-signal` is also the one event the server sends for itself (to a new
 * room owner), which carries no `sender`.
 */
export const checkRelay = (event: string, data: WirePayload): PeerVerdict | null => {
  if (event === 'data-message') return checkPeerJson('data-message', data);
  if (event === 'rom-signal') return { kind: event, issue: signalRelayIssue(data) };
  if (event === 'webrtc-signal') {
    const fromServer = senderIssue(data) !== null && renegotiateIssue(data) === null;
    return fromServer
      ? { kind: `${event} (renegotiate)`, issue: null }
      : { kind: event, issue: signalRelayIssue(data) };
  }
  return null;
};
