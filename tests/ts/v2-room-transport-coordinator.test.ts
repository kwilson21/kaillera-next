import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ControlMessageSchema,
  type ControlMessage,
  type ControlRtcSignal,
} from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { TransportAdapter, TransportPath } from '../../web/netcode/transport-iface.ts';
import {
  ControlTransferManager,
  DEFAULT_TRANSFER_STALL_DEADLINE_MS,
  type ControlBufferPort,
  type TransferEvent,
} from '../../web/transport/control-transfer-manager.ts';
import type {
  DirectDataChannelLike,
  DirectIceCandidateInit,
  DirectPeerConnectionLike,
  DirectStatsEntry,
} from '../../web/transport/direct-peer-adapter.ts';
import { DEFAULT_LOW_WATER_BYTES, computeSha256Hex } from '../../web/transport/resumable-transfer.ts';
import { CfRealtimeAdapter } from '../../web/transport/cf-realtime-adapter.ts';
import {
  LiveKitAdapter,
  type LiveKitDataHandler,
  type LiveKitPublishOptions,
  type LiveKitRoomLike,
} from '../../web/transport/livekit-adapter.ts';
import {
  DIRECT_PROBE_RETRY_COOLDOWN_MS,
  MAX_DIRECT_PROBE_TIMEOUT_RETRIES,
  extractIceServers,
  planDirectPath,
  sameIceServers,
  RoomTransportCoordinator,
  type CoordinatedSfu,
  type DirectSignalPort,
  type IceServerLike,
} from '../../web/transport/room-transport-coordinator.ts';

interface SeatSpec {
  readonly pid: string | null;
  readonly connected?: boolean;
  readonly sfuOnly?: boolean;
  readonly sealed?: number | null;
}

function makeView(
  seats: readonly (SeatSpec | null)[],
  opts: { readonly attemptId?: number; readonly romSha256?: string | null; readonly spectatorCount?: number } = {},
): RoomView {
  return {
    roomId: 'RM01',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: opts.attemptId ?? 1,
    delay: 2,
    gameId: 'ssb64',
    romSha256: opts.romSha256 ?? null,
    sessionSaveHash: null,
    spectatorCount: opts.spectatorCount ?? 0,
    state: 'playing',
    seats: [0, 1, 2, 3].map((slot) => {
      const s = seats[slot] ?? null;
      return {
        slot,
        pid: s?.pid ?? null,
        name: null,
        seatGeneration: 1,
        connected: s ? (s.connected ?? true) : false,
        disconnectedAtMs: null,
        sfuOnlyPreferred: s?.sfuOnly ?? false,
        romReady: true,
        sealedAtFrame: s?.sealed ?? null,
      };
    }),
  };
}

const P0: SeatSpec = { pid: 'p0' };
const P1: SeatSpec = { pid: 'p1' };
const P2: SeatSpec = { pid: 'p2' };
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
/** Bounded poll for async SHA-256 completion (subtle.digest resolves off the microtask queue). */
async function settle(cond: () => boolean, limit = 400): Promise<void> {
  for (let i = 0; i < limit && !cond(); i += 1) await new Promise<void>((r) => setTimeout(r, 5));
}

interface FakeSfu extends CoordinatedSfu {
  connected: boolean;
  closed: boolean;
  rttMs: number;
  peer: FakeSfu | null;
  readonly sentControls: ControlMessage[];
  readonly sentInputs: Uint8Array[];
  readonly ctrlH: Set<(from: number, m: ControlMessage) => void>;
  deliverInputs(from: number, payload: Uint8Array): void;
}

function createFakeSfu(localSlot: number): FakeSfu {
  const inH = new Set<(from: number, p: Uint8Array) => void>();
  const ctrlH = new Set<(from: number, m: ControlMessage) => void>();
  const sfu: FakeSfu = {
    localSlot,
    connected: true,
    closed: false,
    rttMs: 15,
    peer: null,
    sentControls: [],
    sentInputs: [],
    ctrlH,
    isConnected: () => sfu.connected,
    getActivePath: (): TransportPath => 'sfu',
    getRttMs: () => sfu.rttMs,
    sendInputs(p) {
      sfu.sentInputs.push(p);
      sfu.peer?.deliverInputs(localSlot, p);
    },
    sendControl(m) {
      const validated = ControlMessageSchema.parse(m);
      sfu.sentControls.push(validated);
      for (const h of sfu.peer?.ctrlH ?? []) h(localSlot, validated);
    },
    deliverInputs(from, p) {
      for (const h of inH) h(from, p);
    },
    onInputs: (h) => (inH.add(h), () => inH.delete(h)),
    onControl: (h) => (ctrlH.add(h), () => ctrlH.delete(h)),
    switchPath() {},
    close: () => void (sfu.closed = true),
  };
  return sfu;
}

