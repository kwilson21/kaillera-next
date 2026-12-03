import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ControlMessage } from '../../shared/protocol/control-schemas.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { createAudioRingSab, SabAudioRing } from '../../web/audio/sab-audio-ring.ts';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import type { ConfirmedHashes, CoreSnapshot, SimulationCore } from '../../web/netcode/rollback-types.ts';
import { decodeKrec, KrecRecorder, verifyKrecReplay } from '../../web/play/krec-v2.ts';
import { PlaySessionController } from '../../web/play/session-controller.ts';
import { RoomWsClient, type MinimalWebSocket } from '../../web/transport/room-ws-client.ts';

const SHA_CORE = 'a'.repeat(64);
const SHA_ROM = 'b'.repeat(64);

class DeterministicSim implements SimulationCore {
  readonly coreBuildId = SHA_CORE;
  private frame = 0;
  private state = 0x55aa1234;

  getFrame(): number {
    return this.frame;
  }

  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, _headless: boolean): void {
    this.frame += 1;
    for (const [slot, inp] of inputsBySlot.entries()) {
      const packed = ((inp.buttons & 0xffff) << 16) | (((inp.lx + 128) & 0xff) << 8) | ((inp.ly + 128) & 0xff);
      this.state = (Math.imul(this.state ^ (packed + slot * 97), 0x01000193) + this.frame) >>> 0;
    }
  }

  saveSnapshot(): CoreSnapshot {
    return { frame: this.frame, bytes: new Uint8Array(4), rdramHash: this.state, cpuHash: this.state ^ this.frame };
  }

  loadSnapshot(_bytes: Uint8Array, frame: number): void {
    this.frame = frame;
  }

  getConfirmedHashes(): ConfirmedHashes {
    return { rdramHash: this.state, cpuHash: (this.state ^ this.frame) >>> 0 };
  }
}

