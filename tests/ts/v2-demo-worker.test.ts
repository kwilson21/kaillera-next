import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAudioRingSab, SabAudioRing } from '../../web/audio/sab-audio-ring.ts';
import { computeAdaptiveRateRatio, SabAudioConsumer } from '../../web/audio/sab-audio-worklet.ts';
import { DemoLabApp } from '../../web/demo/index.ts';
import { MenuAutopilot, SMASH64_SCENES } from '../../web/demo/menu-autopilot.ts';
import { RollbackTimelineBuffer } from '../../web/demo/timeline.ts';
import { createInputSab, InputSabWriter } from '../../web/input/input-sab.ts';
import { LocalFakeNetwork } from '../../web/netcode/local-fake-transport.ts';
import type { ConfirmedHashes, CoreSnapshot, SimulationCore } from '../../web/netcode/rollback-session.ts';
import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import {
  CoreWorkerController,
  resolveVideoStreamStrategy,
  type CoreWorkerEvent,
} from '../../web/workers/core-worker.ts';
import { MonotonicFrameClock, TARGET_FRAME_MS } from '../../web/workers/frame-clock.ts';

class ToyCore implements SimulationCore {
  readonly coreBuildId = 'toy-worker-core';
  private frame = 0;
  private acc = 0x12345678;

  getFrame(): number {
    return this.frame;
  }

  stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, _headless: boolean): void {
    this.frame += 1;
    for (const [slot, inp] of inputsBySlot.entries()) {
      this.acc = (Math.imul(this.acc ^ (inp.buttons + slot * 17 + inp.lx), 0x01000193) + this.frame) >>> 0;
    }
  }

  saveSnapshot(): CoreSnapshot {
    const bytes = new Uint8Array(8);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(0, this.frame, true);
    dv.setUint32(4, this.acc, true);
    return { frame: this.frame, bytes, rdramHash: this.acc, cpuHash: this.acc ^ this.frame };
  }

  loadSnapshot(bytes: Uint8Array, frame: number): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.frame = frame;
    this.acc = dv.getUint32(4, true);
  }

  getConfirmedHashes(): ConfirmedHashes {
    return { rdramHash: this.acc, cpuHash: this.acc ^ this.frame };
  }
}

describe('MonotonicFrameClock (D12 refresh-rate invariance)', () => {
  it('emits identical 60 Hz tick count over 1000 ms across 60/120/144/240 Hz wakes', () => {
    for (const hz of [60, 120, 144, 240]) {
      const clock = new MonotonicFrameClock();
      clock.reset(0);
      const stepMs = 1000 / hz;
      let ticks = 0;
      for (let t = stepMs; t <= 1000.01; t += stepMs) {
        ticks += clock.advance(t);
      }
      assert.ok(ticks >= 59 && ticks <= 60, `Expected ~60 ticks at ${hz} Hz, got ${ticks}`);
    }
  });

  it('drains short hiccups without dropping frames and flags freezes >= 1000 ms for recovery', () => {
    const clock = new MonotonicFrameClock();
    clock.reset(0);

    // 200 ms hiccup (~12 frames): stays below FREEZE_RECOVERY_MS, drains across multiple wakes
    assert.equal(clock.advance(200), 4);
    assert.equal(clock.getSnapshot().needsFreezeRecovery, false);
    assert.equal(clock.advance(200 + TARGET_FRAME_MS), 4);
    assert.equal(clock.advance(200 + 2 * TARGET_FRAME_MS), 4);
    assert.equal(clock.getSnapshot().needsFreezeRecovery, false);

    // 2-second freeze: bounds burst to 4 steps and triggers freeze recovery flag
    clock.reset(0);
    const burst = clock.advance(2000);
    assert.equal(burst, 4);
    assert.equal(clock.getSnapshot().needsFreezeRecovery, true);
    assert.equal(clock.consumeFreezeRecovery(), true);
    assert.equal(clock.getSnapshot().needsFreezeRecovery, false);
    assert.equal(clock.advance(2000 + TARGET_FRAME_MS), 1);
  });
});