class FakeDc implements DirectDataChannelLike {
  readonly label: string;
  readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { readonly data: string | ArrayBuffer | Uint8Array }) => void) | null = null;
  remote: FakeDc | null = null;
  constructor(label: string) {
    this.label = label;
  }
  openPair(other: FakeDc) {
    this.remote = other;
    other.remote = this;
    this.readyState = other.readyState = 'open';
    this.onopen?.();
    other.onopen?.();
  }
  send(data: Uint8Array | ArrayBuffer | string) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(typeof data === 'string' ? [] : data);
    this.remote?.onmessage?.({ data: bytes });
  }
  close() {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class FakePc implements DirectPeerConnectionLike {
  iceConnectionState = 'new';
  onicecandidate: DirectPeerConnectionLike['onicecandidate'] = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ondatachannel: DirectPeerConnectionLike['ondatachannel'] = null;
  createdDc: FakeDc | null = null;
  closed = false;
  statsRttSec = 0.012;
  remoteDescCalls = 0;
  readonly configs: Array<readonly RTCIceServer[]> = [];
  setConfiguration = (config: { readonly iceServers: RTCIceServer[] }): void =>
    void this.configs.push(config.iceServers);
  createDataChannel = (label: string) => (this.createdDc = new FakeDc(label));
  createOffer = async () => ({ type: 'offer' as const, sdp: 'v=0-offer' });
  createAnswer = async () => ({ type: 'answer' as const, sdp: 'v=0-answer' });
  setLocalDescription = async () => {};
  setRemoteDescription = async () => {
    this.remoteDescCalls += 1;
  };
  addIceCandidate = async (_c: DirectIceCandidateInit) => {};
  getStats = async (): Promise<{ values(): Iterable<DirectStatsEntry> }> => [
    { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: this.statsRttSec },
  ];
  close() {
    this.closed = true;
    this.iceConnectionState = 'closed';
  }
}

interface Peer {
  readonly sfu: FakeSfu;
  readonly pcs: FakePc[];
  readonly iceArgs: Array<readonly RTCIceServer[]>;
  readonly coord: RoomTransportCoordinator;
}

function makePeer(localSlot: number, clock: { ms: number }): Peer {
  const sfu = createFakeSfu(localSlot);
  const pcs: FakePc[] = [];
  const iceArgs: Array<readonly RTCIceServer[]> = [];
  const coord = new RoomTransportCoordinator({
    sfu,
    nowMs: () => clock.ms,
    createPeerConnection: (ice) => {
      iceArgs.push(ice);
      const pc = new FakePc();
      pcs.push(pc);
      return pc;
    },
  });
  return { sfu, pcs, iceArgs, coord };
}

function makePair(clock: { ms: number }): readonly [Peer, Peer] {
  const [a, b] = [makePeer(0, clock), makePeer(1, clock)];
  a.sfu.peer = b.sfu;
  b.sfu.peer = a.sfu;
  return [a, b];
}

async function promote(a: Peer, b: Peer, view: RoomView, clock: { ms: number }): Promise<void> {
  a.coord.syncRoomView(view, 'p0', clock.ms);
  b.coord.syncRoomView(view, 'p1', clock.ms);
  await flush();
  const dc1 = new FakeDc('inputs');
  b.pcs[0]!.ondatachannel?.({ channel: dc1 });
  a.pcs[0]!.createdDc!.openPair(dc1);
}

describe('RoomTransportCoordinator (Stage 2 S7)', () => {
  it('planDirectPath gates on 2 unsealed connected players, no sfuOnly, and shares an epoch; extractIceServers validates', () => {
    assert.equal(planDirectPath(makeView([P0, P1]), 'p0')?.remoteSlot, 1);
    assert.equal(planDirectPath(makeView([P0, P1]), 'p1')?.remoteSlot, 0);
    assert.equal(planDirectPath(makeView([P0, P1]), 'p0')?.epoch, planDirectPath(makeView([P0, P1]), 'p1')?.epoch);
    for (const [seats, pid] of [
      [[P0, P1, P2], 'p0'],
      [[P0, { ...P1, sfuOnly: true }], 'p0'],
      [[{ ...P0, sfuOnly: true }, P1], 'p0'],
      [[P0, { ...P1, sealed: 100 }], 'p0'],
      [[P0, { ...P1, connected: false }], 'p0'],
      [[P0, P1], 'spectator'],
    ] as const) {
      assert.equal(planDirectPath(makeView(seats), pid), null, `${pid} ${JSON.stringify(seats)}`);
    }
    assert.equal(planDirectPath(null, 'p0'), null);
    assert.deepEqual(
      extractIceServers({
        iceServers: [
          { urls: ['turn:t.example:3478'], username: 'u', credential: 'c' },
          { urls: 5 },
          null,
          { urls: 'stun:s.example' },
        ],
      }),
      [{ urls: ['turn:t.example:3478'], username: 'u', credential: 'c' }, { urls: 'stun:s.example' }],
    );
    assert.equal(extractIceServers({ iceServers: [{ urls: 5 }] }), undefined);
    assert.equal(extractIceServers({}), undefined);
  });

  it('promotes sfu -> direct-probing -> direct-1v1, routes inputs on exactly one path, and pins control to the SFU', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);
    assert.equal(a.pcs.length, 0);
    await promote(a, b, view, clock);
    assert.equal(a.coord.getDirectState()?.phase, 'direct-connected');
    assert.deepEqual([a.coord.getActivePath(), b.coord.getActivePath()], ['direct-1v1', 'direct-1v1']);

    const rx: Uint8Array[] = [];
    b.coord.onInputs((_s, p) => rx.push(p));
    a.coord.sendInputs(new Uint8Array([1, 2, 3]), 1);
    assert.deepEqual(rx, [new Uint8Array([1, 2, 3])]);
    assert.equal(a.sfu.sentInputs.length, 0, 'direct path: SFU carries no inputs');
    b.sfu.deliverInputs(0, new Uint8Array([9]));
    assert.equal(rx.length, 1, 'SFU inputs are ignored while direct is the active path (never split)');

    a.coord.sendControl({ type: 'manual-resync-request', attemptId: 1, requesterSlot: 0, reason: 'user-opt-in' }, 1);
    assert.equal(
      a.sfu.sentControls.some((m) => m.type === 'manual-resync-request'),
      true,
    );
    a.coord.close();
    assert.equal(a.sfu.closed, true);
    assert.equal(a.pcs[0]!.closed, true);
  });

  it('allocates zero RTCPeerConnections for sfuOnlyPreferred, 3P, sealed, disconnected, spectator, and SFU-down views', () => {
    const clock = { ms: 1_000 };
    const cases: Array<readonly [RoomView, string, boolean]> = [
      [makeView([P0, { ...P1, sfuOnly: true }]), 'p0', true],
      [makeView([{ ...P0, sfuOnly: true }, P1]), 'p0', true],
      [makeView([P0, P1, P2]), 'p0', true],
      [makeView([P0, { ...P1, sealed: 5 }]), 'p0', true],
      [makeView([P0, P1]), 'watcher', true],
      [makeView([P0, P1]), 'p0', false],
    ];
    for (const [view, pid, sfuUp] of cases) {
      const p = makePeer(0, clock);
      p.sfu.connected = sfuUp;
      p.coord.syncRoomView(view, pid, clock.ms);
      p.coord.tick(clock.ms + 10);
      assert.equal(p.pcs.length, 0, `${pid} sfuUp=${sfuUp}`);
      assert.equal(p.coord.getDirectState(), null);
    }
  });

  it('tears down on 3rd player, sfuOnly toggle, attempt change, SFU drop, network change, and RTT degradation', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    await promote(a, b, makeView([P0, P1]), clock);
    const rx: Uint8Array[] = [];
    a.coord.onInputs((_s, p) => rx.push(p));

    // 3rd player joins: immediate teardown, inputs flow over the SFU again, SFU stays open.
    a.coord.syncRoomView(makeView([P0, P1, P2]), 'p0', clock.ms);
    assert.deepEqual([a.coord.getDirectState(), a.coord.getActivePath(), a.pcs[0]!.closed], [null, 'sfu', true]);
    assert.equal(a.sfu.closed, false);
    a.sfu.deliverInputs(1, new Uint8Array([7]));
    assert.deepEqual(rx, [new Uint8Array([7])]);

    // Back to 2P: a fresh controller/PC; then a peer toggles sfuOnlyPreferred mid-probe.
    a.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    assert.equal(a.pcs.length, 2);
    a.coord.syncRoomView(makeView([P0, { ...P1, sfuOnly: true }]), 'p0', clock.ms);
    assert.deepEqual([a.coord.getDirectState(), a.pcs[1]!.closed], [null, true]);

    // attemptId change rebuilds (old PC closed, new PC created).
    a.coord.syncRoomView(makeView([P0, P1], { attemptId: 2 }), 'p0', clock.ms);
    assert.equal(a.pcs.length, 3);
    a.coord.syncRoomView(makeView([P0, P1], { attemptId: 3 }), 'p0', clock.ms);
    assert.deepEqual([a.pcs.length, a.pcs[2]!.closed], [4, true]);

    // SFU drop tears down on the next tick; recovery re-probes.
    a.sfu.connected = false;
    a.coord.tick(clock.ms + 1);
    assert.deepEqual([a.coord.getDirectState(), a.pcs[3]!.closed], [null, true]);
    a.sfu.connected = true;
    a.coord.tick(clock.ms + 2);
    assert.equal(a.pcs.length, 5);

    // Network change falls back to SFU, closes the PC, and does not auto re-probe the same plan.
    a.coord.onNetworkChanged(clock.ms + 3);
    assert.deepEqual(
      [a.coord.getDirectState()?.phase, a.coord.getActivePath(), a.pcs[4]!.closed],
      ['sfu-connected', 'sfu', true],
    );
    a.coord.tick(clock.ms + 4);
    assert.equal(a.pcs.length, 5);
  });

  it('degrades to SFU on RTT regression via pollRtt and keeps an in-flight probe alive across tick() before its deadline', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    a.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    for (const t of [1_001, 2_500]) {
      a.coord.tick(t);
      assert.equal(a.coord.getDirectState()?.phase, 'direct-probing');
      assert.equal(a.pcs[0]!.closed, false);
    }
    b.coord.syncRoomView(makeView([P0, P1]), 'p1', clock.ms);
    await flush();
    const dc1 = new FakeDc('inputs');
    b.pcs[0]!.ondatachannel?.({ channel: dc1 });
    a.pcs[0]!.createdDc!.openPair(dc1);
    assert.equal(a.coord.getActivePath(), 'direct-1v1');
    a.sfu.rttMs = 10;
    a.pcs[0]!.statsRttSec = 0.06;
    assert.equal(await a.coord.pollRtt(clock.ms), 60);
    assert.equal(a.coord.getActivePath(), 'direct-1v1');
    assert.equal(await a.coord.pollRtt(clock.ms), 60);
    assert.equal(a.coord.getActivePath(), 'direct-1v1');
    assert.equal(await a.coord.pollRtt(clock.ms), 60);
    assert.deepEqual(
      [a.coord.getActivePath(), a.pcs[0]!.closed, a.coord.getDirectState()?.phase],
      ['sfu', true, 'sfu-connected'],
    );
  });

  it('defers the probe until the SFU connects and forwards structural ICE servers to the peer connection', () => {
    const clock = { ms: 1_000 };
    const p = makePeer(0, clock);
    p.sfu.connected = false;
    p.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    assert.equal(p.pcs.length, 0);
    p.sfu.connected = true;
    p.coord.onSfuConnected([{ urls: ['turn:t.example:3478'], username: 'u', credential: 'c' }], clock.ms);
    assert.equal(p.pcs.length, 1);
    assert.deepEqual(p.iceArgs[0], [{ urls: ['turn:t.example:3478'], username: 'u', credential: 'c' }]);
    assert.equal(p.coord.getAdapterIceServers().length, 1);
    p.coord.onSfuDisconnected();
    assert.equal(p.pcs[0]!.closed, true);
  });

  it('reads control bufferedAmount and low-water events structurally from the attached SFU adapter', () => {
    const clock = { ms: 1_000 };
    const p = makePeer(0, clock);
    assert.equal(p.coord.getControlBufferedAmount(), 0);
    const lows = new Set<() => void>();
    const adapter = {
      amount: 123,
      getControlBufferedAmount() {
        return this.amount;
      },
      onControlBufferLow(h: () => void) {
        lows.add(h);
        return () => void lows.delete(h);
      },
    };
    p.coord.attachSfuAdapter(adapter);
    let fired = 0;
    const off = p.coord.onControlBufferLow(() => void (fired += 1));
    assert.equal(p.coord.getControlBufferedAmount(), 123);
    for (const h of lows) h();
    assert.equal(fired, 1);
    p.coord.attachSfuAdapter({});
    assert.deepEqual([lows.size, p.coord.getControlBufferedAmount()], [0, 0]);
    off();
  });
});