function makeView(attemptId: number, state: RoomView['state']): RoomView {
  return {
    roomId: 'PLAY01',
    roomVersion: attemptId + 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p1',
    matchHostSlot: 0,
    attemptId,
    delay: 2,
    gameId: 'ssb64',
    romSha256: SHA_ROM,
    sessionSaveHash: null,
    seats: Array.from({ length: 4 }, (_, slot) => ({
      slot,
      pid: slot === 0 ? 'p1' : null,
      name: slot === 0 ? 'Alice' : null,
      seatGeneration: slot === 0 ? 1 : 0,
      connected: slot === 0,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot === 0,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state,
  };
}

describe('.krec v2 container & deterministic replay verification (D15)', () => {
  it('round-trips inputs & checkpoints and verifies deterministic replay', () => {
    const coreA = new DeterministicSim();
    const rec = new KrecRecorder({
      schemaVersion: 2,
      lifecycle: 'shared',
      matchId: 'match-99',
      attemptId: 1,
      coreBuildId: SHA_CORE,
      romSha256: SHA_ROM,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-02T20:00:00Z',
    });

    for (let f = 0; f < 30; f += 1) {
      const i0: N64Input = { buttons: f % 3 === 0 ? 0x8000 : 0, lx: f - 15, ly: 0, cx: 0, cy: 0 };
      const i1: N64Input = { buttons: f % 5 === 0 ? 0x4000 : 0, lx: 15 - f, ly: 0, cx: 0, cy: 0 };
      rec.recordInput(f, 0, i0);
      rec.recordInput(f, 1, i1);
      coreA.stepFrame(
        new Map([
          [0, i0],
          [1, i1],
        ]),
        true,
      );
      if (coreA.getFrame() % 10 === 0) {
        const h = coreA.getConfirmedHashes();
        rec.recordCheckpoint(coreA.getFrame(), h.rdramHash, h.cpuHash);
      }
    }

    const encoded = rec.encode();
    const decoded = decodeKrec(encoded);
    assert.equal(decoded.records.length, 60);
    assert.equal(decoded.checkpoints.length, 3);

    const coreB = new DeterministicSim();
    const report = verifyKrecReplay(decoded, coreB);
    assert.equal(report.ok, true);
    assert.equal(report.framesReplayed, 30);
    assert.equal(report.checkpointsChecked, 3);
    assert.equal(report.firstMismatchFrame, null);

    // Corrupted checkpoint beyond maxRecordFrame must still be checked and fail verification
    const corrupted = {
      ...decoded,
      checkpoints: [...decoded.checkpoints, { frame: 35, rdramHash: 0xdeadbeef, cpuHash: 0xbadc0ffe }],
    };
    const badReport = verifyKrecReplay(corrupted, new DeterministicSim());
    assert.equal(badReport.ok, false);
    assert.equal(badReport.firstMismatchFrame, 35);
    assert.equal(badReport.checkpointsChecked, 4);
  });

  it('requires and round-trips arrival samples for training lifecycle .krec files (D15)', () => {
    const trainingRec = new KrecRecorder({
      schemaVersion: 2,
      lifecycle: 'training',
      matchId: 'match-train-1',
      attemptId: 1,
      coreBuildId: SHA_CORE,
      romSha256: SHA_ROM,
      sessionSaveHash: null,
      delay: 2,
      playerCount: 2,
      coldBoot: true,
      allPlayersConsented: true,
      createdAtIso: '2026-12-02T20:00:00Z',
    });
    assert.throws(() => trainingRec.encode(), /arrival samples/);

    trainingRec.recordArrivalSample({
      slot: 1,
      frame: 12,
      input: [0x8000, 10, -5, 0, 0],
      receivedAtMs: 123456,
      emulatedFrameAtArrival: 11,
    });
    const decoded = decodeKrec(trainingRec.encode());
    assert.equal(decoded.arrivalSamples.length, 1);
    assert.equal(decoded.arrivalSamples[0]?.receivedAtMs, 123456);
    assert.equal(decoded.arrivalSamples[0]?.emulatedFrameAtArrival, 11);
  });

  it('K4 consent & cold-boot guard rejects unconsented training or warm-boot shared recordings', () => {
    assert.throws(
      () =>
        new KrecRecorder({
          schemaVersion: 2,
          lifecycle: 'training',
          matchId: 'm1',
          attemptId: 1,
          coreBuildId: SHA_CORE,
          romSha256: SHA_ROM,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 2,
          coldBoot: true,
          allPlayersConsented: false,
          createdAtIso: '2026-12-02T20:00:00Z',
        }),
      /allPlayersConsented/,
    );

    assert.throws(
      () =>
        new KrecRecorder({
          schemaVersion: 2,
          lifecycle: 'shared',
          matchId: 'm2',
          attemptId: 1,
          coreBuildId: SHA_CORE,
          romSha256: SHA_ROM,
          sessionSaveHash: null,
          delay: 2,
          playerCount: 2,
          coldBoot: false,
          allPlayersConsented: true,
          createdAtIso: '2026-12-02T20:00:00Z',
        }),
      /coldBoot/,
    );
  });
});

describe('PlaySessionController (D5, D12, D14)', () => {
  it('flushes audio & clears input latches on attempt change, and never auto-resyncs on desync', () => {
    const net = new LocalFakeNetwork(1, { baseLatencyFrames: 1, jitterFrames: 0, lossRate: 0 });
    const peer0 = net.createPeer(0);
    const peer1 = net.createPeer(1);
    const receivedControls: ControlMessage[] = [];
    peer1.onControl((_slot, msg) => receivedControls.push(msg));

    const inputSab = createInputSab();
    const audioSab = createAudioRingSab(1024);
    const writer = new InputSabWriter(inputSab);
    const reader = new InputSabReader(inputSab);
    const audioRing = new SabAudioRing(audioSab);

    const sentWs: string[] = [];
    const wsClient = new RoomWsClient({
      url: 'wss://example.test/room/PLAY01',
      pid: 'p1',
      name: 'Alice',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: (): MinimalWebSocket => ({
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (d) => sentWs.push(d),
        close: () => {},
      }),
      scheduleReconnect: () => {},
      onRoomView: () => {},
    });
    wsClient.connect();

    let bannerCount = 0;
    const ctrl = new PlaySessionController({
      localPid: 'p1',
      wsClient,
      transport: peer0,
      inputSab,
      audioSab,
      callbacks: {
        onDesyncBanner: () => {
          bannerCount += 1;
        },
      },
    });

    // Seed dirty input latch and buffered audio before attempt 1 starts
    writer.publish({ buttons: 0x8000, lx: 50, ly: 0, cx: 0, cy: 0 });
    audioRing.writeInterleaved(new Float32Array(256).fill(0.5), false);

    ctrl.handleRoomView(makeView(1, 'playing'));
    assert.equal(ctrl.getPhase(), 'playing');
    assert.equal(ctrl.getLocalSlot(), 0);
    assert.equal(reader.consumeForward().buttons, 0);
    assert.equal(audioRing.getStats().bufferedFrames, 0);

    // Stale desync notice from an inactive attempt MUST be ignored
    ctrl.handleDesyncNotice({
      attemptId: 99,
      frame: 120,
      localRdramHash: 0x1111,
      remoteRdramHash: 0x2222,
      remoteSlot: 1,
    });
    assert.equal(bannerCount, 0);

    // Non-blocking desync notice MUST NOT send any resync message automatically
    ctrl.handleDesyncNotice({
      attemptId: 1,
      frame: 120,
      localRdramHash: 0x1111,
      remoteRdramHash: 0x2222,
      remoteSlot: 1,
    });
    net.stepNetwork();
    assert.equal(bannerCount, 1);
    assert.equal(ctrl.getManualResyncRequestsSent(), 0);
    assert.equal(receivedControls.length, 0);

    // Explicit user opt-in manual resync sends manual-resync-request
    assert.equal(ctrl.requestManualResync(), true);
    net.stepNetwork();
    assert.equal(ctrl.getManualResyncRequestsSent(), 1);
    assert.equal(receivedControls[0]?.type, 'manual-resync-request');

    // Seal report forwards to RoomDO WS
    assert.equal(ctrl.reportDepartedSlotSeal(1, 2, 180), true);
    assert.ok(sentWs.some((s) => s.includes('"seal-report"')));

    ctrl.close();
  });
});
