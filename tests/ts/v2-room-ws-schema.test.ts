import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { before, describe, it, mock } from 'node:test';
import { z } from 'zod';
import { DISCONNECT_GRACE_S, SEAL_REPORT_DEADLINE_S, WIRE_VERSION } from '../../shared/constants.ts';
import type { ControlRtcSignal } from '../../shared/protocol/control-schemas.ts';
import {
  ClientWsMessageSchema,
  RoomViewSchema,
  type ClientWsMessage,
  type RoomView,
} from '../../shared/protocol/room-schemas.ts';
import {
  RoomWsClient,
  ServerWsMessageSchema,
  parseServerWsMessage,
  type MinimalWebSocket,
  type ServerWsMessage,
} from '../../web/transport/room-ws-client.ts';
import {
  RoomDO,
  RoomDOController,
  type RoomDurableObjectStateLike,
  type RoomSocketAttachment,
  type WorkerWebSocketLike,
} from '../../worker/src/do/room-do.ts';

/**
 * Client <-> RoomDO wire contract (server -> client direction).
 *
 * Every frame below is produced by the REAL `RoomDO` (`worker/src/do/room-do-binding.ts`) through its
 * `webSocketMessage` / `webSocketClose` / `alarm` entry points, i.e. exactly what a browser socket receives.
 * Nothing is hand-typed JSON except the deliberately malformed negative cases, and those are derived from real frames.
 */

type ServerMessageType = ServerWsMessage['type'];
type ServerMessageOf<T extends ServerMessageType> = Extract<ServerWsMessage, { readonly type: T }>;
type JoinMessage = Extract<ClientWsMessage, { readonly type: 'join' }>;

const T0 = 1_750_000_000_000;
const SIGNING_SECRET = 'schema-test-signing-secret-at-least-32-bytes!';
const ROM_SHA = '15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d';
const RawTypeSchema = z.looseObject({ type: z.string() });

function rawType(raw: string): string {
  return RawTypeSchema.parse(JSON.parse(raw)).type;
}

function isMessageOfType<T extends ServerMessageType>(msg: ServerWsMessage, type: T): msg is ServerMessageOf<T> {
  return msg.type === type;
}

/** Narrow a parsed message to one member of the union, failing the test with context otherwise. */
function pick<T extends ServerMessageType>(msg: ServerWsMessage | null | undefined, type: T): ServerMessageOf<T> {
  if (msg !== null && msg !== undefined && isMessageOfType(msg, type)) return msg;
  return assert.fail(
    `expected a parsed '${type}' message, got ${msg === null ? 'an unparsable frame' : String(msg?.type)}`,
  );
}

function joinMsg(
  pid: string,
  name: string,
  role: 'player' | 'spectator',
  reconnectToken: string | null,
  sfuOnlyPreferred = false,
): ClientWsMessage {
  const msg: JoinMessage = {
    type: 'join',
    wireVersion: WIRE_VERSION,
    pid,
    name,
    role,
    sfuOnlyPreferred,
    capabilities: [],
  };
  if (reconnectToken !== null) msg.reconnectToken = reconnectToken;
  return msg;
}

interface RecordedFrame {
  readonly step: string;
  readonly raw: string;
}

interface MockSocket extends WorkerWebSocketLike {
  readonly sent: string[];
  attachment: RoomSocketAttachment | null;
}

/** Real `RoomDO` over mock hibernation sockets; records every frame the server puts on any socket. */
class RoomHarness {
  readonly frames: RecordedFrame[] = [];
  readonly replies = new Map<string, ServerWsMessage | null>();
  private readonly sockets: MockSocket[] = [];
  private step = 'setup';
  readonly room: RoomDO;

  constructor() {
    const state: RoomDurableObjectStateLike = {
      storage: {},
      async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
        return callback();
      },
      acceptWebSocket: () => {},
      getWebSockets: () => this.sockets,
    };
    this.room = new RoomDO(state, { TOKEN_SIGNING_SECRET: SIGNING_SECRET, ENVIRONMENT: 'test' });
  }

  async allocate(roomId: string): Promise<void> {
    const res = await this.room.fetch(
      new Request('https://room.internal/allocate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          roomName: 'Schema Arena',
          mode: 'rollback',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
        }),
      }),
    );
    assert.equal(res.status, 201);
  }

  connect(): MockSocket {
    const sock: MockSocket = {
      sent: [],
      attachment: null,
      send: (data: string) => {
        sock.sent.push(data);
        this.frames.push({ step: this.step, raw: data });
      },
      close: () => {},
      serializeAttachment: (att: RoomSocketAttachment) => {
        sock.attachment = att;
      },
      deserializeAttachment: () => sock.attachment,
    };
    this.sockets.push(sock);
    return sock;
  }

  /** Deliver one client message (or raw text); returns the parsed reply, which is the first new frame on `sock`. */
  async send(step: string, sock: MockSocket, msg: ClientWsMessage | string): Promise<ServerWsMessage | null> {
    this.step = step;
    const sentBefore = sock.sent.length;
    const raw = typeof msg === 'string' ? msg : JSON.stringify(ClientWsMessageSchema.parse(msg));
    await this.room.webSocketMessage(sock, raw);
    const replyRaw = sock.sent[sentBefore];
    assert.ok(replyRaw !== undefined, `${step}: RoomDO sent no reply`);
    const reply = parseServerWsMessage(replyRaw);
    this.replies.set(step, reply);
    return reply;
  }

  async disconnect(step: string, sock: MockSocket): Promise<void> {
    this.step = step;
    await this.room.webSocketClose(sock, 1006, 'gone', false);
    this.sockets.splice(this.sockets.indexOf(sock), 1);
  }

  async alarm(step: string): Promise<void> {
    this.step = step;
    await this.room.alarm();
  }

  reply(step: string): ServerWsMessage | null | undefined {
    return this.replies.get(step);
  }
}