const CHUNK = 16_384;
interface Node {
  peer: Node | null;
  amount: number;
  readonly sent: ControlMessage[];
  readonly ctrlH: Set<(from: number, m: ControlMessage) => void>;
  readonly transport: TransportAdapter;
  readonly buffer: ControlBufferPort;
  drain(fireLow?: boolean): void;
}

function makeNode(localSlot: number): Node {
  const ctrlH = new Set<(from: number, m: ControlMessage) => void>();
  const lowH = new Set<() => void>();
  const node: Node = {
    peer: null,
    amount: 0,
    sent: [],
    ctrlH,
    transport: {
      localSlot,
      getActivePath: (): TransportPath => 'sfu',
      getRttMs: () => 0,
      sendInputs() {},
      sendControl(m) {
        const v = ControlMessageSchema.parse(m);
        node.sent.push(v);
        if (v.type === 'transfer-chunk') node.amount += CHUNK;
        for (const h of node.peer?.ctrlH ?? []) h(localSlot, v);
      },
      onInputs: () => () => {},
      onControl: (h) => (ctrlH.add(h), () => ctrlH.delete(h)),
      switchPath() {},
      close() {},
    },
    buffer: {
      getControlBufferedAmount: () => node.amount,
      onControlBufferLow: (h) => (lowH.add(h), () => lowH.delete(h)),
    },
    drain(fireLow = true) {
      node.amount = 0;
      if (fireLow) for (const h of [...lowH]) h();
    },
  };
  return node;
}

const ROM = 'a'.repeat(64);
const transferView = (opts: { attemptId?: number; romSha256?: string | null; recipient?: SeatSpec } = {}) =>
  makeView([P0, opts.recipient ?? P1], { attemptId: opts.attemptId ?? 1, romSha256: opts.romSha256 ?? ROM });

function setupTransfer(clock: { ms: number }) {
  const [n0, n1] = [makeNode(0), makeNode(1)];
  n0.peer = n1;
  n1.peer = n0;
  const ev0: TransferEvent[] = [];
  const ev1: TransferEvent[] = [];
  const m0 = new ControlTransferManager({
    transport: n0.transport,
    buffer: n0.buffer,
    nowMs: () => clock.ms,
    onEvent: (e) => ev0.push(e),
  });
  const m1 = new ControlTransferManager({
    transport: n1.transport,
    buffer: n1.buffer,
    nowMs: () => clock.ms,
    onEvent: (e) => ev1.push(e),
  });
  m0.syncRoomView(transferView());
  m1.syncRoomView(transferView());
  return { n0, n1, m0, m1, ev0, ev1 };
}

const payloadOf = (len: number) => new Uint8Array(len).map((_, i) => (i * 31 + 7) & 0xff);

