import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import * as rt from '../../web/play/rom-transfer.ts';
import * as rts from '../../web/play/rom-transfer-step.ts';
import { ControlTransferManager } from '../../web/transport/control-transfer-manager.ts';
import { computeSha256Hex } from '../../web/transport/resumable-transfer.ts';

const { IDLE, pausedText, ROM_MAX_SIZE, romProgress, RomTransferCoordinator, receiverStep, shouldResumeRomTransfer } =
  rt;
const { afterChannelClosed, afterResumeTimedOut, chunkVerdict, headerVerdict } = rts;
const eq: typeof assert.deepEqual = assert.deepEqual;

const view = (romSha256: string | null = null, attemptId = 1): RoomView => ({
  roomId: 'RM07',
  roomVersion: 1,
  engineVersion: 'v2',
  mode: 'rollback',
  listed: true,
  hasPassword: false,
  captureAllowed: false,
  roomOwnerId: 'p0',
  matchHostSlot: 0,
  attemptId,
  delay: 2,
  gameId: 'ssb64',
  romSha256,
  sessionSaveHash: null,
  seats: [0, 1, 2, 3].map((s) => ({
    slot: s,
    pid: s < 2 ? `p${s}` : null,
    name: s < 2 ? `P${s + 1}` : null,
    seatGeneration: s < 2 ? 1 : 0,
    connected: s < 2,
    disconnectedAtMs: null,
    sfuOnlyPreferred: false,
    romReady: s === 0,
    sealedAtFrame: null,
  })),
  spectatorCount: 0,
  state: 'lobby',
});
const offer = (t: string, h: string, z: number, a = 1) => ({
  transferId: t,
  senderSlot: 0,
  size: z,
  sha256: h,
  attemptId: a,
});
type FakePeer = ReturnType<LocalFakeNetwork['createPeer']>;
type TransferEvtCb = NonNullable<ConstructorParameters<typeof ControlTransferManager>[0]['onEvent']>;
type MgrOpts = ConstructorParameters<typeof ControlTransferManager>[0];
const buf = (fn = () => 0) => ({ getControlBufferedAmount: fn, onControlBufferLow: () => () => {} });
const mkMgr = (transport: FakePeer, onEvent?: TransferEvtCb, extra?: Partial<MgrOpts>) =>
  new ControlTransferManager(Object.assign({ transport, buffer: buf() }, onEvent ? { onEvent } : undefined, extra));
const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const stepNet = async (net: LocalFakeNetwork, ms = 10) => {
  net.stepNetwork();
  await waitMs(ms);
};

