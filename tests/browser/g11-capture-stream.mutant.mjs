import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVideoStreamStrategy } from '../../web/workers/core-worker.ts';

/**
 * G11 CaptureStream Distinct-Decoded-Frame Verifier & K4 Negative-Control Mutant.
 *
 * Enforces governance/gates.json G11 thresholds:
 *   - minDecodedDistinctFrames: 30
 *   - Safari/iOS fallback-main-blit selection when offscreen capture produces no live frames
 */
const G11_MIN_DECODED_DISTINCT_FRAMES = 30;

function fnv1a32(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeDecodedFrame(frameIndex, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = (y * width + x) * 4;
      rgba[off] = (x * 9 + frameIndex * 19) & 0xff;
      rgba[off + 1] = (y * 13 + frameIndex * 7) & 0xff;
      rgba[off + 2] = ((x ^ y) + frameIndex * 23) & 0xff;
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

export function verifyG11CaptureStream(decodedFrames) {
  if (!Array.isArray(decodedFrames) || decodedFrames.length === 0) {
    return {
      ok: false,
      reason: 'Zero decoded video frames received',
      totalDecodedFrames: 0,
      distinctDecodedFrames: 0,
    };
  }

  const distinctHashes = new Set();
  for (let i = 0; i < decodedFrames.length; i += 1) {
    distinctHashes.add(fnv1a32(decodedFrames[i]));
  }

  const distinctDecodedFrames = distinctHashes.size;
  if (distinctDecodedFrames < G11_MIN_DECODED_DISTINCT_FRAMES) {
    return {
      ok: false,
      reason: `Insufficient distinct decoded frames: ${distinctDecodedFrames} < ${G11_MIN_DECODED_DISTINCT_FRAMES}`,
      totalDecodedFrames: decodedFrames.length,
      distinctDecodedFrames,
    };
  }

  return {
    ok: true,
    reason: null,
    totalDecodedFrames: decodedFrames.length,
    distinctDecodedFrames,
  };
}

export function runG11MutantCheck() {
  const width = 16;
  const height = 16;

  // Verify G11 capture strategy routing for direct vs Safari fallback-main-blit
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

  // Clean baseline: 40 distinct decoded frames (>= 30)
  const cleanFrames = [];
  for (let f = 0; f < 40; f += 1) {
    cleanFrames.push(makeDecodedFrame(f, width, height));
  }
  const clean = verifyG11CaptureStream(cleanFrames);
  assert.equal(clean.ok, true, `Clean G11 baseline must pass, got: ${clean.reason}`);
  assert.equal(clean.distinctDecodedFrames, 40);

  // K4 Mutant #1: completely frozen stream (40 identical duplicate frames -> 1 distinct frame)
  const frozenFrames = Array.from({ length: 40 }, () => makeDecodedFrame(0, width, height));
  const frozen = verifyG11CaptureStream(frozenFrames);
  assert.equal(frozen.ok, false, 'K4 FAILURE: frozen duplicate frames were NOT rejected by G11 verifier');
  assert.equal(frozen.distinctDecodedFrames, 1);

  // K4 Mutant #2: stalled stream cycling only 12 frames (< 30 required distinct frames)
  const stalledFrames = [];
  for (let f = 0; f < 60; f += 1) {
    stalledFrames.push(makeDecodedFrame(f % 12, width, height));
  }
  const stalled = verifyG11CaptureStream(stalledFrames);
  assert.equal(stalled.ok, false, 'K4 FAILURE: sub-threshold distinct frame stream was NOT rejected by G11 verifier');
  assert.equal(stalled.distinctDecodedFrames, 12);

  // K4 Mutant #3: empty stream (0 decoded frames)
  const empty = verifyG11CaptureStream([]);
  assert.equal(empty.ok, false, 'K4 FAILURE: empty decoded stream was NOT rejected by G11 verifier');
  assert.equal(empty.distinctDecodedFrames, 0);

  return {
    cleanDistinct: clean.distinctDecodedFrames,
    frozenDistinct: frozen.distinctDecodedFrames,
    stalledDistinct: stalled.distinctDecodedFrames,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG11MutantCheck();
  console.log(
    `PASS [K4 G11 negative-control]: clean=${summary.cleanDistinct} distinct decoded frames; frozen mutant RED (${summary.frozenDistinct}); stalled mutant RED (${summary.stalledDistinct}); empty stream RED (0).`,
  );
}