describe('ControlTransferManager (Stage 2 S7)', () => {
  it('pauses at the 256 KiB high-water mark, resumes on low-water events, and delivers a SHA-256-verified payload', async () => {
    const clock = { ms: 1_000 };
    const { n0, m0, m1, ev0, ev1 } = setupTransfer(clock);
    const payload = payloadOf(600 * 1024);
    const sha = await computeSha256Hex(payload);
    m1.expectReceive({ transferId: 't1', senderSlot: 0, totalBytes: payload.length, expectedSha256: sha });
    const first = await m0.startSend({ transferId: 't1', recipientSlot: 1, payload, payloadSha256: sha });
    assert.deepEqual([first.pausedForBackpressure, first.bytesSent], [true, 256 * 1024]);
    for (let i = 0; i < 10 && !m0.getSenderProgress('t1')?.complete; i += 1) n0.drain();
    await settle(() => ev1.some((e) => e.type === 'received'));
    assert.equal(m0.getSenderProgress('t1')?.complete, true, 'fully enqueued sender is retained until confirmed');
    assert.deepEqual(ev0.at(-1), { type: 'sent', transferId: 't1', recipientSlot: 1 });
    assert.equal(m0.confirmDelivery('t1'), true);
    assert.equal(m0.getSenderProgress('t1'), null);
    const done = ev1.find((e) => e.type === 'received');
    assert.ok(done && done.type === 'received');
    assert.equal(Buffer.compare(Buffer.from(done.payload), Buffer.from(payload)), 0);
    assert.equal(m1.hasTransfer('t1'), false);
  });

  it('rejects a corrupted payload (hash-mismatch) and forged chunks from the wrong sender, recipient, or attempt', async () => {
    const clock = { ms: 1_000 };
    const { n0, n1, m0, m1, ev1 } = setupTransfer(clock);
    const payload = payloadOf(20_000);
    const wrongSha = await computeSha256Hex(payloadOf(20_001));
    m1.expectReceive({ transferId: 'bad', senderSlot: 0, totalBytes: payload.length, expectedSha256: wrongSha });
    const forge = (over: { recipient?: number; attemptId?: number }) =>
      ControlMessageSchema.parse({
        type: 'transfer-chunk',
        transferId: 'bad',
        attemptId: over.attemptId ?? 1,
        recipient: over.recipient ?? 1,
        offset: 0,
        sha256: wrongSha,
        dataB64: 'AAAA',
      });
    for (const [from, msg] of [
      [2, forge({})],
      [0, forge({ recipient: 3 })],
      [0, forge({ attemptId: 9 })],
    ] as const) {
      for (const h of n1.ctrlH) h(from, msg);
      assert.equal(m1.getNextExpectedOffset('bad'), 0);
    }
    await m0.startSend({ transferId: 'bad', recipientSlot: 1, payload, payloadSha256: wrongSha });
    await settle(() => ev1.some((e) => e.type === 'hash-mismatch'));
    assert.equal(
      ev1.some((e) => e.type === 'hash-mismatch'),
      true,
    );
    assert.equal(m1.hasTransfer('bad'), false);
    assert.equal(n0.sent.at(-1)?.type, 'transfer-chunk');
  });

  for (const [name, next, reason] of [
    ['attempt change', transferView({ attemptId: 2 }), 'attempt-closed'],
    ['ROM change', transferView({ romSha256: 'b'.repeat(64) }), 'rom-changed'],
    ['recipient seat freed', transferView({ recipient: { pid: null } }), 'recipient-departed'],
    ['recipient seat sealed', transferView({ recipient: { pid: 'p1', sealed: 40 } }), 'recipient-departed'],
  ] as const) {
    it(`cancels an in-flight transfer on ${name} and notifies the peer (${reason})`, async () => {
      const clock = { ms: 1_000 };
      const { n0, m0, m1, ev0, ev1 } = setupTransfer(clock);
      const payload = payloadOf(600 * 1024);
      const sha = await computeSha256Hex(payload);
      m1.expectReceive({ transferId: 'x', senderSlot: 0, totalBytes: payload.length, expectedSha256: sha });
      await m0.startSend({ transferId: 'x', recipientSlot: 1, payload, payloadSha256: sha });
      m0.syncRoomView(next);
      assert.deepEqual(ev0.at(-1), { type: 'cancelled', role: 'sender', transferId: 'x', reason, remote: false });
      assert.equal(m0.hasTransfer('x'), false);
      assert.equal(n0.sent.at(-1)?.type, 'transfer-cancel');
      assert.deepEqual(ev1.at(-1), { type: 'cancelled', role: 'receiver', transferId: 'x', reason, remote: true });
      n0.drain();
      assert.equal(n0.sent.filter((m) => m.type === 'transfer-chunk').length, 16, 'no chunks after cancel');
    });
  }

  it('enforces the 15 s stall deadline for senders and receivers on tick(nowMs) with zero timers', async () => {
    const clock = { ms: 1_000 };
    const { n0, n1, m0, m1, ev0, ev1 } = setupTransfer(clock);
    const payload = payloadOf(600 * 1024);
    const sha = await computeSha256Hex(payload);
    await m0.startSend({ transferId: 's', recipientSlot: 1, payload, payloadSha256: sha });
    m1.expectReceive({ transferId: 'r', senderSlot: 0, totalBytes: 10, expectedSha256: sha });
    m0.tick(1_000 + DEFAULT_TRANSFER_STALL_DEADLINE_MS);
    assert.equal(m0.hasTransfer('s'), true, 'exactly at the deadline is still alive');
    m0.tick(1_000 + DEFAULT_TRANSFER_STALL_DEADLINE_MS + 1);
    assert.deepEqual(ev0.at(-1), {
      type: 'cancelled',
      role: 'sender',
      transferId: 's',
      reason: 'error',
      remote: false,
    });
    m1.tick(1_000 + DEFAULT_TRANSFER_STALL_DEADLINE_MS + 1);
    assert.deepEqual(ev1.at(-1), {
      type: 'cancelled',
      role: 'receiver',
      transferId: 'r',
      reason: 'error',
      remote: false,
    });
    assert.deepEqual(n1.sent.at(-1), { type: 'transfer-cancel', transferId: 'r', attemptId: 1, reason: 'error' });
    assert.equal(n0.sent.at(-1)?.type, 'transfer-cancel');
  });

  it('tick() safety-pumps a missed low-water event; resumeTransfer rewinds to the receiver offset and validates it', async () => {
    const clock = { ms: 1_000 };
    const { n0, m0 } = setupTransfer(clock);
    const payload = payloadOf(600 * 1024);
    const sha = await computeSha256Hex(payload);
    await m0.startSend({ transferId: 'p', recipientSlot: 1, payload, payloadSha256: sha });
    n0.drain(false);
    clock.ms += 500;
    m0.tick(clock.ms);
    assert.equal(m0.getSenderProgress('p')?.bytesSent, 512 * 1024, 'tick pumped the next window');
    n0.drain(false);
    const resumed = m0.resumeTransfer('p', 32_768);
    assert.equal(resumed?.bytesSent, 32_768 + 256 * 1024);
    const resends = n0.sent.filter((m) => m.type === 'transfer-chunk' && m.offset === 32_768);
    assert.equal(resends.length, 2);
    assert.throws(() => m0.resumeTransfer('p', payload.length + 1), RangeError);
    assert.equal(m0.resumeTransfer('missing', 0), null);
    m0.dispose();
    assert.equal(m0.hasTransfer('p'), false);
  });
});

const chunkOffsets = (n: Node) => n.sent.flatMap((m) => (m.type === 'transfer-chunk' ? [m.offset] : []));

