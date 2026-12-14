/**
 * Messages peers send each other: over the WebRTC DataChannels, and through
 * the Socket.IO events the server only forwards (`data-message`,
 * `webrtc-signal`, `rom-signal`).
 */
import { CHECKPOINT_MESSAGE, decodeCheckpoint } from './checkpoint-wire.ts';
import { PACKED_DIGEST_TYPE, PackedDesyncDigest } from './desync-digest.ts';
import { MatchSaveMeta } from './match-save.ts';
import { decodeOwnerProof, OWNER_PROOF_REPLY, OWNER_PROOF_REQUEST } from './owner-proof-wire.ts';
import { GameMode, RenegotiateRequest } from './protocol.ts';
import { issueFinder, makeDecoder, s, type WirePayload } from './wire.ts';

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
    // roster-mask:<frame>  the host schedules the controller mask of the roster
    // of that frame, sent just before it (specs/controller_mask.qnt). A page
    // from before it drops it unread and applies the roster at once.
    'roster-mask': `:${INT}`,
    // roster-cut:<frame>:<slot>:<cut tag>:<first tag>:<b,lx,ly,cx,cy>;...  the
    // host's cut of a player that roster removes, sent just before its
    // roster-mask and only with it (specs/removed_input.qnt): neutral from the
    // cut tag, the host's inputs from the first tag up to it.
    'roster-cut': `:${INT}:\\d+:${INT}:${INT}:(?:${INT}(?:,${INT}){4}(?:;${INT}(?:,${INT}){4})*)?`,
    // left-out:<slot>  the host left that player out of the start; it joins late (specs/start_group.qnt)
    'left-out': ':\\d+',
    unreachable: ':\\d+',
    'menu-ready': `:${INT}:${INT}`,
    resend: `:${INT}`,
    'inputs-settled': `:${INT}`,
    'recovery-settled': `:${INT}:\\d+`,
    dropped: ':(?:desync|host)',
    // rb-check:<frame>:<gameplay hash>[:<game state hash>]  Read but no longer
    // sent: from a page before rb-final, of a frame that may still be rolled
    // back. A current page ignores it.
    'rb-check': `:${INT}:${INT}(?::${INT})?`,
    // rb-final:<frame>:<gameplay hash>:<game state hash>  of a frame the sender
    // can no longer roll back (web/src/rb-check.ts, specs/rb_check.qnt)
    'rb-final': `:\\d+:\\d+:\\d+`,
    // rb-blocks:<frame>:<8 hex digits per block, no separator>
    'rb-blocks': `:${INT}:(?:${HEX}{8})*`,
    'rb-regions': `:${INT}:(?:${HEX}+(?:,${HEX}+)*)?`,
    'rb-subhash': `:${INT}:${INT}:(?:${HEX}+(?:,${HEX}+)*)?`,
    'rb-delay': `:${INT}`,
    // The host announces reliable before dual for pages that only recognize the two single-channel modes.
    'rb-transport': ':(?:reliable|unreliable|dual)',
    'rb-init-frame': `:${INT}`,
    'reconnect-sync-request-v1': ':\\d+',
    'sync-request-full': '',
    'sync-request-manual': '',
    'sync-request-full-at': `:${INT}`,
    'sync-request-id': ':\\d+',
    'sync-base-ack': ':\\d+',
    phase: `:${INT}:${INT}:${INT}`,
    'sync-hash': `:${INT}:${INT}`,
    'sync-request': '',
    'sync-request-regions': '',
    'sync-request-at': `:${INT}`,
  },
  'sync-state': {
    // sync-base-id:<baseId>:<nextBaseId> (sent ordered immediately before sync-start)
    'sync-base-id': ':\\d+:\\d+',
    // sync-start:<frame>:<chunks>:<full 0|1>:<proactive 0|1>
    'sync-start': `:${INT}:\\d+:(?:[01]:[01]|1:0:[1-9]\\d*)`,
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
  fixedDelay: s.optional(s.number()),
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
  matchId: s.optional(s.string()),
  returnState: s.optional(s.struct({ ...MatchSaveMeta.fields, seal: s.string() })),
  frame: s.number(),
  data: Encoded,
  stateFormat: s.optional(s.string()),
  sourceRuntimeFamily: s.optional(s.string()),
  saveRam: s.optional(s.nullOr(Encoded)),
  hiddenWords: Sidecar,
  audioFifo: Sidecar,
  // Startup KNS4 omits the RSP HLE plugin state. Older hosts omit it.
  hle: s.optional(Encoded),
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
  // The host's controller-present mask schedule from `frame` on
  // (controller-mask-schedule.ts, MaskScheduleWire); absent from an older host.
  controllerMasks: Sidecar,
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
  // The request this state answers; absent when it answers none.
  requestId: s.optional(s.number()),
  reconnectProofFor: s.optional(s.number()),
  reconnectMatch: s.optional(s.string()),
  baseId: s.optional(s.number()),
  nextBaseId: s.optional(s.number()),
  // The hidden words and RSP HLE state (base64) taken with it; absent from an
  // older host, and from a core without the exports.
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
    [PACKED_DIGEST_TYPE]: PackedDesyncDigest,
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
    // delay: the joiner's delay from its RTT samples to the host, for a match at 0 its join moves to a match delay.
    'request-late-join': s.struct({
      requesterSid: s.string(),
      delay: s.optional(s.number()),
      // What the joiner can do; absent from an older page (controller-mask-schedule.ts, MASK_CAP).
      caps: s.optional(s.record(s.unknown)),
    }),
    'sync-request-full-socket': s.struct({
      targetSid: s.string(),
      requesterSid: s.string(),
      reason: s.string(),
      frame: s.number(),
      // The request's number; absent from a page that does not number them.
      requestId: s.optional(s.number()),
    }),
    'reconnect-sync-request-v1-socket': s.struct({
      targetSid: s.string(),
      requesterSid: s.string(),
      matchId: s.string(),
      requestId: s.number(),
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
  if (route === 'data-message' && type === CHECKPOINT_MESSAGE)
    return { kind: CHECKPOINT_MESSAGE, issue: decodeCheckpoint(message) ? null : 'Invalid checkpoint message' };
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