const STEP = {
  join: 'A joins',
  joinSpectator: 'spectator joins',
  claimSlot: 'A claim-slot (falls through to a room-view reply)',
  romReady: 'A rom-ready',
  releaseSlot: 'D release-slot',
  reclaimSlot: 'D claim-slot back from spectator',
  startRejected: 'non-owner start-attempt',
  start: 'owner start-attempt',
  badJson: 'malformed JSON',
  badMessage: 'unknown client message',
  unauthorized: 'spectator seal-report',
  alreadyJoined: 'A joins twice',
  tokenRequired: 'reclaim seat without token',
  tokenInvalid: 'reclaim seat with garbage token',
  seatsFull: 'fifth player joins',
  rejoin: 'B reconnects on a new socket',
  votePending: 'A votes winner 0',
  voteSettled: 'D votes winner 0 (last voter)',
  voteConflict: 'B changes vote to winner 1',
  sealAckPending: 'A seal-report for slot 2',
  sealAckFinal: 'B seal-report for slot 2',
  leaveSpectator: 'spectator leaves',
  endRejected: 'non-host end-attempt',
  endAttempt: 'host end-attempt',
  restartAfterEnd: 'host restarts attempt after end-attempt',
  leaveUnjoined: 'never-joined socket leaves',
  roomMissing: 'join on unallocated room',
} as const;

interface MainScenario {
  readonly harness: RoomHarness;
  readonly aliceFrames: readonly string[];
  readonly aliceToken: string;
  readonly sealAlarmAtMs: number;
}

