import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SabAudioRing, createAudioRingSab } from '../../web/audio/sab-audio-ring.ts';
import { SabAudioConsumer } from '../../web/audio/sab-audio-worklet.ts';

/**
 * G8 / C-AUDIO-SPSC-SAB Harness:
 * Simulates a 10-minute 60 Hz match (36,000 frames) at 48 kHz stereo (800 stereo frames/video frame),
 * drained in 128-frame AudioWorklet quanta with periodic rollback bursts (1..7 headless replay frames)
 * suppressing SAB audio writes, verifying 0 underruns and 0 overruns.
 */
const MATCH_MINUTES = 10;
const VIDEO_HZ = 60;
const TOTAL_MATCH_FRAMES = MATCH_MINUTES * 60 * VIDEO_HZ; // 36,000 frames
const STEREO_FRAMES_PER_VIDEO_FRAME = 800; // 48,000 Hz / 60 Hz
const WORKLET_QUANTUM_FRAMES = 128;
const RING_CAPACITY_FRAMES = 8192;
const TARGET_PREBUFFER_FRAMES = 1536;

export function runG8AudioRingSimulation(opts = {}) {
  const {
    totalFrames = TOTAL_MATCH_FRAMES,
    injectUnderrun = false,
    injectOverrun = false,
    disableReplaySuppression = false,
  } = opts;

  const sab = createAudioRingSab(RING_CAPACITY_FRAMES);
  const producer = new SabAudioRing(sab);
  const consumer = new SabAudioConsumer(sab, {
    targetFillFrames: TARGET_PREBUFFER_FRAMES,
    adaptiveEnabled: false,
  });

  // Reusable interleaved stereo frame buffer (800 stereo frames = 1600 Float32 samples)
  const forwardPcm = new Float32Array(STEREO_FRAMES_PER_VIDEO_FRAME * 2);
  for (let i = 0; i < STEREO_FRAMES_PER_VIDEO_FRAME; i += 1) {
    forwardPcm[i * 2] = 0.25;
    forwardPcm[i * 2 + 1] = -0.25;
  }
  const replayPcm = new Float32Array(STEREO_FRAMES_PER_VIDEO_FRAME * 2);
  for (let i = 0; i < STEREO_FRAMES_PER_VIDEO_FRAME; i += 1) {
    replayPcm[i * 2] = 0.75;
    replayPcm[i * 2 + 1] = -0.75;
  }

  // Pre-buffer target latency before AudioWorklet starts draining
  const prebufferChunk = new Float32Array(TARGET_PREBUFFER_FRAMES * 2);
  for (let i = 0; i < TARGET_PREBUFFER_FRAMES; i += 1) {
    prebufferChunk[i * 2] = 0.25;
    prebufferChunk[i * 2 + 1] = -0.25;
  }
  const prebuffered = producer.writeInterleaved(prebufferChunk, false);
  assert.equal(prebuffered, TARGET_PREBUFFER_FRAMES);

  const left = new Float32Array(WORKLET_QUANTUM_FRAMES);
  const right = new Float32Array(WORKLET_QUANTUM_FRAMES);

  let rollbackEvents = 0;
  let replayFramesStepped = 0;
  let replayWritesAccepted = 0;
  let quantaRendered = 0;
  let pendingWorkletSamples = 0;

  for (let frame = 0; frame < totalFrames; frame += 1) {
    // Periodic rollback burst every 30 frames (depths 1..7, matching MAX_VISIBLE_RB = 7)
    if (frame > 0 && frame % 30 === 0) {
      const depth = ((frame / 30) % 7) + 1;
      rollbackEvents += 1;
      for (let r = 0; r < depth; r += 1) {
        replayFramesStepped += 1;
        // Audio emulation steps in C during replay, but SAB writes MUST be suppressed (inReplay = true).
        const written = producer.writeInterleaved(replayPcm, !disableReplaySuppression);
        replayWritesAccepted += written;
      }
    }

    // Forward emulated frame produces 800 stereo samples (48 kHz / 60 Hz)
    const stallProducerForMutant = injectUnderrun && frame >= 1200 && frame < 1204;
    if (!stallProducerForMutant) {
      producer.writeInterleaved(forwardPcm, false);
    }

    // Overrun mutant bursts excessive unconsumed chunks into ring
    if (injectOverrun && frame === 1200) {
      for (let burst = 0; burst < 12; burst += 1) {
        producer.writeInterleaved(forwardPcm, false);
      }
    }

    // Drain exact 48 kHz AudioWorklet quanta (800 samples/frame = 25 quanta every 4 video frames)
    pendingWorkletSamples += STEREO_FRAMES_PER_VIDEO_FRAME;
    while (pendingWorkletSamples >= WORKLET_QUANTUM_FRAMES) {
      consumer.renderQuantum(left, right);
      quantaRendered += 1;
      pendingWorkletSamples -= WORKLET_QUANTUM_FRAMES;
    }
  }

  const stats = producer.getStats();

  // Verify attempt-change flush semantics after the 10-minute match stats are captured
  producer.flush();
  const postFlushStats = producer.getStats();
  consumer.renderQuantum(left, right);
  const silenceAfterFlush = left[0] === 0 && right[0] === 0;

  const ok =
    stats.underruns === 0 &&
    stats.overruns === 0 &&
    replayWritesAccepted === 0 &&
    postFlushStats.bufferedFrames === 0 &&
    postFlushStats.flushEpoch === 1 &&
    silenceAfterFlush;

  return {
    ok,
    totalFrames,
    rollbackEvents,
    replayFramesStepped,
    replayWritesAccepted,
    quantaRendered,
    underruns: stats.underruns,
    overruns: stats.overruns,
    finalBufferedFrames: stats.bufferedFrames,
    flushEpochAfterReset: postFlushStats.flushEpoch,
    silenceAfterFlush,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = runG8AudioRingSimulation();
  if (!result.ok) {
    console.error(`FAIL [G8 / C-AUDIO-SPSC-SAB]: ${JSON.stringify(result)}`);
    process.exit(1);
  }
  console.log(
    `PASS [G8 / C-AUDIO-SPSC-SAB]: ${result.totalFrames} frames (10 min @ 60 Hz), ${result.rollbackEvents} rollbacks (${result.replayFramesStepped} replay frames suppressed), ${result.quantaRendered} quanta, underruns=${result.underruns}, overruns=${result.overruns}, flushEpoch=${result.flushEpochAfterReset}.`,
  );
}