describe('ControlTransferManager review fixes (Stage 2 S7)', () => {
  it('retains a fully-enqueued sender for resume after a tail drop, then clears on confirmDelivery or bounded expiry', async () => {
    const clock = { ms: 1_000 };
    const { n0, m0, ev0 } = setupTransfer(clock);
    const payload = payloadOf(40_000);
    const sha = await computeSha256Hex(payload);
    const done = await m0.startSend({ transferId: 'tail', recipientSlot: 1, payload, payloadSha256: sha });
    assert.equal(done.complete, true);
    assert.deepEqual(chunkOffsets(n0), [0, 16_384, 32_768]);
    assert.equal(ev0.filter((e) => e.type === 'sent').length, 1);
    assert.equal(m0.hasTransfer('tail'), true, 'retained after local enqueue hit 100%');

    // Tail dropped after local enqueue: the receiver's last contiguous byte is 16384 -> resume re-sends the tail.
    const resumed = m0.resumeTransfer('tail', 16_384);
    assert.equal(resumed?.complete, true);
    assert.deepEqual(chunkOffsets(n0).slice(3), [16_384, 32_768]);
    assert.equal(ev0.filter((e) => e.type === 'sent').length, 2, 'completion is re-emitted after a resume');
    m0.tick(clock.ms + 10);
    assert.deepEqual(chunkOffsets(n0).length, 5, 'tick never re-pumps a completed sender');
    assert.equal(m0.confirmDelivery('tail'), true);
    assert.deepEqual([m0.hasTransfer('tail'), m0.confirmDelivery('tail')], [false, false]);

    await m0.startSend({ transferId: 'exp', recipientSlot: 1, payload, payloadSha256: sha });
    m0.tick(clock.ms + DEFAULT_TRANSFER_STALL_DEADLINE_MS);
    assert.equal(m0.hasTransfer('exp'), true, 'exactly at the deadline is still retained');
    const eventsBefore = ev0.length;
    m0.tick(clock.ms + DEFAULT_TRANSFER_STALL_DEADLINE_MS + 1);
    assert.equal(m0.hasTransfer('exp'), false);
    assert.equal(ev0.length, eventsBefore, 'bounded expiry is silent (no error cancel)');

    await m0.startSend({ transferId: 'cx', recipientSlot: 1, payload, payloadSha256: sha });
    m0.syncRoomView(transferView({ attemptId: 2 }));
    assert.deepEqual(ev0.at(-1), {
      type: 'cancelled',
      role: 'sender',
      transferId: 'cx',
      reason: 'attempt-closed',
      remote: false,
    });
  });

  it('cancels a startSend whose room changes during the async payload hash before sending any chunk', async () => {
    for (const [name, next, reason] of [
      ['attempt change', transferView({ attemptId: 2 }), 'attempt-closed'],
      ['ROM change', transferView({ romSha256: 'b'.repeat(64) }), 'rom-changed'],
      ['recipient departed', transferView({ recipient: { pid: null } }), 'recipient-departed'],
    ] as const) {
      const clock = { ms: 1_000 };
      const { n0, m0, ev0 } = setupTransfer(clock);
      const pending = m0.startSend({ transferId: 'p', recipientSlot: 1, payload: payloadOf(50_000) });
      await assert.rejects(
        () => m0.startSend({ transferId: 'p', recipientSlot: 1, payload: payloadOf(8) }),
        /Duplicate/,
      );
      m0.syncRoomView(next);
      const res = await pending;
      assert.deepEqual([res.cancelled, res.bytesSent, res.complete], [true, 0, false], name);
      assert.equal(n0.sent.length, 0, `${name}: no chunk or cancel is ever sent under the new room`);
      assert.deepEqual(ev0.at(-1), { type: 'cancelled', role: 'sender', transferId: 'p', reason, remote: false });
      assert.equal(m0.hasTransfer('p'), false);
    }

    const clock = { ms: 1_000 };
    const { n0, m0, ev0 } = setupTransfer(clock);
    const remote = m0.startSend({ transferId: 'r', recipientSlot: 1, payload: payloadOf(50_000) });
    for (const h of n0.ctrlH) h(1, { type: 'transfer-cancel', transferId: 'r', attemptId: 1, reason: 'error' });
    assert.equal((await remote).cancelled, true);
    assert.deepEqual(ev0.at(-1), { type: 'cancelled', role: 'sender', transferId: 'r', reason: 'error', remote: true });

    const { m0: m2, ev0: ev2 } = setupTransfer(clock);
    const disposed = m2.startSend({ transferId: 'd', recipientSlot: 1, payload: payloadOf(50_000) });
    m2.dispose();
    assert.equal((await disposed).cancelled, true);
    assert.equal(ev2.at(-1)?.type, 'cancelled');
  });

  it('paces unmonitored transports in bounded 64 KiB bursts per pump and leaves the rest to tick()', async () => {
    const clock = { ms: 1_000 };
    const { n0, n1 } = setupTransfer(clock);
    const lows = new Set<() => void>();
    const buffer = { monitored: false };
    const m0 = new ControlTransferManager({
      transport: n0.transport,
      buffer: {
        getControlBufferedAmount: () => 0,
        onControlBufferLow: (h) => (lows.add(h), () => lows.delete(h)),
        hasControlBufferMonitor: () => buffer.monitored,
      },
      nowMs: () => clock.ms,
    });
    m0.syncRoomView(transferView());
    const payload = payloadOf(600 * 1024);
    const sha = await computeSha256Hex(payload);
    const first = await m0.startSend({ transferId: 'u', recipientSlot: 1, payload, payloadSha256: sha });
    assert.deepEqual([chunkOffsets(n0).length, first.bytesSent, first.pausedForBackpressure], [4, 64 * 1024, true]);
    for (const expected of [8, 12]) {
      clock.ms += 1_000;
      m0.tick(clock.ms);
      assert.equal(chunkOffsets(n0).length, expected);
    }
    // Once the adapter reports real buffering, native high-water pacing (256 KiB) applies instead.
    buffer.monitored = true;
    clock.ms += 1_000;
    m0.tick(clock.ms);
    assert.equal(chunkOffsets(n0).length, 38, 'monitored + buffered=0: the remainder is enqueued in one pump');
    assert.equal(n1.sent.length, 0);
  });

  it('ignores stale-attempt transfer-cancel on pending sends, active senders, and active receivers (PRRT_kwDORqx_Dc7B_HdZ)', async () => {
    const clock = { ms: 1_000 };
    const { n0, n1, m0, m1 } = setupTransfer(clock);
    const v2 = transferView({ attemptId: 2 });
    m0.syncRoomView(v2);
    m1.syncRoomView(v2);
    const payload = payloadOf(64 * 1024);
    const sha = await computeSha256Hex(payload);

    // 1) Stale attempt=1 cancel must NOT cancel an attempt=2 pendingSend during async SHA-256 hashing.
    const pendingRes = m0.startSend({ transferId: 'same-id', recipientSlot: 1, payload });
    for (const h of n0.ctrlH) h(1, { type: 'transfer-cancel', transferId: 'same-id', attemptId: 1, reason: 'error' });
    const sent = await pendingRes;
    assert.deepEqual([sent.cancelled, sent.bytesSent > 0], [false, true]);

    // 2) Stale attempt=1 cancel must NOT cancel an active attempt=2 sender or receiver; matching attempt=2 does.
    m1.expectReceive({ transferId: 'x', senderSlot: 0, totalBytes: payload.length, expectedSha256: sha });
    await m0.startSend({ transferId: 'x', recipientSlot: 1, payload, payloadSha256: sha });
    assert.deepEqual([m0.hasTransfer('x'), m1.hasTransfer('x')], [true, true]);

    for (const h of n0.ctrlH) h(1, { type: 'transfer-cancel', transferId: 'x', attemptId: 1, reason: 'error' });
    for (const h of n1.ctrlH) h(0, { type: 'transfer-cancel', transferId: 'x', attemptId: 1, reason: 'error' });
    assert.deepEqual([m0.hasTransfer('x'), m1.hasTransfer('x')], [true, true]);

    for (const h of n0.ctrlH) h(1, { type: 'transfer-cancel', transferId: 'x', attemptId: 2, reason: 'error' });
    for (const h of n1.ctrlH) h(0, { type: 'transfer-cancel', transferId: 'x', attemptId: 2, reason: 'error' });
    assert.deepEqual([m0.hasTransfer('x'), m1.hasTransfer('x')], [false, false]);
  });
});

class DeferredLiveKitRoom implements LiveKitRoomLike {
  readonly pending: Array<() => void> = [];
  readonly published: Array<LiveKitPublishOptions> = [];
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  publishData(_payload: Uint8Array<ArrayBuffer>, options: LiveKitPublishOptions): Promise<void> {
    this.published.push(options);
    return new Promise<void>((resolve) => this.pending.push(resolve));
  }
  onDataReceived(_h: LiveKitDataHandler): () => void {
    return () => {};
  }
  onReconnecting = (_h: () => void) => () => {};
  onReconnected = (_h: () => void) => () => {};
  onDisconnected = (_h: () => void) => () => {};
}

