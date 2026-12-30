import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ControlMessageSchema,
  type ControlMessage,
  type ControlRtcSignal,
} from '../../shared/protocol/control-schemas.ts';
import type { TransportAdapter, TransportPath } from '../../web/netcode/transport-iface.ts';
import { DirectPathController } from '../../web/transport/direct-path-controller.ts';
import {
  DIRECT_DISCONNECT_GRACE_MS,
  MAX_INPUT_DC_BUFFERED_BYTES,
  type DirectDataChannelLike,
  type DirectIceCandidateInit,
  type DirectPeerConnectionLike,
  type DirectStatsEntry,
} from '../../web/transport/direct-peer-adapter.ts';
import { DIRECT_CONNECT_DEADLINE_MS } from '../../web/transport/dual-path.ts';

interface FakeSfu extends TransportAdapter {
  peer: FakeSfu | null;
  rttMs: number;
  readonly sentControls: ControlMessage[];
  readonly peerControls: Array<{ from: number; msg: ControlMessage }>;
  readonly sentInputs: Uint8Array[];
  deliverControl(from: number, m: ControlMessage): void;
}

function createFakeSfu(localSlot: number): FakeSfu {
  const inH = new Set<(from: number, p: Uint8Array) => void>();
  const ctrlH = new Set<(from: number, m: ControlMessage) => void>();
  const sentControls: ControlMessage[] = [];
  const peerControls: Array<{ from: number; msg: ControlMessage }> = [];
  const sentInputs: Uint8Array[] = [];
  const sfu: FakeSfu = {
    localSlot,
    peer: null,
    rttMs: 15,
    sentControls,
    peerControls,
    sentInputs,
    getActivePath: (): TransportPath => 'sfu',
    getRttMs: () => sfu.rttMs,
    sendInputs: (p) => void sentInputs.push(p),
    sendControl(m) {
      const validated = ControlMessageSchema.parse(m);
      sentControls.push(validated);
      if (sfu.peer) {
        sfu.peer.peerControls.push({ from: localSlot, msg: validated });
        sfu.peer.deliverControl(localSlot, validated);
      }
    },
    deliverControl(from, m) {
      for (const h of ctrlH) h(from, m);
    },
    onInputs: (h) => (inH.add(h), () => inH.delete(h)),
    onControl: (h) => (ctrlH.add(h), () => ctrlH.delete(h)),
    switchPath() {},
    close: () => (inH.clear(), ctrlH.clear()),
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
  readonly addedIce: DirectIceCandidateInit[] = [];
  readonly setRemoteCalls: string[] = [];
  closed = false;
  statsRttSec = 0.012;
  createDataChannel = (label: string) => (this.createdDc = new FakeDc(label));
  createOffer = async () => ({ type: 'offer' as const, sdp: 'v=0-offer' });
  createAnswer = async () => ({ type: 'answer' as const, sdp: 'v=0-answer' });
  setLocalDescription = async () => {};
  setRemoteDescription = async (d: { readonly type: 'offer' | 'answer'; readonly sdp: string }) =>
    void this.setRemoteCalls.push(`${d.type}:${d.sdp}`);
  addIceCandidate = async (c: DirectIceCandidateInit) => void this.addedIce.push(c);
  getStats = async (): Promise<{ values(): Iterable<DirectStatsEntry> }> => [
    { type: 'candidate-pair', state: 'succeeded', nominated: true, currentRoundTripTime: this.statsRttSec },
  ];
  close() {
    this.closed = true;
    this.iceConnectionState = 'closed';
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const ELIGIBLE = { activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false } as const;
const sig = (probeGeneration: number, signal: ControlRtcSignal['signal']): ControlRtcSignal => ({
  type: 'rtc-signal',
  attemptId: 5,
  epoch: 2,
  probeGeneration,
  fromSlot: 0,
  targetSlot: 1,
  signal,
});

describe('DirectPathController + DirectPeerAdapter (#5)', () => {
  it('completes 2-peer handshake with pre-SRD ICE buffering, ignores empty ICE, routes inputs direct, and enforces backpressure', async () => {
    const clock = { ms: 1_000 };
    const sfu0 = createFakeSfu(0);
    const sfu1 = createFakeSfu(1);
    sfu0.peer = sfu1;
    sfu1.peer = sfu0;
    const pcs: FakePc[] = [];
    const mk = (localSlot: number, remoteSlot: number, sfu: FakeSfu) =>
      new DirectPathController({
        localSlot,
        remoteSlot,
        attemptId: 5,
        epoch: 2,
        sfu,
        policy: ELIGIBLE,
        nowMs: () => clock.ms,
        createPeerConnection: () => (pcs.push(new FakePc()), pcs.at(-1)!),
      });
    const c0 = mk(0, 1, sfu0);
    const c1 = mk(1, 0, sfu1);
    assert.equal(pcs.length, 0);

    c0.onSfuOpened(clock.ms);
    c1.onSfuOpened(clock.ms);
    assert.equal(c0.startDirectProbe(clock.ms), true);
    assert.equal(c1.startDirectProbe(clock.ms), true);
    const [pc0, pc1] = [pcs[0]!, pcs[1]!];

    sfu1.deliverControl(0, sig(1, { kind: 'ice', candidate: 'cand-pre-srd', sdpMid: '0', sdpMLineIndex: 0 }));
    assert.equal(pc1.addedIce.length, 0);
    pc0.onicecandidate?.({ candidate: { candidate: '', sdpMid: '0', sdpMLineIndex: 0 } });
    assert.equal(
      sfu0.sentControls.some((m) => m.type === 'rtc-signal' && m.signal.kind === 'ice'),
      false,
    );

    await flush();
    assert.deepEqual(
      pc1.addedIce.map((c) => c.candidate),
      ['cand-pre-srd'],
    );
    assert.equal(pc0.setRemoteCalls[0], 'answer:v=0-answer');

    const dc1 = new FakeDc('inputs');
    pc1.ondatachannel?.({ channel: dc1 });
    pc0.createdDc!.openPair(dc1);
    assert.equal(c0.getState().phase, 'direct-connected');
    assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
    assert.equal(c1.getTransport().getActivePath(), 'direct-1v1');

    const rx1: Uint8Array[] = [];
    c1.getTransport().onInputs((_s, p) => rx1.push(p));
    c0.getTransport().sendInputs(new Uint8Array([1, 2, 3]), 1);
    assert.deepEqual(rx1, [new Uint8Array([1, 2, 3])]);
    assert.equal(sfu0.sentInputs.length, 0);

    pc0.createdDc!.bufferedAmount = MAX_INPUT_DC_BUFFERED_BYTES + 1;
    c0.getTransport().sendInputs(new Uint8Array([9, 9]), 1);
    assert.equal(rx1.length, 1);

    c0.getTransport().sendControl(
      { type: 'manual-resync-request', attemptId: 5, requesterSlot: 0, reason: 'user-opt-in' },
      1,
    );
    assert.equal(sfu1.peerControls.at(-1)?.msg.type, 'manual-resync-request');
    assert.equal(await c0.pollRtt(clock.ms), 12);
    c0.close();
    c1.close();
  });

  it('keeps an in-progress probe alive across tick() before deadline and promotes cleanly', async () => {
    const clock = { ms: 1_000 };
    const [sfu0, sfu1] = [createFakeSfu(0), createFakeSfu(1)];
    sfu0.peer = sfu1;
    sfu1.peer = sfu0;
    const pcs: FakePc[] = [];
    const mk = (localSlot: number, remoteSlot: number, sfu: FakeSfu) =>
      new DirectPathController({
        localSlot,
        remoteSlot,
        attemptId: 9,
        epoch: 1,
        sfu,
        policy: ELIGIBLE,
        nowMs: () => clock.ms,
        createPeerConnection: () => (pcs.push(new FakePc()), pcs.at(-1)!),
      });
    const c0 = mk(0, 1, sfu0);
    const c1 = mk(1, 0, sfu1);
    c0.onSfuOpened(clock.ms);
    c1.onSfuOpened(clock.ms);
    assert.equal(c0.startDirectProbe(clock.ms), true);
    assert.equal(c1.startDirectProbe(clock.ms), true);

    for (const nextMs of [1_001, 2_500]) {
      clock.ms = nextMs;
      c0.tick(clock.ms);
      c1.tick(clock.ms);
      assert.equal(c0.getState().phase, 'direct-probing');
      assert.notEqual(c0.getTransport().getActiveProbeGeneration(), null);
      assert.equal(c1.getState().phase, 'direct-probing');
      assert.notEqual(c1.getTransport().getActiveProbeGeneration(), null);
      assert.equal(pcs[0]!.closed, false);
      assert.equal(pcs[1]!.closed, false);
    }

    await flush();
    const dc1 = new FakeDc('inputs');
    pcs[1]!.ondatachannel?.({ channel: dc1 });
    pcs[0]!.createdDc!.openPair(dc1);
    assert.equal(c0.getState().phase, 'direct-connected');
    assert.equal(c0.getTransport().getActivePath(), 'direct-1v1');
    assert.equal(c1.getState().phase, 'direct-connected');
    assert.equal(c1.getTransport().getActivePath(), 'direct-1v1');
    c0.close();
    c1.close();
  });

  it('allocates zero PCs when sfuOnlyPreferred or non-2P, and rejects glare/stale signaling before DirectPeerAdapter', async () => {
    let pcCount = 0;
    const sfu = createFakeSfu(0);
    for (const policy of [
      { activePlayers: 2, localSfuOnlyPreferred: true, remoteSfuOnlyPreferred: false },
      { activePlayers: 3, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false },
    ]) {
      const c = new DirectPathController({
        localSlot: 0,
        remoteSlot: 1,
        attemptId: 5,
        epoch: 2,
        sfu,
        policy,
        createPeerConnection: () => ((pcCount += 1), new FakePc()),
      });
      c.onSfuOpened(100);
      assert.equal(c.startDirectProbe(100), false);
    }
    assert.equal(pcCount, 0);

    let activePc: FakePc | null = null;
    const c0 = new DirectPathController({
      localSlot: 0,
      remoteSlot: 1,
      attemptId: 5,
      epoch: 2,
      sfu,
      policy: ELIGIBLE,
      createPeerConnection: () => (activePc = new FakePc()),
    });
    c0.onSfuOpened(100);
    assert.equal(c0.startDirectProbe(100), true);
    assert.equal(c0.startDirectProbe(100), false, 'repeated startDirectProbe during direct-probing must return false');
    assert.equal(c0.getState().probeGeneration, 1);
    await flush();

    const from1 = (pg: number, signal: ControlRtcSignal['signal']): ControlRtcSignal => ({
      ...sig(pg, signal),
      fromSlot: 1,
      targetSlot: 0,
    });
    sfu.deliverControl(1, from1(1, { kind: 'offer', sdp: 'glare' }));
    assert.equal(c0.getState().lastRejection, 'glare-rejected');
    sfu.deliverControl(1, from1(99, { kind: 'answer', sdp: 'stale' }));
    assert.equal(c0.getState().lastRejection, 'stale-probe');
    sfu.deliverControl(1, from1(99, { kind: 'ice', candidate: 'stale', sdpMid: '0', sdpMLineIndex: 0 }));
    assert.equal(activePc!.setRemoteCalls.length, 0);
    assert.equal(activePc!.addedIce.length, 0);
    c0.close();
  });

  it('falls back to SFU and tears down PC on timeout, ICE fail, networkchange, 3P join, sfuOnly, and RTT degradation', async () => {
    const clock = { ms: 5_000 };
    const sfu = createFakeSfu(0);
    sfu.rttMs = 10;
    const pcs: FakePc[] = [];
    const ctrl = new DirectPathController({
      localSlot: 0,
      remoteSlot: 1,
      attemptId: 2,
      sfu,
      policy: ELIGIBLE,
      nowMs: () => clock.ms,
      createPeerConnection: () => (pcs.push(new FakePc()), pcs.at(-1)!),
    });
    ctrl.onSfuOpened(clock.ms);
    ctrl.startDirectProbe(clock.ms);
    clock.ms += DIRECT_CONNECT_DEADLINE_MS + 1;
    ctrl.tick(clock.ms);
    assert.equal(ctrl.getState().phase, 'sfu-connected');
    assert.equal(pcs[0]!.closed, true);

    ctrl.startDirectProbe(clock.ms);
    pcs[1]!.iceConnectionState = 'failed';
    pcs[1]!.oniceconnectionstatechange?.();
    assert.equal(ctrl.getState().phase, 'sfu-connected');
    assert.equal(pcs[1]!.closed, true);

    ctrl.startDirectProbe(clock.ms);
    await flush();
    pcs[2]!.createdDc!.openPair(new FakeDc('inputs'));
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    pcs[2]!.statsRttSec = 0.06;
    await ctrl.pollRtt(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    await ctrl.pollRtt(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    await ctrl.pollRtt(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'sfu');
    assert.equal(pcs[2]!.closed, true);

    // tick() RTT fallback when SFU RTT improves below directRtt - 25 (sustained CUSUM degradation).
    sfu.rttMs = 60;
    ctrl.startDirectProbe(clock.ms);
    await flush();
    pcs[3]!.createdDc!.openPair(new FakeDc('inputs'));
    pcs[3]!.statsRttSec = 0.05; // 50ms <= 60 + 25
    await ctrl.pollRtt(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    sfu.rttMs = 10; // excess=40, drift=25 -> +15 per fresh poll (5 polls hit CUSUM threshold 75; tick() alone must NOT re-score stale RTT)
    for (let i = 0; i < 4; i += 1) {
      await ctrl.pollRtt(clock.ms);
      assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    }
    ctrl.tick(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    await ctrl.pollRtt(clock.ms);
    assert.equal(ctrl.getState().phase, 'sfu-connected');
    assert.equal(ctrl.getTransport().getActivePath(), 'sfu');
    assert.equal(pcs[3]!.closed, true);

    // ICE 'disconnected' recovery < 1500ms stays direct; >= 1500ms falls back via tick().
    sfu.rttMs = 60;
    ctrl.startDirectProbe(clock.ms);
    await flush();
    pcs[4]!.createdDc!.openPair(new FakeDc('inputs'));
    pcs[4]!.iceConnectionState = 'disconnected';
    pcs[4]!.oniceconnectionstatechange?.();
    clock.ms += DIRECT_DISCONNECT_GRACE_MS - 200;
    ctrl.tick(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');
    pcs[4]!.iceConnectionState = 'connected';
    pcs[4]!.oniceconnectionstatechange?.();
    clock.ms += 2_000;
    ctrl.tick(clock.ms);
    assert.equal(ctrl.getTransport().getActivePath(), 'direct-1v1');

    pcs[4]!.iceConnectionState = 'disconnected';
    pcs[4]!.oniceconnectionstatechange?.();
    clock.ms += DIRECT_DISCONNECT_GRACE_MS;
    ctrl.tick(clock.ms);
    assert.equal(ctrl.getState().phase, 'sfu-connected');
    assert.equal(ctrl.getTransport().getActivePath(), 'sfu');
    assert.equal(pcs[4]!.closed, true);

    for (const action of [
      () => ctrl.onNetworkChanged(clock.ms),
      () => ctrl.updatePolicy({ activePlayers: 3, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: false }),
      () => {
        ctrl.updatePolicy(ELIGIBLE);
        ctrl.startDirectProbe(clock.ms);
        ctrl.updatePolicy({ activePlayers: 2, localSfuOnlyPreferred: false, remoteSfuOnlyPreferred: true });
      },
    ]) {
      ctrl.startDirectProbe(clock.ms);
      action();
      assert.equal(ctrl.getState().phase, 'sfu-connected');
      assert.equal(pcs.at(-1)!.closed, true);
    }
    ctrl.close();
  });
});