/** Drives every message type through four seated players, a spectator, a departure + seal collection. */
async function runMainScenario(): Promise<MainScenario> {
  const h = new RoomHarness();
  await h.allocate('SCHEMA1');
  const [sA, sB, sC, sD, sE, sS] = [
    h.connect(),
    h.connect(),
    h.connect(),
    h.connect(),
    h.connect(),
    h.connect(),
  ] as const;

  const joinedA = pick(await h.send(STEP.join, sA, joinMsg('p-a', 'Alice', 'player', null)), 'joined');
  const joinedB = pick(await h.send('B joins', sB, joinMsg('p-b', 'Bob', 'player', null)), 'joined');
  await h.send('C joins', sC, joinMsg('p-c', 'Carol', 'player', null));
  await h.send('D joins', sD, joinMsg('p-d', 'Dave', 'player', null));
  await h.send(STEP.seatsFull, sE, joinMsg('p-e', 'Erin', 'player', null));
  await h.send(STEP.joinSpectator, sS, joinMsg('spec-1', 'Watcher', 'spectator', null));
  assert.ok(joinedA.reconnectToken !== null && joinedB.reconnectToken !== null);

  await h.send(STEP.claimSlot, sA, { type: 'claim-slot', slot: 0 });
  await h.send('B set-name', sB, { type: 'set-name', name: 'Bob' });
  const up = { type: 'update-room-settings' as const, listed: true, captureAllowed: false, romSharing: true };
  await h.send('A settings', sA, { ...up, mode: 'rollback' });
  const rr = { type: 'rom-ready' as const, ready: true, sha256: ROM_SHA, name: 'Smash64.z64', size: 12_582_912 };
  await h.send(STEP.romReady, sA, rr);
  await h.send(STEP.releaseSlot, sD, { type: 'release-slot' });
  await h.send(STEP.reclaimSlot, sD, { type: 'claim-slot', slot: 3 });
  await h.send(STEP.startRejected, sB, {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
  });
  await h.send(STEP.start, sA, {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
  });

  await h.send(STEP.badJson, sA, '{"type":');
  await h.send(STEP.badMessage, sA, JSON.stringify({ type: 'definitely-not-a-client-message' }));
  await h.send(STEP.unauthorized, sS, {
    type: 'seal-report',
    attemptId: 1,
    departedSlot: 2,
    highestContiguousFrame: 5,
  });
  await h.send(STEP.alreadyJoined, sA, joinMsg('p-a', 'Alice', 'player', null));
  await h.send(STEP.tokenRequired, h.connect(), joinMsg('p-a', 'Alice', 'player', null));
  await h.send(STEP.tokenInvalid, h.connect(), joinMsg('p-a', 'Alice', 'player', 'garbage'));

  // B reconnects on a second socket with its reconnect token (the first socket just stays open).
  const sB2 = h.connect();
  await h.send(STEP.rejoin, sB2, joinMsg('p-b', 'Bob', 'player', joinedB.reconnectToken));

  // Match result votes: pending x3, settled on the last voter, then a changed vote locks a conflict.
  const vote = (slot: number): ClientWsMessage => ({
    type: 'match-result',
    attemptId: 1,
    winnerSlot: slot,
    finalFrame: 3600,
  });
  await h.send(STEP.votePending, sA, vote(0));
  await h.send('B votes winner 0', sB2, vote(0));
  await h.send('C votes winner 0', sC, vote(0));
  await h.send(STEP.voteSettled, sD, vote(0));
  await h.send(STEP.voteConflict, sB2, vote(1));

  // C and D leave and never return: 30 s grace, then a seal collection per slot (alarm path).
  await h.disconnect('C disconnects', sC);
  await h.disconnect('D disconnects', sD);
  mock.timers.tick(DISCONNECT_GRACE_S * 1000 + 1);
  const sealAlarmAtMs = Date.now();
  await h.alarm('grace expiry alarm (seal-request x2)');
  await h.send(STEP.sealAckPending, sA, {
    type: 'seal-report',
    attemptId: 1,
    departedSlot: 2,
    highestContiguousFrame: 100,
  });
  await h.send(STEP.sealAckFinal, sB2, {
    type: 'seal-report',
    attemptId: 1,
    departedSlot: 2,
    highestContiguousFrame: 120,
  });
  // Slot 3 never gets a report: the 3 s deadline finalizes it from the alarm path.
  mock.timers.tick(SEAL_REPORT_DEADLINE_S * 1000 + 1);
  await h.alarm('seal deadline alarm (seal-finalized)');

  await h.send(STEP.leaveSpectator, sS, { type: 'leave' });
  // Unicast rtc-signal relay: A -> B2 succeeds (unicast strictly to B2; departed C/D and stale B receive zero frames),
  // while A -> sealed slot 2 returns rtc-signal-ack accepted=false.
  const b2View = pick(await h.send('B2 view check', sB2, { type: 'claim-slot', slot: 1 }), 'room-view').view;
  const epochAb = ((b2View.seats[0]?.seatGeneration ?? 0) + (b2View.seats[1]?.seatGeneration ?? 0)) % 0x1_0000_0000;
  const bSentBefore = sB.sent.length;
  const cSentBefore = sC.sent.length;
  const dSentBefore = sD.sent.length;
  const sSentBefore = sS.sent.length;
  const offerSig: ControlRtcSignal = {
    type: 'rtc-signal',
    attemptId: 1,
    epoch: epochAb,
    probeGeneration: 1,
    fromSlot: 0,
    targetSlot: 1,
    signal: { kind: 'offer', sdp: 'v=0-unicast' },
  };
  await h.send('A sends unicast rtc-signal to B', sA, offerSig);
  const badTargetSig: ControlRtcSignal = { ...offerSig, targetSlot: 2, signal: { kind: 'offer', sdp: 'v=0-nope' } };
  await h.send('A sends rtc-signal to departed C (rejected)', sA, badTargetSig);
  assert.equal(
    sB2.sent.some((raw) => rawType(raw) === 'rtc-signal'),
    true,
    'target socket receives unicast rtc-signal',
  );
  assert.deepEqual(
    [sB.sent.length, sC.sent.length, sD.sent.length, sS.sent.length],
    [bSentBefore, cSentBefore, dSentBefore, sSentBefore],
    'non-recipient sockets (stale B, departed C/D, left spectator) receive ZERO rtc-signal frames',
  );

  await h.send(STEP.endRejected, sB2, { type: 'end-attempt', attemptId: 1 });
  await h.send(STEP.endAttempt, sA, { type: 'end-attempt', attemptId: 1 });
  await h.send(STEP.restartAfterEnd, sA, {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
  });

  await h.send(STEP.leaveUnjoined, h.connect(), { type: 'leave' });

  return { harness: h, aliceFrames: sA.sent, aliceToken: joinedA.reconnectToken, sealAlarmAtMs };
}

/** Second path: seal-request / seal-finalized emitted by the wake-time sweep inside `handleWsMessage`. */
async function runWakeSweepScenario(): Promise<RoomHarness> {
  const h = new RoomHarness();
  await h.allocate('SCHEMA2');
  const [sA, sB, sC] = [h.connect(), h.connect(), h.connect()] as const;
  await h.send('A joins', sA, joinMsg('p-a', 'Alice', 'player', null));
  await h.send('B joins', sB, joinMsg('p-b', 'Bob', 'player', null));
  await h.send('C joins', sC, joinMsg('p-c', 'Carol', 'player', null));
  const rr = { type: 'rom-ready' as const, ready: true, sha256: ROM_SHA, name: 'Smash64.z64', size: 12_582_912 };
  await h.send('A rom-ready', sA, rr);
  await h.send('B rom-ready', sB, rr);
  await h.send('C rom-ready', sC, rr);
  await h.send('A starts', sA, {
    type: 'start-attempt',
    mode: 'rollback',
    delay: 2,
    romSha256: ROM_SHA,
    sessionSaveHash: null,
  });
  await h.disconnect('C disconnects', sC);
  mock.timers.tick(DISCONNECT_GRACE_S * 1000 + 1);
  await h.send('wake: seal-request via message sweep', sA, { type: 'claim-slot', slot: 0 });
  mock.timers.tick(SEAL_REPORT_DEADLINE_S * 1000 + 1);
  await h.send('wake: seal-finalized via message sweep', sA, { type: 'claim-slot', slot: 0 });
  return h;
}