describe('SabAudioConsumer (G8 worklet consumer + adaptive rate)', () => {
  it('renders audio quanta and silences cleanly on flush epoch bump', () => {
    const sab = createAudioRingSab(1024);
    const producer = new SabAudioRing(sab);
    const consumer = new SabAudioConsumer(sab, { targetFillFrames: 256, adaptiveEnabled: true });

    const stereo = new Float32Array(256 * 2);
    for (let i = 0; i < 256; i += 1) {
      stereo[i * 2] = 0.25;
      stereo[i * 2 + 1] = -0.25;
    }
    producer.writeInterleaved(stereo, false);

    const left = new Float32Array(128);
    const right = new Float32Array(128);
    const state = consumer.renderQuantum(left, right);
    assert.equal(left[0], 0.25);
    assert.equal(right[0], -0.25);
    assert.ok(state.rateRatio >= 0.995 && state.rateRatio <= 1.005);

    producer.flush();
    const afterFlush = consumer.renderQuantum(left, right);
    assert.equal(left[0], 0);
    assert.equal(right[0], 0);
    assert.equal(afterFlush.rateRatio, 1.0);
  });

  it('clamps adaptive rate ratio strictly within +/-0.5%', () => {
    assert.equal(computeAdaptiveRateRatio(0, 1000), 0.995);
    assert.equal(computeAdaptiveRateRatio(5000, 1000), 1.005);
    assert.equal(computeAdaptiveRateRatio(1000, 1000), 1.0);
  });

  it('tracks producer/consumer clock skew via real fractional resampling with 0 underruns and 0 overruns', () => {
    const sab = createAudioRingSab(8192);
    const producer = new SabAudioRing(sab);
    const consumer = new SabAudioConsumer(sab, { targetFillFrames: 3072, adaptiveEnabled: true });

    const pre = new Float32Array(3072 * 2);
    pre.fill(0.2);
    producer.writeInterleaved(pre, false);

    // Producer runs 0.25% faster than nominal (802 stereo frames/frame vs 800 nominal).
    const fastChunk = new Float32Array(802 * 2);
    for (let i = 0; i < 802; i += 1) {
      fastChunk[i * 2] = 0.25;
      fastChunk[i * 2 + 1] = -0.25;
    }
    const left = new Float32Array(128);
    const right = new Float32Array(128);
    let pending = 0;
    for (let f = 0; f < 3600; f += 1) {
      producer.writeInterleaved(fastChunk, false);
      pending += 800;
      while (pending >= 128) {
        consumer.renderQuantum(left, right);
        pending -= 128;
      }
    }
    const stats = producer.getStats();
    assert.equal(stats.underruns, 0);
    assert.equal(stats.overruns, 0);
    assert.ok(
      stats.bufferedFrames > 2000 && stats.bufferedFrames < 6500,
      `Expected bounded fill, got ${stats.bufferedFrames}`,
    );
  });
});

describe('MenuAutopilot & RollbackTimelineBuffer', () => {
  it('navigates Title -> Mode -> CSS -> Stage -> InMatch deterministically', () => {
    const pilot = new MenuAutopilot({ deadlineFrames: 300, pulseIntervalFrames: 4 });
    pilot.start(10);

    const s1 = pilot.step(10, SMASH64_SCENES.title);
    assert.equal(s1.phase, 'title');
    assert.notEqual(s1.input.buttons, 0);

    const s2 = pilot.step(20, SMASH64_SCENES.modeSelect);
    assert.equal(s2.phase, 'mode_select');

    const s3 = pilot.step(30, SMASH64_SCENES.css);
    assert.equal(s3.phase, 'css');

    const s4 = pilot.step(40, SMASH64_SCENES.stageSelect);
    assert.equal(s4.phase, 'stage_select');

    const s5 = pilot.step(50, SMASH64_SCENES.vsMatch);
    assert.equal(s5.phase, 'in_match');
    assert.equal(s5.input.buttons, 0);
  });

  it('fails closed to timed_out when scene never advances past frame or wall-clock deadline', () => {
    const pilot = new MenuAutopilot({ deadlineFrames: 60 });
    pilot.start(0, 1000);
    const out = pilot.step(60, SMASH64_SCENES.title, 2000);
    assert.equal(out.phase, 'timed_out');
    assert.equal(out.input.buttons, 0);

    // Wall-clock deadline still times out when frame counter is completely stalled
    const stalledPilot = new MenuAutopilot({ deadlineFrames: 600, deadlineWallMs: 5000 });
    stalledPilot.start(0, 1000);
    const wallOut = stalledPilot.step(0, SMASH64_SCENES.title, 6000);
    assert.equal(wallOut.phase, 'timed_out');
    assert.equal(wallOut.input.buttons, 0);
  });

  it('caps timeline points to configured capacity', () => {
    const buf = new RollbackTimelineBuffer(16);
    for (let i = 0; i < 40; i += 1) {
      buf.push({ frame: i, action: 'stepped', rollbackDepth: 0 });
    }
    assert.equal(buf.getPoints().length, 16);
    assert.equal(buf.getPoints()[0]?.frame, 24);
  });
});

