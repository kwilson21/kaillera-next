import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import {
  IDLE,
  pausedText,
  ROM_MAX_SIZE,
  romProgress,
  RomTransferCoordinator,
  receiverStep,
  shouldResumeRomTransfer,
} from '../../web/play/rom-transfer.ts';
import {
  afterChannelClosed,
  afterResumeTimedOut,
  chunkVerdict,
  headerVerdict,
} from '../../web/play/rom-transfer-step.ts';
import { ControlTransferManager } from '../../web/transport/control-transfer-manager.ts';
import { computeSha256Hex } from '../../web/transport/resumable-transfer.ts';

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'RM07',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 1,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: slot < 2 ? `P${slot + 1}` : null,
      seatGeneration: slot < 2 ? 1 : 0,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot === 0,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'lobby',
    ...overrides,
  };
}

describe('Stage 7 ROM transfer pure step & state machine', () => {
  it('enforces retry exhaustion -> stalled, <= 128 MiB guard, header mismatch restart, and sizeMismatch', () => {
    assert.equal(afterChannelClosed(1), 'retry');
    assert.equal(afterChannelClosed(3), 'retry');
    assert.equal(afterChannelClosed(4), 'stalled');
    assert.equal(afterResumeTimedOut(3), 'retry');
    assert.equal(afterResumeTimedOut(4), 'stalled');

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

    // Exhaust MAX_RETRIES -> stalled
    for (let i = 1; i <= 3; i += 1) {
      step = receiverStep(step.state, { kind: 'closed' });
      assert.deepEqual([step.state.phase, step.next], ['paused', 'ask-after-pause']);
      step = receiverStep(step.state, { kind: 'backoff-elapsed' });
      step = receiverStep(step.state, { kind: 'channel' });
    }
    step = receiverStep(step.state, { kind: 'closed' });
    assert.deepEqual([step.state.phase, step.state.retries, step.next], ['paused', 4, 'stalled']);

    const bad = receiverStep(step.state, { kind: 'complete' });
    assert.equal(bad.next, 'abandoned');
    if (bad.next === 'abandoned') assert.equal(bad.reason, 'sizeMismatch');

    const diff = receiverStep(step.state, { kind: 'header', size: 2000, hash: 'b'.repeat(64) });
    assert.equal(diff.state.received, 0);

    const stopped = receiverStep(step.state, { kind: 'sharing-off' });
    assert.deepEqual([stopped.state.phase, stopped.next], ['paused', 'stop']);
    const resumed = receiverStep(stopped.state, { kind: 'sharing-on' });
    assert.deepEqual([resumed.state.phase, resumed.next], ['resuming', 'ask']);

    assert.equal(
      shouldResumeRomTransfer({
        isHost: false,
        sharingDecision: 'accepted',
        hasRom: false,
        transferState: 'paused',
        askingOverEngine: false,
      }),
      true,
    );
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
    const hostLow = new Set<() => void>();
    const guestLow = new Set<() => void>();
    const receivedRoms: Array<{ sha256: string; name: string; bytes: Uint8Array }> = [];
    const progressObserved: number[] = [];

    const hostTransport = {
      localSlot: hostPeer.localSlot,
      onInputs: hostPeer.onInputs.bind(hostPeer),
      onControl: hostPeer.onControl.bind(hostPeer),
      sendInputs: hostPeer.sendInputs.bind(hostPeer),
      getActivePath: hostPeer.getActivePath.bind(hostPeer),
      getRttMs: hostPeer.getRttMs.bind(hostPeer),
      switchPath: hostPeer.switchPath.bind(hostPeer),
      close: hostPeer.close.bind(hostPeer),
      sendControl(msg: Parameters<typeof hostPeer.sendControl>[0], target?: number) {
        if (msg.type === 'transfer-chunk') hostBuffered += 16_384;
        hostPeer.sendControl(msg, target);
      },
    };

    const hostMgr = new ControlTransferManager({
      transport: hostTransport,
      buffer: {
        getControlBufferedAmount: () => hostBuffered,
        onControlBufferLow: (h) => (hostLow.add(h), () => hostLow.delete(h)),
      },
      highWaterBytes: 16_384,
    });
    const guestMgr = new ControlTransferManager({
      transport: guestPeer,
      buffer: {
        getControlBufferedAmount: () => 0,
        onControlBufferLow: (h) => (guestLow.add(h), () => guestLow.delete(h)),
      },
      onEvent: (ev) => guestCoord.handleTransferEvent(ev),
    });

    const hostCoord = new RomTransferCoordinator({ transfers: hostMgr });
    const guestCoord = new RomTransferCoordinator({
      transfers: guestMgr,
      onReceiverStep: (step) => progressObserved.push(step.state.received),
      onRomReceived: (rom) => receivedRoms.push(rom),
    });

    // > 128 MiB rejected on both host and guest
    assert.throws(
      () => hostCoord.setHostRom({ sha256: 'c'.repeat(64), name: 'big.z64', bytes: new Uint8Array(ROM_MAX_SIZE + 1) }),
      RangeError,
    );
    const oversizeStep = guestCoord.acceptOffer({
      transferId: 'rom-oversize',
      senderSlot: 0,
      size: ROM_MAX_SIZE + 1,
      sha256: 'c'.repeat(64),
    });
    assert.equal(oversizeStep.next, 'abandoned');
    if (oversizeStep.next === 'abandoned') assert.equal(oversizeStep.reason, 'tooLarge');

    const payload = new Uint8Array(48 * 1024);
    for (let i = 0; i < payload.byteLength; i += 1) payload[i] = (i * 17) & 0xff;
    const sha = await computeSha256Hex(payload);

    hostCoord.setHostRom({ sha256: sha, name: 'ssb64.z64', bytes: payload });
    hostCoord.setSharingEnabled(true);
    const view1 = makeRoomView({ romSha256: sha });
    hostCoord.syncRoomView(view1);
    guestCoord.syncRoomView(view1);

    // Partial > 0 byte transfer + disconnect + resume from exact offset (16_384)
    guestCoord.acceptOffer({
      transferId: 'rom-partial',
      senderSlot: 0,
      size: payload.byteLength,
      sha256: sha,
      attemptId: 1,
    });
    hostBuffered = 0;
    const p1 = await hostCoord.shareRomToSlot({ transferId: 'rom-partial', recipientSlot: 1, attemptId: 1 });
    assert.deepEqual([p1.pausedForBackpressure, p1.bytesSent], [true, 16_384]);
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(guestCoord.getReceiverState().received, 16_384);
    assert.equal(progressObserved.includes(16_384), true);

    // Simulate transient error cancel -> partial 16_384 bytes preserved across disconnect
    guestMgr.tick(Date.now() + 20_000);
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(guestCoord.getReceiverState().phase, 'paused');
    assert.equal(guestCoord.getReceiverState().received, 16_384);

    const rec = guestCoord.handleReconnect(false, false);
    assert.equal(rec.step?.next, 'ask');
    assert.equal(rec.resumeOffset, 16_384);

    hostBuffered = 0;
    const resumedProgress = await hostCoord.resumeOrShareRomToSlot({
      transferId: 'rom-partial',
      recipientSlot: 1,
      offset: rec.resumeOffset,
      attemptId: 1,
    });
    assert.equal(resumedProgress.bytesSent, 32_768);
    for (let i = 0; i < 4; i += 1) {
      hostBuffered = 0;
      net.stepNetwork();
      hostMgr.tick(Date.now() + 100);
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(receivedRoms.length, 1);
    assert.deepEqual(receivedRoms[0]?.bytes, payload);
    assert.equal(hostCoord.confirmHostDelivery('rom-partial'), true);

    hostMgr.dispose();
    guestMgr.dispose();
  });

  it('cancels cleanly on rom-changed, attempt-closed, and hash-mismatch', async () => {
    const net = new LocalFakeNetwork(8, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const hostPeer = net.createPeer(0);
    const guestPeer = net.createPeer(1);
    const events: string[] = [];

    const hostMgr = new ControlTransferManager({
      transport: hostPeer,
      buffer: { getControlBufferedAmount: () => 0, onControlBufferLow: () => () => {} },
    });
    const guestMgr = new ControlTransferManager({
      transport: guestPeer,
      buffer: { getControlBufferedAmount: () => 0, onControlBufferLow: () => () => {} },
      onEvent: (ev) => {
        events.push(ev.type);
        guestCoord.handleTransferEvent(ev);
      },
    });
    const hostCoord = new RomTransferCoordinator({ transfers: hostMgr });
    const guestCoord = new RomTransferCoordinator({ transfers: guestMgr });

    const payload = new Uint8Array(16_384).fill(0x3a);
    const sha = await computeSha256Hex(payload);
    const view1 = makeRoomView({ romSha256: sha, attemptId: 1 });
    hostCoord.syncRoomView(view1);
    guestCoord.syncRoomView(view1);
    hostCoord.setHostRom({ sha256: sha, name: 'ssb64.z64', bytes: payload });
    hostCoord.setSharingEnabled(true);

    // 1. rom-changed cancels active transfer
    guestCoord.acceptOffer({
      transferId: 'rom-chg',
      senderSlot: 0,
      size: payload.byteLength,
      sha256: sha,
      attemptId: 1,
    });
    guestCoord.syncRoomView(makeRoomView({ romSha256: 'd'.repeat(64), attemptId: 1 }));
    assert.equal(guestCoord.getReceiverState().phase, 'idle');
    assert.equal(guestCoord.getActiveTransferId(), null);

    // 2. attempt-closed cancels active transfer
    guestCoord.acceptOffer({
      transferId: 'rom-att',
      senderSlot: 0,
      size: payload.byteLength,
      sha256: sha,
      attemptId: 1,
    });
    guestCoord.syncRoomView(makeRoomView({ romSha256: sha, attemptId: 2 }));
    assert.equal(guestCoord.getReceiverState().phase, 'idle');
    assert.equal(guestCoord.getActiveTransferId(), null);

    // 3. hash-mismatch resets receiver cleanly
    const badSha = 'e'.repeat(64);
    const v2 = makeRoomView({ romSha256: badSha, attemptId: 2 });
    hostCoord.syncRoomView(v2);
    guestCoord.syncRoomView(v2);
    hostCoord.setHostRom({ sha256: badSha, name: 'corrupt.z64', bytes: payload });
    guestCoord.acceptOffer({
      transferId: 'rom-bad',
      senderSlot: 0,
      size: payload.byteLength,
      sha256: badSha,
      attemptId: 2,
    });
    await hostCoord.shareRomToSlot({ transferId: 'rom-bad', recipientSlot: 1, attemptId: 2 });
    net.stepNetwork();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes('hash-mismatch'), true);
    assert.equal(guestCoord.getReceiverState().phase, 'idle');

    hostMgr.dispose();
    guestMgr.dispose();
  });
});