async function runUnallocatedScenario(): Promise<RoomHarness> {
  const h = new RoomHarness();
  await h.send(STEP.roomMissing, h.connect(), joinMsg('p-x', 'Xena', 'player', null));
  return h;
}

interface AllScenarios {
  readonly main: MainScenario;
  readonly wake: RoomHarness;
  readonly unallocated: RoomHarness;
  readonly frames: readonly RecordedFrame[];
}

const WS_EMITTER_SOURCES = ['room-do', 'room-do-binding', 'room-do-http', 'room-do-lobby-ws', 'room-do-storage'].map(
  (f) => new URL(`../../worker/src/do/${f}.ts`, import.meta.url),
);

function makeClientSocket(): MinimalWebSocket {
  return {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: () => {},
    close: () => {},
  };
}

describe('RoomWsClient accepts every message the real RoomDO sends (server -> client wire contract)', () => {
  let all: AllScenarios;

  before(async () => {
    mock.timers.enable({ apis: ['Date'], now: T0 });
    try {
      const main = await runMainScenario();
      const wake = await runWakeSweepScenario();
      const unallocated = await runUnallocatedScenario();
      all = { main, wake, unallocated, frames: [...main.harness.frames, ...wake.frames, ...unallocated.frames] };
    } finally {
      mock.timers.reset();
    }
  });

  it('parses every frame the server put on the wire, losslessly (strict schema, nothing stripped or defaulted)', () => {
    assert.ok(all.frames.length > 60, `scenario should produce plenty of frames, got ${all.frames.length}`);
    for (const { step, raw } of all.frames) {
      const parsed = parseServerWsMessage(raw);
      assert.ok(parsed !== null, `[${step}] client rejected a real server frame: ${raw}`);
      assert.deepEqual(parsed, JSON.parse(raw), `[${step}] client parse altered the frame`);
    }
  });

  it('covers every message type, and the schema holds no type the server never sends', () => {
    const seen = new Set(all.frames.map((f) => rawType(f.raw)));
    const schemaTypes = ServerWsMessageSchema.options.map((o) => o.shape.type.value);
    assert.deepEqual([...seen].sort(), [...schemaTypes].sort());
    assert.equal(schemaTypes.length, 12);
  });

  it('matches the message types the worker sources emit (drift guard for newly added server messages)', () => {
    const clientTypes = new Set<string>(ClientWsMessageSchema.options.map((o) => o.shape.type.value));
    const emitted = new Set<string>();
    for (const url of WS_EMITTER_SOURCES) {
      for (const match of readFileSync(url, 'utf8').matchAll(/\btype: '([a-z][a-z-]*)'/g)) {
        const type = match[1];
        if (type !== undefined && (!clientTypes.has(type) || type === 'rtc-signal')) emitted.add(type);
      }
    }
    const schemaTypes = ServerWsMessageSchema.options.map((o) => o.shape.type.value);
    assert.deepEqual([...emitted].sort(), [...schemaTypes].sort());
  });

  it('decodes the replies that were previously unknown: seal-report-ack and match-result-status', () => {
    const { harness } = all.main;
    assert.deepEqual(pick(harness.reply(STEP.sealAckPending), 'seal-report-ack'), {
      type: 'seal-report-ack',
      attemptId: 1,
      departedSlot: 2,
      finalizedSealFrame: null,
    });
    assert.deepEqual(pick(harness.reply(STEP.sealAckFinal), 'seal-report-ack'), {
      type: 'seal-report-ack',
      attemptId: 1,
      departedSlot: 2,
      finalizedSealFrame: 121,
    });
    assert.deepEqual(pick(harness.reply(STEP.votePending), 'match-result-status').settlement, {
      attemptId: 1,
      status: 'pending',
      winnerSlot: null,
    });
    assert.deepEqual(pick(harness.reply(STEP.voteSettled), 'match-result-status').settlement, {
      attemptId: 1,
      status: 'settled',
      winnerSlot: 0,
    });
    assert.deepEqual(pick(harness.reply(STEP.voteConflict), 'match-result-status').settlement, {
      attemptId: 1,
      status: 'unconfirmed-conflict',
      winnerSlot: null,
    });
  });

  it('decodes the broadcasts: seal-request, seal-finalized (alarm + wake paths), match-result-settled', () => {
    // A broadcast is delivered to every connected socket, so de-duplicate identical frames first.
    const distinctRaw = [...new Set(all.frames.map((f) => f.raw))];
    const byType = (type: ServerMessageType): ServerWsMessage[] =>
      distinctRaw.flatMap((raw) => {
        const parsed = parseServerWsMessage(raw);
        return parsed !== null && parsed.type === type ? [parsed] : [];
      });
    const sealRequests = byType('seal-request').map((m) => pick(m, 'seal-request'));
    const deadline = all.main.sealAlarmAtMs + SEAL_REPORT_DEADLINE_S * 1000;
    assert.ok(sealRequests.some((m) => m.departedSlot === 2 && m.deadlineAtMs === deadline));
    assert.ok(sealRequests.some((m) => m.departedSlot === 3 && m.deadlineAtMs === deadline));

    const finalized = byType('seal-finalized').map((m) => pick(m, 'seal-finalized'));
    // slot 2 via seal-report (handleWsMessage), slot 3 via alarm() (binding), slot 2 via the wake sweep (second room)
    assert.ok(finalized.some((m) => m.departedSlot === 2 && m.sealFrame === 121));
    assert.ok(finalized.some((m) => m.departedSlot === 3 && m.sealFrame === 0));
    assert.ok(
      all.wake.frames.some((f) => f.step.startsWith('wake: seal-finalized') && rawType(f.raw) === 'seal-finalized'),
    );

    const settled = byType('match-result-settled').map((m) => pick(m, 'match-result-settled'));
    assert.deepEqual(
      settled.map((m) => [m.status, m.winnerSlot]),
      [
        ['settled', 0],
        ['unconfirmed-conflict', null],
      ],
    );
  });

  it('decodes join / attempt / leave / error replies, including every error code the server returns', () => {
    const { harness } = all.main;
    const joined = pick(harness.reply(STEP.join), 'joined');
    assert.equal(joined.role, 'player');
    assert.equal(joined.slot, 0);
    assert.ok(joined.reconnectToken !== null && joined.reconnectToken.length > 20);
    const spectator = pick(harness.reply(STEP.joinSpectator), 'joined');
    assert.deepEqual([spectator.role, spectator.slot, spectator.reconnectToken], ['spectator', null, null]);
    assert.equal(pick(harness.reply(STEP.claimSlot), 'room-view').view.roomId, 'SCHEMA1');
    const romView = pick(harness.reply(STEP.romReady), 'room-view').view;
    assert.deepEqual([romView.romName, romView.romSize, romView.romSharing], ['Smash64.z64', 12_582_912, true]);
    assert.equal(pick(harness.reply(STEP.releaseSlot), 'room-view').view.spectatorCount, 2);
    assert.equal(pick(harness.reply(STEP.reclaimSlot), 'joined').slot, 3);
    assert.equal(pick(harness.reply(STEP.start), 'attempt-started').attemptId, 1);
    const endedView = pick(harness.reply(STEP.endAttempt), 'room-view').view;
    assert.equal(endedView.state, 'lobby');
    assert.equal(endedView.attemptId, 1);
    assert.equal(endedView.matchHostSlot, null);
    assert.equal(pick(harness.reply(STEP.restartAfterEnd), 'attempt-started').attemptId, 2);
    assert.equal(pick(harness.reply(STEP.leaveSpectator), 'left').ignoredStale, false);
    assert.equal(pick(harness.reply(STEP.leaveUnjoined), 'left').ignoredStale, true);

    const errorCodes: ReadonlyArray<readonly [string, string]> = [
      [STEP.startRejected, 'START_REJECTED'],
      [STEP.endRejected, 'END_REJECTED'],
      [STEP.badJson, 'BAD_JSON'],
      [STEP.badMessage, 'BAD_MESSAGE'],
      [STEP.unauthorized, 'UNAUTHORIZED'],
      [STEP.alreadyJoined, 'already_joined'],
      [STEP.tokenRequired, 'reconnect_token_required'],
      [STEP.tokenInvalid, 'INVALID_RECONNECT_TOKEN'],
      [STEP.seatsFull, 'JOIN_REJECTED'],
    ];
    for (const [step, code] of errorCodes) assert.equal(pick(harness.reply(step), 'error').code, code, step);
    assert.equal(pick(all.unallocated.reply(STEP.roomMissing), 'error').code, 'ROOM_NOT_FOUND');
  });

  it('decodes superseded_connection, built by the real RoomDOController (not reachable through RoomDO.webSocketMessage)', async () => {
    // RoomDO.restoreSocketAttachment() re-claims the seat for whichever socket speaks next, so a superseded socket
    // is never reported through the binding; the controller path is the only one that emits this error today.
    const ctrl = new RoomDOController({ tokenSigningSecret: SIGNING_SECRET, nowMs: () => T0 });
    await ctrl.allocateRoom({
      roomId: 'SCHEMA3',
      roomName: 'Superseded',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
    });
    const first = await ctrl.handleWsMessage('conn-1', joinMsg('p-a', 'Alice', 'player', null));
    const joined = pick(parseServerWsMessage(JSON.stringify(first.reply)), 'joined');
    await ctrl.handleWsMessage('conn-2', joinMsg('p-a', 'Alice', 'player', joined.reconnectToken));
    const stale = await ctrl.handleWsMessage('conn-1', { type: 'claim-slot', slot: 0 });
    const error = pick(parseServerWsMessage(JSON.stringify(stale.reply)), 'error');
    assert.equal(error.code, 'superseded_connection');
  });

  it('accepts the real joined reply for a maximum-length room id, pid and name (token stays within 512 chars)', async () => {
    const h = new RoomHarness();
    await h.allocate('ABCDEFGHIJKLMNOP');
    const joined = pick(
      await h.send('max joins', h.connect(), joinMsg('p'.repeat(64), 'N'.repeat(24), 'player', null)),
      'joined',
    );
    assert.ok(joined.reconnectToken !== null && joined.reconnectToken.length <= 512);
  });

  it('accepts schema boundary values the server can legally produce', () => {
    const ack = pick(all.main.harness.reply(STEP.sealAckFinal), 'seal-report-ack');
    // highestContiguousFrame <= 0x7fffffff, so sealFrame = max + 1 can be 0x80000000
    assert.ok(parseServerWsMessage(JSON.stringify({ ...ack, finalizedSealFrame: 0x80000000 })) !== null);
    assert.ok(parseServerWsMessage(JSON.stringify({ ...ack, finalizedSealFrame: 0 })) !== null);
    const settled = all.frames.map((f) => parseServerWsMessage(f.raw)).find((m) => m?.type === 'match-result-settled');
    assert.ok(settled !== null && settled !== undefined);
    assert.ok(parseServerWsMessage(JSON.stringify({ ...settled, winnerSlot: null })) !== null);
  });

  it('rejects malformed, unknown and structurally wrong frames (returns null, never throws)', () => {
    const { harness } = all.main;
    const ack = pick(harness.reply(STEP.sealAckFinal), 'seal-report-ack');
    const status = pick(harness.reply(STEP.voteSettled), 'match-result-status');
    const left = pick(harness.reply(STEP.leaveSpectator), 'left');
    const error = pick(harness.reply(STEP.badJson), 'error');
    const joined = pick(harness.reply(STEP.join), 'joined');
    const roomView = pick(harness.reply(STEP.claimSlot), 'room-view');
    const sealRequest = all.frames
      .map((f) => parseServerWsMessage(f.raw))
      .find((m): m is ServerMessageOf<'seal-request'> => m?.type === 'seal-request');
    const finalized = all.frames
      .map((f) => parseServerWsMessage(f.raw))
      .find((m): m is ServerMessageOf<'seal-finalized'> => m?.type === 'seal-finalized');
    assert.ok(sealRequest !== undefined && finalized !== undefined);
    const { finalizedSealFrame: _omitted, ...ackWithoutFrame } = ack;
    const { winnerSlot: _omittedWinner, ...settlementWithoutWinner } = status.settlement;
    const { deadlineAtMs, ...sealRequestWithoutDeadline } = sealRequest;
    const { type: _omittedType, ...roomViewWithoutType } = roomView;

    const bad: ReadonlyArray<readonly [string, string]> = [
      ['truncated JSON', '{"type":'],
      ['empty frame', ''],
      ['JSON null', 'null'],
      ['JSON array', '[]'],
      ['object without type', JSON.stringify(roomViewWithoutType)],
      ['unknown type', JSON.stringify({ type: 'mystery' })],
      ['phantom seal-reported (never sent by the server)', JSON.stringify({ type: 'seal-reported', finalized: null })],
      ['ack without finalizedSealFrame', JSON.stringify(ackWithoutFrame)],
      ['ack with negative frame', JSON.stringify({ ...ack, finalizedSealFrame: -1 })],
      ['ack with fractional frame', JSON.stringify({ ...ack, finalizedSealFrame: 1.5 })],
      ['ack beyond the legal seal frame', JSON.stringify({ ...ack, finalizedSealFrame: 0x80000001 })],
      ['ack with out-of-range slot', JSON.stringify({ ...ack, departedSlot: 4 })],
      ['ack with an extra field', JSON.stringify({ ...ack, extra: true })],
      [
        'status with unknown settlement status',
        JSON.stringify({ ...status, settlement: { ...status.settlement, status: 'bogus' } }),
      ],
      ['status settlement without winnerSlot', JSON.stringify({ ...status, settlement: settlementWithoutWinner })],
      [
        'status settlement with an extra field',
        JSON.stringify({ ...status, settlement: { ...status.settlement, x: 1 } }),
      ],
      ['status with null settlement', JSON.stringify({ ...status, settlement: null })],
      ['status flattened instead of nested', JSON.stringify({ type: 'match-result-status', ...status.settlement })],
      [
        'broadcast settled with pending status',
        JSON.stringify({ type: 'match-result-settled', ...status.settlement, status: 'pending' }),
      ],
      ['seal-request without deadlineAtMs', JSON.stringify(sealRequestWithoutDeadline)],
      [
        'seal-request with legacy deadlineMs only',
        JSON.stringify({ ...sealRequestWithoutDeadline, deadlineMs: deadlineAtMs }),
      ],
      ['seal-finalized with negative frame', JSON.stringify({ ...finalized, sealFrame: -1 })],
      ['room-view carrying a reconnectToken', JSON.stringify({ ...roomView, reconnectToken: 'tok' })],
      [
        'room-view with a 3-seat view',
        JSON.stringify({ ...roomView, view: { ...roomView.view, seats: roomView.view.seats.slice(0, 3) } }),
      ],
      ['left with non-boolean ignoredStale', JSON.stringify({ ...left, ignoredStale: 'yes' })],
      ['error with empty message', JSON.stringify({ ...error, message: '' })],
      ['joined with out-of-range slot', JSON.stringify({ ...joined, slot: 4 })],
    ];
    for (const [label, raw] of bad) {
      assert.equal(parseServerWsMessage(raw), null, label);
    }
  });

  it('RoomWsClient routes real frames to its callbacks and ignores garbage interleaved between them', () => {
    const { aliceFrames, aliceToken, sealAlarmAtMs } = all.main;
    const views: RoomView[] = [];
    const seals: Array<{ attemptId: number; departedSlot: number; deadlineMs: number }> = [];
    const errors: Array<readonly [string, string]> = [];
    const sock = makeClientSocket();
    const client = new RoomWsClient({
      url: 'wss://example.test/api/v2/rooms/SCHEMA1/ws',
      pid: 'p-a',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      createWebSocket: () => sock,
      scheduleReconnect: () => {},
      onRoomView: (view) => views.push(view),
      onSealRequest: (req) => seals.push(req),
      onError: (code, message) => errors.push([code, message]),
    });
    client.connect();
    sock.onopen?.();

    const garbage = ['{"type":', '', 'null', '[]', '{"type":"seal-reported","finalized":null}', '{"type":"mystery"}'];
    assert.doesNotThrow(() => {
      for (const raw of aliceFrames) {
        for (const junk of garbage) sock.onmessage?.({ data: junk });
        sock.onmessage?.({ data: new ArrayBuffer(8) });
        sock.onmessage?.({ data: raw });
      }
    });

    const versions = views.map((v) => v.roomVersion);
    assert.ok(versions.length > 5);
    assert.deepEqual(
      versions,
      [...versions].sort((a, b) => a - b),
    );
    assert.equal(new Set(versions).size, versions.length, 'each accepted view must be strictly newer');
    assert.equal(client.getLastRoomVersion(), versions[versions.length - 1]);
    assert.equal(client.getReconnectToken(), aliceToken);

    const errorFrames = aliceFrames.filter((raw) => rawType(raw) === 'error').length;
    assert.ok(errorFrames >= 3);
    assert.equal(errors.length, errorFrames);
    assert.ok(errors.some(([code]) => code === 'BAD_JSON'));

    const sealFrames = aliceFrames.filter((raw) => rawType(raw) === 'seal-request').length;
    assert.equal(sealFrames, 2);
    assert.deepEqual(
      seals.map((s) => [s.attemptId, s.departedSlot, s.deadlineMs]),
      [
        [1, 2, sealAlarmAtMs + SEAL_REPORT_DEADLINE_S * 1000],
        [1, 3, sealAlarmAtMs + SEAL_REPORT_DEADLINE_S * 1000],
      ],
    );
    client.close();
  });

  it('seal-report-ack, match-result-status, seal-finalized, match-result-settled and left do not disturb client state', () => {
    const { harness } = all.main;
    const views: RoomView[] = [];
    const sock = makeClientSocket();
    const client = new RoomWsClient({
      url: 'wss://example.test/api/v2/rooms/SCHEMA1/ws',
      pid: 'p-a',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: [],
      createWebSocket: () => sock,
      scheduleReconnect: () => {},
      onRoomView: (view) => views.push(view),
      onSealRequest: () => assert.fail('no seal-request expected'),
      onError: () => assert.fail('no error expected'),
    });
    client.connect();
    sock.onopen?.();
    const b2Frames = harness.frames.filter((f) => rawType(f.raw) === 'rtc-signal').map((f) => f.raw);
    assert.equal(b2Frames.length, 1);
    const sigs: Array<readonly [number, string]> = [];
    const offSig = client.onRtcSignal((fromSlot, sig) => sigs.push([fromSlot, sig.signal.kind]));
    sock.onmessage?.({ data: b2Frames[0]! });
    assert.deepEqual(sigs, [[0, 'offer']]);
    offSig();

    const quiet: ReadonlySet<string> = new Set([
      'rtc-signal-ack',
      'seal-report-ack',
      'match-result-status',
      'seal-finalized',
      'match-result-settled',
      'left',
    ]);
    const quietFrames = harness.frames.filter((f) => quiet.has(rawType(f.raw)));
    assert.ok(quietFrames.length >= 8);
    for (const { raw } of quietFrames) sock.onmessage?.({ data: raw });
    assert.equal(views.length, 0);
    assert.equal(client.getLastRoomVersion(), -1);
    assert.equal(client.getReconnectToken(), null);
    client.close();
  });

  it('ClientWsMessageSchema validates end-attempt and PR 2A lobby messages strictly', () => {
    assert.deepEqual(ClientWsMessageSchema.parse({ type: 'end-attempt', attemptId: 1 }), {
      type: 'end-attempt',
      attemptId: 1,
    });
    assert.equal(ClientWsMessageSchema.safeParse({ type: 'end-attempt' }).success, false);
    assert.equal(ClientWsMessageSchema.safeParse({ type: 'end-attempt', attemptId: -1 }).success, false);
    assert.equal(ClientWsMessageSchema.safeParse({ type: 'end-attempt', attemptId: 1.5 }).success, false);
    assert.equal(ClientWsMessageSchema.safeParse({ type: 'end-attempt', attemptId: 1, extra: true }).success, false);

    const ok = (m: Record<string, string | number | boolean>) => ClientWsMessageSchema.safeParse(m).success;
    assert.equal(ok({ type: 'rom-ready', ready: true, sha256: ROM_SHA, name: 'S.z64', size: 12_582_912 }), true);
    assert.equal(ok({ type: 'set-name', name: 'Alice' }) && ok({ type: 'release-slot' }), true);
    assert.equal(ok({ type: 'update-room-settings', listed: false, romSharing: true }), true);
    const bad = ok({ type: 'rom-ready', ready: true, size: -1 }) || ok({ type: 'set-name', name: '' });
    assert.equal(bad || ok({ type: 'update-room-settings', extra: 1 }) || ok({ type: 'release-slot', slot: 0 }), false);
  });

  it('tracks spectator names through join (<=24 chars), set-name across DO hibernation wake, release-slot, and claim-slot', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = {
      exec(stmt: string, ...binds: Array<string | number | null | Uint8Array>) {
        const p = db.prepare(stmt);
        if (!/^\s*(SELECT|PRAGMA)/i.test(stmt)) return (p.run(...binds), { toArray: () => [] });
        return {
          toArray: () =>
            p
              .all(...binds)
              .map((r) =>
                Object.fromEntries(
                  Object.entries(r).flatMap(([k, v]): [string, string | number | null | Uint8Array][] =>
                    typeof v === 'bigint' ? [] : [[k, v]],
                  ),
                ),
              ),
        };
      },
    };
    const sockets: MockSocket[] = [];
    const state: RoomDurableObjectStateLike = {
      storage: { sql },
      blockConcurrencyWhile: async <T>(cb: () => Promise<T>) => cb(),
      acceptWebSocket: () => {},
      getWebSockets: () => sockets,
    };
    const env = { TOKEN_SIGNING_SECRET: SIGNING_SECRET };
    const do1 = new RoomDO(state, env);
    const res = await do1.fetch(
      new Request('https://room.internal/allocate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: 'SPEC1',
          roomName: 'Spec Room',
          mode: 'rollback',
          listed: true,
          hasPassword: false,
          captureAllowed: false,
        }),
      }),
    );
    assert.equal(res.status, 201);
    const mkSock = (): MockSocket => {
      const s: MockSocket = {
        sent: [],
        attachment: null,
        send: (d: string) => void s.sent.push(d),
        close: () => {},
        serializeAttachment: (a) => void (s.attachment = a),
        deserializeAttachment: () => s.attachment,
      };
      sockets.push(s);
      return s;
    };
    const send = async (sock: MockSocket, msg: ClientWsMessage, target = do1): Promise<ServerWsMessage | null> => {
      const i = sock.sent.length;
      await target.webSocketMessage(sock, JSON.stringify(msg));
      return parseServerWsMessage(sock.sent[i]!);
    };
    const [sHost, sSpec, sSpec2, sGuest] = [mkSock(), mkSock(), mkSock(), mkSock()];
    pick(await send(sHost, joinMsg('p-host', 'Host', 'player', null)), 'joined');

    // Join as spectator with control/bidi chars and 24-char name -> sanitized/truncated <=24 chars in room-view.spectators.
    const j1 = pick(await send(sSpec, joinMsg('sp-1', ` \u202e${'S'.repeat(20)}\u0007 `, 'spectator', null)), 'joined');
    const j2 = pick(await send(sSpec2, joinMsg('sp-2', 'Z'.repeat(24), 'spectator', null)), 'joined');
    assert.deepEqual(j1.view.spectators, [{ pid: 'sp-1', name: 'S'.repeat(20) }]);
    assert.deepEqual(j2.view.spectators, [
      { pid: 'sp-1', name: 'S'.repeat(20) },
      { pid: 'sp-2', name: 'Z'.repeat(24) },
    ]);
    assert.ok((j2.view.spectators ?? []).every((s) => (s.name?.length ?? 0) <= 24));

    // Spectator set-name updates room-view.spectators and survives DO wake / hibernation restore.
    const vRename = pick(await send(sSpec, { type: 'set-name', name: 'EagleEye' }), 'room-view').view;
    assert.deepEqual(vRename.spectators?.[0], { pid: 'sp-1', name: 'EagleEye' });
    const do2 = new RoomDO(state, env);
    const wakeRes = await do2.fetch(new Request('https://room.internal/view'));
    const wakeView = RoomViewSchema.parse(await wakeRes.json());
    assert.deepEqual(wakeView.spectators?.[0], { pid: 'sp-1', name: 'EagleEye' });

    // release-slot preserves player name into spectators; claim-slot carries spectator name into seat.
    await send(sGuest, joinMsg('p-guest', 'FoxMain', 'player', null), do2);
    const vRel = pick(await send(sGuest, { type: 'release-slot' }, do2), 'room-view').view;
    assert.equal(
      vRel.spectators?.some((s) => s.pid === 'p-guest' && s.name === 'FoxMain'),
      true,
    );
    const jSpecClaim = pick(await send(sSpec, { type: 'claim-slot', slot: 2 }, do2), 'joined');
    assert.equal(jSpecClaim.view.seats[2]?.name, 'EagleEye');
    assert.equal(
      jSpecClaim.view.spectators?.some((s) => s.pid === 'sp-1'),
      false,
    );
    const jGuestReclaim = pick(await send(sGuest, { type: 'claim-slot', slot: 1 }, do2), 'joined');
    assert.equal(jGuestReclaim.view.seats[1]?.name, 'FoxMain');

    // Whitespace-only spectator with sfuOnlyPreferred: true keeps sfuOnlyPreferred on claim-slot after DO wake.
    const sWs = mkSock();
    pick(await send(sWs, joinMsg('sp-ws', '   ', 'spectator', null, true), do2), 'joined');
    const do3 = new RoomDO(state, env);
    const jWsClaim = pick(await send(sWs, { type: 'claim-slot', slot: 3 }, do3), 'joined');
    assert.equal(jWsClaim.view.seats[3]?.sfuOnlyPreferred, true);
    db.close();
  });
});