describe('CoreWorkerController & DemoLabApp', () => {
  it('drives 60 Hz ticks, SAB input/audio, ring inspection, and seek-to-frame', () => {
    const net = new LocalFakeNetwork(1, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const inputSab = createInputSab();
    const audioSab = createAudioRingSab(1024);
    const writer = new InputSabWriter(inputSab);
    const events: CoreWorkerEvent[] = [];

    const controller = new CoreWorkerController({
      core: new ToyCore(),
      transport: net.createPeer(0),
      sessionConfig: { attemptId: 1, localSlot: 0, activeSlots: [0], delay: 0 },
      inputSab,
      audioSab,
      audioSource: {
        drainInterleavedPcm: () => new Float32Array(64 * 2).fill(0.1),
      },
      emit: (e) => events.push(e),
    });

    controller.handleMessage({ kind: 'start', nowMs: 0 });
    writer.publish({ buttons: 0x8000, lx: 50, ly: -10, cx: 0, cy: 0 });

    for (let step = 1; step <= 10; step += 1) {
      controller.handleMessage({ kind: 'wake', nowMs: step * TARGET_FRAME_MS + 0.1 });
    }

    assert.equal(controller.getMetrics().frame, 10);
    assert.ok(controller.getMetrics().audioBufferedFrames > 0);

    controller.handleMessage({ kind: 'inspect-ring' });
    const ringEv = events.find((e) => e.kind === 'ring-entries');
    assert.ok(ringEv && ringEv.kind === 'ring-entries');
    assert.ok(ringEv.entries.length >= 5);

    const targetEntry = ringEv.entries[2];
    assert.ok(targetEntry);
    const targetFrame = targetEntry.frame;
    controller.handleMessage({ kind: 'seek-ring', frame: targetFrame });
    const seekEv = events.find((e) => e.kind === 'seek-result');
    assert.ok(seekEv && seekEv.kind === 'seek-result' && seekEv.ok);
    assert.equal(controller.getMetrics().frame, targetFrame);
    assert.equal(controller.getMetrics().audioBufferedFrames, 0);

    // seek-ring is terminal for the live attempt; resuming without re-admission fails closed
    controller.handleMessage({ kind: 'start', nowMs: 1000 });
    const errEv = events.find((e) => e.kind === 'error');
    assert.ok(errEv && errEv.kind === 'error');

    controller.dispose();
  });

  it('retains latched button taps across stalled-edge ticks until simulation advances', () => {
    const net = new LocalFakeNetwork(1, { baseLatencyFrames: 0, jitterFrames: 0, lossRate: 0 });
    const peer0 = net.createPeer(0);
    const peer1 = net.createPeer(1);
    const inputSab = createInputSab();
    const audioSab = createAudioRingSab(1024);
    const writer = new InputSabWriter(inputSab);
    const recordedButtons: number[] = [];

    class RecordingCore extends ToyCore {
      override stepFrame(inputsBySlot: ReadonlyMap<number, N64Input>, headless: boolean): void {
        recordedButtons.push(inputsBySlot.get(0)?.buttons ?? 0);
        super.stepFrame(inputsBySlot, headless);
      }
    }

    const controller = new CoreWorkerController({
      core: new RecordingCore(),
      transport: peer0,
      sessionConfig: { attemptId: 1, localSlot: 0, activeSlots: [0, 1], delay: 1 },
      inputSab,
      audioSab,
      emit: () => {},
    });

    controller.handleMessage({ kind: 'start', nowMs: 0 });
    // Advance until rollback window fills and stalls on missing peer 1 inputs
    for (let step = 1; step <= 25; step += 1) {
      controller.handleMessage({ kind: 'wake', nowMs: step * TARGET_FRAME_MS + 0.1 });
    }
    const frameWhileStalled = controller.getMetrics().frame;

    // Publish a 1-frame button tap while stalled, then release before next unblocked tick
    writer.publish({ buttons: 0x8000, lx: 0, ly: 0, cx: 0, cy: 0 });
    writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    controller.handleMessage({ kind: 'wake', nowMs: 26 * TARGET_FRAME_MS + 0.1 });
    assert.equal(controller.getMetrics().frame, frameWhileStalled);

    // Feed peer 1 inputs via a real peer session so peer 0 advances and consumes the retained tap
    const peer1Controller = new CoreWorkerController({
      core: new ToyCore(),
      transport: peer1,
      sessionConfig: { attemptId: 1, localSlot: 1, activeSlots: [0, 1], delay: 1 },
      inputSab: createInputSab(),
      audioSab: createAudioRingSab(1024),
      emit: () => {},
    });
    peer1Controller.handleMessage({ kind: 'start', nowMs: 0 });
    for (let step = 1; step <= 18; step += 1) {
      peer1Controller.handleMessage({ kind: 'wake', nowMs: step * TARGET_FRAME_MS + 0.1 });
      net.stepNetwork();
    }
    // Step ticks so the stalled frame clears, the retained tap is authored, and delay=1 executes it
    controller.handleMessage({ kind: 'wake', nowMs: 27 * TARGET_FRAME_MS + 0.1 });
    controller.handleMessage({ kind: 'wake', nowMs: 28 * TARGET_FRAME_MS + 0.1 });
    controller.handleMessage({ kind: 'wake', nowMs: 29 * TARGET_FRAME_MS + 0.1 });
    assert.ok(controller.getMetrics().frame > frameWhileStalled);
    assert.ok(recordedButtons.includes(0x8000), 'Expected latched button tap to be retained across stall');

    peer1Controller.dispose();
    controller.dispose();
  });

  it('resolves G11 video stream strategy cleanly', () => {
    assert.equal(
      resolveVideoStreamStrategy({
        hasOffscreenCanvas: true,
        supportsTransferControlToOffscreen: true,
        supportsCanvasCaptureStream: true,
        offscreenCaptureProducesVideoFrames: true,
      }),
      'offscreen-direct',
    );
    assert.equal(
      resolveVideoStreamStrategy({
        hasOffscreenCanvas: true,
        supportsTransferControlToOffscreen: true,
        supportsCanvasCaptureStream: true,
        offscreenCaptureProducesVideoFrames: false,
      }),
      'fallback-main-blit',
    );
  });

  it('runs DemoLabApp 2-player local rollback & seek without desyncs', () => {
    const app = new DemoLabApp({ delay: 2, baseLatencyFrames: 2, jitterFrames: 1, lossRate: 0.02, seed: 7 });
    let snap = app.getSnapshot();
    for (let i = 0; i < 60; i += 1) {
      snap = app.step(
        { buttons: i % 5 === 0 ? 0x8000 : 0, lx: (i % 80) - 40, ly: 0, cx: 0, cy: 0 },
        { buttons: i % 7 === 0 ? 0x4000 : 0, lx: -((i % 80) - 40), ly: 0, cx: 0, cy: 0 },
      );
    }
    assert.equal(snap.desyncNotices, 0);
    assert.ok(snap.ringEntries.length > 0);
    assert.ok(snap.ramPreviewHex.length > 0);
    const firstEntry = snap.ringEntries[0];
    assert.ok(firstEntry);
    assert.equal(app.seekP0(firstEntry.frame), true);
    app.dispose();
  });
});