describe('Stage 7 ROM transfer pure step & state machine', () => {
  it('enforces retry exhaustion -> stalled, <= 128 MiB guard, header mismatch restart, and sizeMismatch', () => {
    eq([afterChannelClosed(1), afterChannelClosed(3), afterChannelClosed(4)], ['retry', 'retry', 'stalled']);
    assert.deepEqual([afterResumeTimedOut(3), afterResumeTimedOut(4)], ['retry', 'stalled']);
    assert.equal(chunkVerdict(0, 1024, 2048, ROM_MAX_SIZE), 'accept');
    assert.equal(chunkVerdict(ROM_MAX_SIZE, 1, ROM_MAX_SIZE + 1, ROM_MAX_SIZE), 'tooLarge');
    assert.equal(chunkVerdict(100, 12, 100, ROM_MAX_SIZE), 'overHeader');
    assert.equal(headerVerdict(ROM_MAX_SIZE + 1, ROM_MAX_SIZE, false, false), 'tooLarge');
    assert.equal(headerVerdict(1024, ROM_MAX_SIZE, true, false), 'restart');
    assert.equal(headerVerdict(1024, ROM_MAX_SIZE, true, true), 'keep');
    let step = receiverStep(IDLE, { kind: 'accept' });
    assert.deepEqual([step.state.phase, step.next], ['resuming', 'ask']);
    step = receiverStep(step.state, { kind: 'channel' });
    step = receiverStep(step.state, { kind: 'header', size: 1000, hash: 'a'.repeat(64), name: 'smash.z64' });
    step = receiverStep(step.state, { kind: 'chunk', bytes: 400 });
    assert.equal(step.state.received, 400);
    for (let i = 1; i <= 3; i += 1) {
      step = receiverStep(step.state, { kind: 'closed' });
      assert.deepEqual([step.state.phase, step.next], ['paused', 'ask-after-pause']);
      step = receiverStep(step.state, { kind: 'backoff-elapsed' });
      step = receiverStep(step.state, { kind: 'channel' });
    }
    step = receiverStep(step.state, { kind: 'closed' });
    assert.deepEqual([step.state.phase, step.state.retries, step.next], ['paused', 4, 'stalled']);
    const bad = receiverStep(step.state, { kind: 'complete' });
    assert.deepEqual([bad.next, bad.next === 'abandoned' ? bad.reason : null], ['abandoned', 'sizeMismatch']);
    assert.equal(receiverStep(step.state, { kind: 'header', size: 2000, hash: 'b'.repeat(64) }).state.received, 0);
    const stopped = receiverStep(step.state, { kind: 'sharing-off' });
    assert.deepEqual([stopped.state.phase, stopped.next], ['paused', 'stop']);
    const resumed = receiverStep(stopped.state, { kind: 'sharing-on' });
    assert.deepEqual([resumed.state.phase, resumed.next], ['resuming', 'ask']);
    const rCtx = {
      isHost: false,
      sharingDecision: 'accepted' as const,
      hasRom: false,
      transferState: 'paused' as const,
      askingOverEngine: false,
    };
    assert.equal(shouldResumeRomTransfer(rCtx), true);
    assert.equal(romProgress(512 * 1024, 1024 * 1024).percent, 50);
    assert.match(pausedText({ phase: 'paused', retries: 2, received: 100, header: null }, true), /retrying \(2\/3\)/);
  });
});