describe('LiveKitAdapter control buffering (Stage 2 S7)', () => {
  it('tracks in-flight control bytes, fires low-water when they settle, and is detected by the coordinator', async () => {
    const room = new DeferredLiveKitRoom();
    const adapter = new LiveKitAdapter({ localSlot: 0, loadLiveKit: async () => ({ createRoom: () => room }) });
    await adapter.connect({
      provider: 'livekit',
      endpointUrl: 'wss://lk.example.test',
      sessionId: 'lk-1',
      token: 'tok',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    const clock = { ms: 1_000 };
    const coord = makePeer(0, clock).coord;
    assert.equal(coord.hasControlBufferMonitor(), false, 'no adapter attached -> unmonitored');
    coord.attachSfuAdapter(adapter);
    assert.equal(coord.hasControlBufferMonitor(), true);
    let fired = 0;
    coord.onControlBufferLow(() => void (fired += 1));

    const chunk = (offset: number): ControlMessage => ({
      type: 'transfer-chunk',
      transferId: 'lk',
      attemptId: 1,
      recipient: 1,
      offset,
      sha256: 'c'.repeat(64),
      dataB64: 'A'.repeat(20_000),
    });
    for (let i = 0; i < 5; i += 1) adapter.sendControl(chunk(i));
    assert.equal(room.pending.length, 5);
    assert.ok(adapter.getControlBufferedAmount() > DEFAULT_LOW_WATER_BYTES);
    assert.equal(coord.getControlBufferedAmount(), adapter.getControlBufferedAmount());
    assert.equal(fired, 0, 'no low-water event while above the mark');
    let settled = 0;
    while (adapter.getControlBufferedAmount() > DEFAULT_LOW_WATER_BYTES) {
      room.pending[settled]!();
      settled += 1;
      await flush();
    }
    assert.ok(settled >= 1 && settled < 5);
    assert.ok(fired >= 1, 'low-water fires once in-flight bytes settle at or below the mark');
    assert.ok(adapter.getControlBufferedAmount() <= DEFAULT_LOW_WATER_BYTES);
    for (const resolve of room.pending.slice(settled)) resolve();
    await flush();
    assert.equal(adapter.getControlBufferedAmount(), 0);

    const before = fired;
    adapter.sendControl(chunk(9));
    adapter.close();
    for (const resolve of room.pending) resolve();
    await flush();
    assert.equal(adapter.getControlBufferedAmount(), 0);
    assert.equal(fired, before + 0, 'handlers are cleared on close(): no events after disconnect');
  });
});

describe('RoomTransportCoordinator ICE refresh (Stage 2 S7)', () => {
  const turnA: IceServerLike[] = [{ urls: ['turn:a.example:3478?transport=udp'], username: 'u', credential: 'c' }];
  const turnB: IceServerLike[] = [{ urls: 'turns:b.example:5349', username: 'u2', credential: 'c2' }];

  it('sameIceServers is deterministic and order/credential sensitive', () => {
    assert.equal(sameIceServers([], []), true);
    assert.equal(sameIceServers(turnA, [{ ...turnA[0]! }]), true);
    assert.equal(sameIceServers([{ urls: 'stun:s' }], [{ urls: ['stun:s'] }]), true);
    assert.equal(sameIceServers(turnA, turnB), false);
    assert.equal(sameIceServers(turnA, [{ ...turnA[0]!, credential: 'other' }]), false);
    assert.equal(sameIceServers(turnA, []), false);
  });

  it('is a no-op when unchanged and updates an active probe in place via setConfiguration without signaling drift', () => {
    const clock = { ms: 1_000 };
    const p = makePeer(0, clock);
    p.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    assert.equal(p.pcs.length, 1);
    p.coord.updateIceServers([], clock.ms);
    assert.deepEqual([p.pcs.length, p.pcs[0]!.closed], [1, false], 'identical servers never disturb the probe');
    p.coord.updateIceServers(turnA, clock.ms);
    assert.deepEqual([p.pcs.length, p.pcs[0]!.closed], [1, false], 'probing: updated in place via setConfiguration');
    assert.deepEqual(p.pcs[0]!.configs, [
      [{ urls: ['turn:a.example:3478?transport=udp'], username: 'u', credential: 'c' }],
    ]);
    assert.deepEqual(p.coord.getAdapterIceServers(), turnA);
    p.coord.updateIceServers([{ ...turnA[0]! }], clock.ms);
    assert.equal(p.pcs[0]!.configs.length, 1, 'structurally equal refresh is a no-op');
  });

  it('applies in place (setConfiguration) without dropping a live direct path', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    await promote(a, b, makeView([P0, P1]), clock);
    assert.equal(a.coord.getActivePath(), 'direct-1v1');
    a.coord.updateIceServers(turnA, clock.ms);
    assert.deepEqual([a.pcs.length, a.pcs[0]!.closed, a.coord.getActivePath()], [1, false, 'direct-1v1']);
    assert.deepEqual(a.pcs[0]!.configs, [
      [{ urls: ['turn:a.example:3478?transport=udp'], username: 'u', credential: 'c' }],
    ]);
    assert.equal(a.coord.getDirectState()?.phase, 'direct-connected');
  });

  it('re-probes with the new servers after a fallback to the SFU', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    await promote(a, b, makeView([P0, P1]), clock);
    a.coord.onNetworkChanged(clock.ms + 1);
    assert.equal(a.coord.getDirectState()?.phase, 'sfu-connected');
    a.coord.updateIceServers(turnB, clock.ms + 2);
    assert.deepEqual([a.pcs.length, a.coord.getDirectState()?.phase], [2, 'direct-probing']);
    assert.deepEqual(a.iceArgs.at(-1), [{ urls: 'turns:b.example:5349', username: 'u2', credential: 'c2' }]);
  });

  it('preserves refreshed TURN ICE when updateIceServers arrives before onSfuConnected, then resets on disconnect', () => {
    const clock = { ms: 1_000 };
    const p = makePeer(0, clock);
    const stunOnly: IceServerLike[] = [{ urls: 'stun:stun.example:3478' }];
    p.sfu.connected = false;
    p.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    assert.equal(p.pcs.length, 0);

    // /api/v2/sfu/ice completes while transport.attachAndConnect is still in flight
    p.coord.updateIceServers(turnA, clock.ms + 1);
    p.sfu.connected = true;
    p.coord.onSfuConnected(stunOnly, clock.ms + 2);

    assert.equal(p.pcs.length, 1);
    assert.deepEqual(p.coord.getAdapterIceServers(), turnA);
    assert.deepEqual(p.iceArgs.at(-1), [
      { urls: ['turn:a.example:3478?transport=udp'], username: 'u', credential: 'c' },
    ]);

    // Disconnect clears the stale refresh flag so a fresh SFU session adopts its new grant cleanly
    p.sfu.connected = false;
    p.coord.onSfuDisconnected();
    p.sfu.connected = true;
    p.coord.onSfuConnected(stunOnly, clock.ms + 3);
    assert.deepEqual(p.coord.getAdapterIceServers(), stunOnly);
    assert.deepEqual(p.iceArgs.at(-1), [{ urls: 'stun:stun.example:3478' }]);
  });

  it('detects a real CfRealtimeAdapter as a monitored control buffer', () => {
    const clock = { ms: 1_000 };
    const coord = makePeer(0, clock).coord;
    const adapter = new CfRealtimeAdapter({ localSlot: 0, fetchImpl: async () => new Response('nf', { status: 404 }) });
    let subscriptions = 0;
    const subscribe = adapter.onControlBufferLow.bind(adapter);
    adapter.onControlBufferLow = (h) => {
      subscriptions += 1;
      return subscribe(h);
    };
    assert.equal(coord.hasControlBufferMonitor(), false);
    coord.attachSfuAdapter(adapter);
    assert.equal(coord.hasControlBufferMonitor(), true);
    assert.equal(coord.getControlBufferedAmount(), adapter.getControlBufferedAmount());
    assert.equal(subscriptions, 1, 'coordinator subscribed to the adapter low-water event');
    adapter.close();
  });
});