describe('Stage 7 RomTransferCoordinator + ControlTransferManager integration', () => {
  it('enforces 128 MiB limit on host and guest, tracks incremental progress, and resumes from >0 partial offset', async () => {
    const net = new LocalFakeNetwork(7, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const hostPeer = net.createPeer(0);
    const guestPeer = net.createPeer(1);
    let hostBuffered = 0;
    const receivedRoms: Array<{ sha256: string; name: string; bytes: Uint8Array }> = [];
    const progressObserved: number[] = [];
    const hostTransport = Object.assign(Object.create(Object.getPrototypeOf(hostPeer)), hostPeer, {
      sendControl(msg: Parameters<typeof hostPeer.sendControl>[0], target?: number) {
        if (msg.type === 'transfer-chunk') hostBuffered += 16_384;
        hostPeer.sendControl(msg, target);
      },
    });
    const hostMgr = mkMgr(hostTransport, undefined, { buffer: buf(() => hostBuffered), highWaterBytes: 16_384 });
    const guestMgr = mkMgr(guestPeer, (ev) => guestCoord.handleTransferEvent(ev));
    const hostCoord = new RomTransferCoordinator({ transfers: hostMgr });
    const guestCoord = new RomTransferCoordinator({
      transfers: guestMgr,
      onReceiverStep: (s) => progressObserved.push(s.state.received),
      onRomReceived: (r) => receivedRoms.push(r),
    });
    const gs = () => guestCoord.getReceiverState();
    const tooBig = new Uint8Array(ROM_MAX_SIZE + 1);
    assert.throws(() => hostCoord.setHostRom({ sha256: 'c'.repeat(64), name: 'big.z64', bytes: tooBig }), RangeError);
    assert.equal(guestCoord.acceptOffer(offer('rom-oversize', 'c'.repeat(64), ROM_MAX_SIZE + 1)).next, 'abandoned');
    const payload = new Uint8Array(48 * 1024).map((_, i) => (i * 17) & 0xff);
    const sha = await computeSha256Hex(payload);
    hostCoord.setHostRom({ sha256: sha, name: 'ssb64.z64', bytes: payload });
    hostCoord.setSharingEnabled(true);
    hostCoord.syncRoomView(view(sha));
    guestCoord.syncRoomView(view(sha));
    guestCoord.acceptOffer(offer('rom-partial', sha, payload.byteLength));
    hostBuffered = 0;
    const slot1 = { transferId: 'rom-partial', recipientSlot: 1, attemptId: 1 };
    const p1 = await hostCoord.shareRomToSlot(slot1);
    eq([p1.pausedForBackpressure, p1.bytesSent], [true, 16_384]);
    await stepNet(net, 15);
    eq([gs().received, progressObserved.includes(16_384)], [16_384, true]);
    // Disabling sharing stops active sends while preserving guest partial bytes and acceptedOffer for resume.
    hostCoord.setSharingEnabled(false);
    guestCoord.setSharingEnabled(false);
    await stepNet(net);
    eq([hostMgr.getSenderProgress('rom-partial'), hostCoord.resumeHostSend('rom-partial', 0)], [null, null]);
    eq([gs().phase, gs().received, guestMgr.getNextExpectedOffset('rom-partial')], ['paused', 16_384, 16_384]);
    await assert.rejects(() => hostCoord.resumeOrShareRomToSlot({ ...slot1, offset: 0 }), /disabled/);
    hostCoord.setSharingEnabled(true);
    guestCoord.setSharingEnabled(true);
    eq([gs().phase, guestMgr.getNextExpectedOffset('rom-partial')], ['resuming', 16_384]);
    guestMgr.tick(Date.now() + 20_000);
    await stepNet(net);
    eq([gs().phase, gs().received], ['paused', 16_384]);
    const rec = guestCoord.handleReconnect(false, false);
    eq([rec.step?.next, rec.resumeOffset], ['ask', 16_384]);
    hostBuffered = 0;
    const p2 = await hostCoord.resumeOrShareRomToSlot({ ...slot1, offset: rec.resumeOffset });
    assert.equal(p2.bytesSent, 32_768);
    for (let i = 0; i < 4; i += 1) {
      hostBuffered = 0;
      net.stepNetwork();
      hostMgr.tick(Date.now() + 100);
    }
    await waitMs(20);
    eq([receivedRoms.length, receivedRoms[0]?.bytes, hostCoord.confirmHostDelivery('rom-partial')], [1, payload, true]);
    hostMgr.dispose();
    guestMgr.dispose();
  });

  it('cancels cleanly on rom-changed, attempt-closed, hash-mismatch, disabled sharing, user cancel, and paused invalidation', async () => {
    const net = new LocalFakeNetwork(8, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const hostPeer = net.createPeer(0);
    const guestPeer = net.createPeer(1);
    const events: string[] = [];
    const hostMgr = mkMgr(hostPeer);
    const guestMgr = mkMgr(guestPeer, (ev) => {
      events.push(ev.type);
      guestCoord.handleTransferEvent(ev);
    });
    const hostCoord = new RomTransferCoordinator({ transfers: hostMgr });
    const guestCoord = new RomTransferCoordinator({ transfers: guestMgr });
    const gs = () => guestCoord.getReceiverState();
    const payload = new Uint8Array(16_384).fill(0x3a);
    const sha = await computeSha256Hex(payload);
    const view1 = view(sha, 1);
    hostCoord.syncRoomView(view1);
    guestCoord.syncRoomView(view1);
    hostCoord.setHostRom({ sha256: sha, name: 'ssb64.z64', bytes: payload });
    hostCoord.setSharingEnabled(true);
    guestCoord.acceptOffer(offer('rom-chg', sha, payload.byteLength));
    guestCoord.syncRoomView(view('d'.repeat(64), 1));
    eq([gs().phase, guestCoord.getActiveTransferId()], ['idle', null]);
    guestCoord.acceptOffer(offer('rom-att', sha, payload.byteLength));
    guestCoord.syncRoomView(view(sha, 2));
    eq([gs().phase, guestCoord.getActiveTransferId()], ['idle', null]);
    guestCoord.syncRoomView(view1);
    guestCoord.acceptOffer(offer('rom-cancel', sha, payload.byteLength));
    await hostCoord.shareRomToSlot({ transferId: 'rom-cancel', recipientSlot: 1, attemptId: 1 });
    eq([guestCoord.cancel().state.phase, guestMgr.getNextExpectedOffset('rom-cancel')], ['idle', null]);
    net.stepNetwork();
    assert.equal(hostMgr.getSenderProgress('rom-cancel'), null);
    const badSha = 'e'.repeat(64);
    const v2 = view(badSha, 2);
    hostCoord.syncRoomView(v2);
    guestCoord.syncRoomView(v2);
    hostCoord.setHostRom({ sha256: badSha, name: 'corrupt.z64', bytes: payload });
    guestCoord.acceptOffer(offer('rom-bad', badSha, payload.byteLength, 2));
    await hostCoord.shareRomToSlot({ transferId: 'rom-bad', recipientSlot: 1, attemptId: 2 });
    await stepNet(net, 15);
    eq([events.includes('hash-mismatch'), gs().phase], [true, 'idle']);
    let t = 1_000;
    const dlGuest = mkMgr(guestPeer, (e) => dlCoord.handleTransferEvent(e), { nowMs: () => t, stallDeadlineMs: 500 });
    const dlCoord = new RomTransferCoordinator({ transfers: dlGuest });
    const ds = () => dlCoord.getReceiverState();
    dlCoord.syncRoomView(view(sha, 3));
    dlCoord.acceptOffer(offer('rom-dl', sha, 32_768, 3));
    const dB64 = Buffer.from(new Uint8Array(16_384).fill(0x5c)).toString('base64');
    const c = {
      type: 'transfer-chunk' as const,
      transferId: 'rom-dl',
      attemptId: 3,
      recipient: 1,
      sha256: sha,
      offset: 0,
      totalBytes: 32_768,
      dataB64: dB64,
    };
    hostPeer.sendControl(c, 1);
    await stepNet(net);
    assert.equal(dlGuest.getNextExpectedOffset('rom-dl'), 16_384);
    t = 2_000;
    hostPeer.sendControl({ ...c, offset: 16_384 }, 1);
    await stepNet(net, 15);
    eq([dlGuest.getNextExpectedOffset('rom-dl'), ds().phase], [16_384, 'paused']);
    dlGuest.tick(2_000);
    const stepB = dlCoord.applyReceiverEvent({ kind: 'backoff-elapsed' });
    eq([stepB.next, ds().phase, dlGuest.getNextExpectedOffset('rom-dl')], ['ask', 'resuming', 16_384]);
    t = 2_600;
    dlGuest.tick(t);
    eq([ds().phase, ds().retries], ['paused', 2]);
    dlCoord.syncRoomView(view(sha, 4));
    eq([ds().phase, dlGuest.getNextExpectedOffset('rom-dl')], ['idle', null]);
    guestCoord.acceptOffer(offer('rom-prev', sha, payload.byteLength));
    guestCoord.acceptOffer(offer('rom-next', sha, payload.byteLength));
    assert.equal(guestMgr.getNextExpectedOffset('rom-prev'), null);
    guestCoord.acceptOffer(offer('rom-huge', sha, ROM_MAX_SIZE + 1));
    assert.equal(guestMgr.getNextExpectedOffset('rom-next'), null);
    await assert.rejects(() =>
      hostCoord.shareRomToSlot({ transferId: 'bad', recipientSlot: 1, initialOffset: 999_999 }),
    );
    assert.equal(hostMgr.getSenderProgress('bad'), null);
    dlGuest.dispose();
    hostMgr.dispose();
    guestMgr.dispose();
  });
});