describe('RoomTransportCoordinator early-signal & initiator-first recovery (PRRT_kwDORqx_Dc7B_HdR)', () => {
  it('buffers early rtc-signal on initiator-first RoomView order and promotes once responder syncs', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);

    // Initiator (slot 0) starts and emits its offer BEFORE responder has a DirectPathController.
    a.coord.syncRoomView(view, 'p0', clock.ms);
    await flush();
    assert.deepEqual([a.pcs.length, b.pcs.length], [1, 0]);
    assert.equal(a.coord.getDirectState()?.offerSent, true);

    // Responder catches up later: buffered offer drains immediately upon reconcile().
    b.coord.syncRoomView(view, 'p1', clock.ms);
    await flush();
    assert.equal(b.coord.getDirectState()?.remoteOfferAccepted, true);
    const dc1 = new FakeDc('inputs');
    b.pcs[0]!.ondatachannel?.({ channel: dc1 });
    a.pcs[0]!.createdDc!.openPair(dc1);
    assert.deepEqual([a.coord.getActivePath(), b.coord.getActivePath()], ['direct-1v1', 'direct-1v1']);
  });

  it('replays offer/ICE on tick when responder missed the initial SFU broadcast and dedupes duplicate offers', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);
    a.sfu.peer = null; // Responder not subscribed on SFU when initiator sends initial offer.

    a.coord.syncRoomView(view, 'p0', clock.ms);
    await flush();
    assert.equal(
      a.sfu.sentControls.some((m) => m.type === 'rtc-signal' && m.signal.kind === 'offer'),
      true,
    );

    // Responder attaches later, missing the first broadcast.
    a.sfu.peer = b.sfu;
    b.coord.syncRoomView(view, 'p1', clock.ms);
    await flush();
    assert.equal(b.coord.getDirectState()?.remoteOfferAccepted, false);

    // Initiator tick replays offer/ICE cleanly after DIRECT_OFFER_REPLAY_INTERVAL_MS.
    clock.ms += 600;
    a.coord.tick(clock.ms);
    await flush();
    assert.equal(b.coord.getDirectState()?.remoteOfferAccepted, true);
    assert.equal(b.pcs[0]!.remoteDescCalls, 1);

    // A duplicate replayed offer never re-invokes setRemoteDescription on the responder PC.
    clock.ms += 600;
    const offerMsg = a.sfu.sentControls.find((m) => m.type === 'rtc-signal' && m.signal.kind === 'offer')!;
    for (const h of b.sfu.ctrlH) h(0, offerMsg);
    await flush();
    assert.equal(b.pcs[0]!.remoteDescCalls, 1);

    const dc1 = new FakeDc('inputs');
    b.pcs[0]!.ondatachannel?.({ channel: dc1 });
    a.pcs[0]!.createdDc!.openPair(dc1);
    assert.deepEqual([a.coord.getActivePath(), b.coord.getActivePath()], ['direct-1v1', 'direct-1v1']);
  });

  it('performs bounded retries on direct-probe-timeout across >4s join skew without retrying forever', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);
    a.sfu.peer = null;

    // Initiator times out after 4s before responder connects.
    a.coord.syncRoomView(view, 'p0', clock.ms);
    await flush();
    clock.ms += 4_001;
    a.coord.tick(clock.ms);
    assert.deepEqual([a.coord.getDirectState()?.phase, a.pcs[0]!.closed], ['sfu-connected', true]);

    // Responder arrives late; after cooldown, initiator rebuilds and both promote to direct-1v1.
    a.sfu.peer = b.sfu;
    b.coord.syncRoomView(view, 'p1', clock.ms);
    await flush();
    clock.ms += DIRECT_PROBE_RETRY_COOLDOWN_MS;
    a.coord.tick(clock.ms);
    await flush();
    assert.equal(a.pcs.length, 2);
    const dc1 = new FakeDc('inputs');
    b.pcs[0]!.ondatachannel?.({ channel: dc1 });
    a.pcs[1]!.createdDc!.openPair(dc1);
    assert.deepEqual([a.coord.getActivePath(), b.coord.getActivePath()], ['direct-1v1', 'direct-1v1']);

    // Isolated initiator without responder stops strictly after MAX_DIRECT_PROBE_TIMEOUT_RETRIES.
    const loneClock = { ms: 1_000 };
    const lone = makePeer(0, loneClock);
    lone.coord.syncRoomView(view, 'p0', loneClock.ms);
    for (let i = 0; i < MAX_DIRECT_PROBE_TIMEOUT_RETRIES + 2; i += 1) {
      loneClock.ms += 4_001;
      lone.coord.tick(loneClock.ms);
      loneClock.ms += DIRECT_PROBE_RETRY_COOLDOWN_MS;
      lone.coord.tick(loneClock.ms);
    }
    assert.equal(lone.pcs.length, 1 + MAX_DIRECT_PROBE_TIMEOUT_RETRIES);
  });

  it('keeps unilateral mid-probe TURN refresh in place and restarts responder PC if a peer sends a new offer SDP (PRRT_kwDORqx_Dc7B_hJy)', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);
    a.coord.syncRoomView(view, 'p0', clock.ms);
    b.coord.syncRoomView(view, 'p1', clock.ms);
    await flush();
    assert.equal(b.pcs[0]!.remoteDescCalls, 1);

    // Unilateral TURN refresh mid-probe updates PC in place without emitting a mismatched second offer.
    const turnMidProbe: IceServerLike[] = [{ urls: 'turns:mid.example:5349', username: 'u', credential: 'c' }];
    const offersBefore = a.sfu.sentControls.filter((m) => m.type === 'rtc-signal' && m.signal.kind === 'offer').length;
    a.coord.updateIceServers(turnMidProbe, clock.ms + 10);
    await flush();
    const offersAfter = a.sfu.sentControls.filter((m) => m.type === 'rtc-signal' && m.signal.kind === 'offer').length;
    assert.deepEqual([a.pcs.length, a.pcs[0]!.closed, offersAfter], [1, false, offersBefore]);

    // And if a peer sends a genuinely new offer SDP at the same probeGeneration (e.g. post-timeout rebuild),
    // the responder restarts its PC and applies the new SDP cleanly.
    const offer2 = a.sfu.sentControls.find((m) => m.type === 'rtc-signal' && m.signal.kind === 'offer')!;
    assert.equal(offer2.type, 'rtc-signal');
    for (const h of b.sfu.ctrlH) h(0, { ...offer2, signal: { kind: 'offer', sdp: 'v=0-offer-rebuilt' } });
    await flush();
    assert.deepEqual([b.pcs.length, b.pcs[0]!.closed, b.pcs[1]!.remoteDescCalls], [2, true, 1]);

    const dc1 = new FakeDc('inputs');
    b.pcs[1]!.ondatachannel?.({ channel: dc1 });
    a.pcs[0]!.createdDc!.openPair(dc1);
    assert.deepEqual([a.coord.getActivePath(), b.coord.getActivePath()], ['direct-1v1', 'direct-1v1']);
  });

  it('propagates initial TURN ICE via onSfuConnected to an already-started probing PC (PRRT_kwDORqx_Dc7B_1Hh)', () => {
    const clock = { ms: 1_000 };
    const p = makePeer(0, clock);
    const turnInit: IceServerLike[] = [{ urls: 'turns:init.example:5349', username: 'u', credential: 'c' }];

    // SFU connection transitions connected while attachAndConnect is still syncing remote peers,
    // so reconcile() starts the probing PC before onSfuConnected(turnInit) runs.
    p.sfu.connected = true;
    p.coord.syncRoomView(makeView([P0, P1]), 'p0', clock.ms);
    assert.deepEqual([p.pcs.length, p.pcs[0]!.configs.length], [1, 0]);

    p.coord.onSfuConnected(turnInit, clock.ms + 5);
    assert.deepEqual([p.pcs.length, p.pcs[0]!.closed], [1, false]);
    assert.deepEqual(p.pcs[0]!.configs, [[{ urls: 'turns:init.example:5349', username: 'u', credential: 'c' }]]);
    assert.deepEqual(p.coord.getAdapterIceServers(), turnInit);
  });

  it('gates direct probing on zero spectators and restricts LiveKit rtc-signal to destinationIdentities (PRRT_kwDORqx_Dc7B_8W0)', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    assert.equal(planDirectPath(makeView([P0, P1], { spectatorCount: 1 }), 'p0'), null);

    // Zero PCs & zero rtc-signal emitted when spectator is already present.
    a.coord.syncRoomView(makeView([P0, P1], { spectatorCount: 1 }), 'p0', clock.ms);
    await flush();
    assert.deepEqual([a.pcs.length, a.sfu.sentControls.length], [0, 0]);

    // Spectator joins mid-direct-match: direct path tears down immediately to protect player IPs.
    await promote(a, b, makeView([P0, P1], { spectatorCount: 0 }), clock);
    assert.equal(a.coord.getActivePath(), 'direct-1v1');
    a.coord.syncRoomView(makeView([P0, P1], { spectatorCount: 1 }), 'p0', clock.ms + 10);
    assert.deepEqual([a.coord.getActivePath(), a.pcs[0]!.closed, a.coord.getDirectState()], ['sfu', true, null]);

    // LiveKitAdapter routes targeted rtc-signal strictly to `<roomId>:<attemptId>:<slot>:player` and fails closed without a valid JWT sub.
    const lkJwt = (sub: string) => {
      const b64url = (v: Record<string, string>) => Buffer.from(JSON.stringify(v)).toString('base64url');
      return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub })}.sig`;
    };
    const room = new DeferredLiveKitRoom();
    const lk = new LiveKitAdapter({ localSlot: 0, loadLiveKit: async () => ({ createRoom: () => room }) });
    await lk.connect({
      provider: 'livekit',
      endpointUrl: 'wss://lk.example.test',
      sessionId: 'lk-s1',
      token: lkJwt('RM01:2:0:player'),
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    lk.sendControl(
      {
        type: 'rtc-signal',
        attemptId: 2,
        epoch: 1,
        probeGeneration: 1,
        fromSlot: 0,
        targetSlot: 1,
        signal: { kind: 'offer', sdp: 'v=0' },
      },
      1,
    );
    assert.deepEqual(room.published.at(-1)?.destinationIdentities, ['RM01:2:1:player']);

    // Without a valid identity prefix, raw rtc-signal MUST NOT broadcast untargeted (fail closed).
    const badRoom = new DeferredLiveKitRoom();
    const badLk = new LiveKitAdapter({ localSlot: 0, loadLiveKit: async () => ({ createRoom: () => badRoom }) });
    await badLk.connect({
      provider: 'livekit',
      endpointUrl: 'wss://lk.example.test',
      sessionId: 'lk-bad',
      token: 'opaque-non-jwt-token',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    badLk.sendControl(
      {
        type: 'rtc-signal',
        attemptId: 2,
        epoch: 1,
        probeGeneration: 1,
        fromSlot: 0,
        targetSlot: 1,
        signal: { kind: 'offer', sdp: 'v=0' },
      },
      1,
    );
    assert.equal(badRoom.published.length, 0);
  });

  it('routes direct rtc-signal solely via unicast DirectSignalPort and blocks rtc-signal on CfRealtimeAdapter (PRRT_kwDORqx_Dc7CAXJQ)', async () => {
    const clock = { ms: 1_000 };
    const [a, b] = makePair(clock);
    const view = makeView([P0, P1]);

    const portHandlers: [
      Set<(from: number, m: ControlRtcSignal) => void>,
      Set<(from: number, m: ControlRtcSignal) => void>,
    ] = [new Set(), new Set()];
    const relayed: ControlRtcSignal[] = [];
    const makePort = (slot: 0 | 1): DirectSignalPort => ({
      sendRtcSignal(msg) {
        relayed.push(msg);
        for (const h of portHandlers[1 - slot]!) h(slot, msg);
      },
      onRtcSignal(h) {
        portHandlers[slot]!.add(h);
        return () => void portHandlers[slot]!.delete(h);
      },
    });
    a.coord.attachSignalPort(makePort(0));
    b.coord.attachSignalPort(makePort(1));

    a.coord.syncRoomView(view, 'p0', clock.ms);
    b.coord.syncRoomView(view, 'p1', clock.ms);
    await flush();

    // All direct SDP offers/answers traverse the private unicast DirectSignalPort, ZERO via broadcast SFU control.
    assert.ok(relayed.some((m) => m.signal.kind === 'offer'));
    assert.ok(relayed.some((m) => m.signal.kind === 'answer'));
    assert.equal(a.sfu.sentControls.filter((m) => m.type === 'rtc-signal').length, 0);
    assert.equal(b.sfu.sentControls.filter((m) => m.type === 'rtc-signal').length, 0);

    // CfRealtimeAdapter drops both outbound and inbound `rtc-signal` even if called directly.
    const sentFrames: Array<string | Uint8Array> = [];
    const makeFakeDc = (label: string) => ({
      label,
      readyState: 'open' as const,
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: null,
      binaryType: 'arraybuffer',
      onopen: null,
      onclose: null,
      onmessage: null,
      send(data: string | Uint8Array) {
        sentFrames.push(data);
      },
      close() {},
    });
    let step = 0;
    const cf = new CfRealtimeAdapter({
      localSlot: 0,
      fetchImpl: async () => {
        step += 1;
        if (step === 1) {
          return Response.json({ sessionId: 'cf-sess-0', sessionDescription: { type: 'answer', sdp: 'v=0' } });
        }
        return Response.json({
          dataChannels: [
            { location: 'local', dataChannelName: 'inputs', id: 1 },
            { location: 'local', dataChannelName: 'control', id: 2 },
          ],
        });
      },
      createPeerConnection: () => ({
        createDataChannel: (label) => makeFakeDc(label),
        createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        close: () => {},
      }),
    });
    await cf.connect({
      provider: 'cloudflare-realtime',
      endpointUrl: 'https://cf.example.test',
      sessionId: 'req-0',
      token: 'tok-0',
      role: 'player',
      expiresAtMs: Date.now() + 60_000,
    });
    cf.sendControl(
      {
        type: 'rtc-signal',
        attemptId: 1,
        epoch: 2,
        probeGeneration: 1,
        fromSlot: 0,
        targetSlot: 1,
        signal: { kind: 'offer', sdp: 'v=0-secret' },
      },
      1,
    );
    assert.equal(sentFrames.length, 0, 'CfRealtimeAdapter MUST NOT transmit rtc-signal on shared broadcast control');
    cf.sendControl({ type: 'manual-resync-request', attemptId: 1, requesterSlot: 0, reason: 'user-opt-in' }, 1);
    assert.equal(sentFrames.length, 1, 'non-signal control messages still transmit over CfRealtimeAdapter');
    cf.close();
  });
});
