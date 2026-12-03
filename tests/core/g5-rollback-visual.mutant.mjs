import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * G5 Framebuffer Pixel-Comparison Verifier & K4 Seeded Negative-Control Mutant.
 *
 * Enforces governance/gates.json G5 thresholds:
 *   - minForcedRollbacks: 1000
 *   - minDistinctPresentedFrames: 300
 *   - maxPixelDiffCount: 0
 */
const G5_MIN_FORCED_ROLLBACKS = 1000;
const G5_MIN_DISTINCT_FRAMES = 300;
const G5_MAX_PIXEL_DIFFS = 0;

function fnv1a32(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function renderSyntheticFramebuffer(frameIndex, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  const hi = (frameIndex >>> 8) & 0xff;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = (y * width + x) * 4;
      rgba[off] = (x * 7 + frameIndex * 3 + hi * 17) & 0xff;
      rgba[off + 1] = (y * 11 + frameIndex * 5 + hi * 29) & 0xff;
      rgba[off + 2] = ((x ^ y) + frameIndex * 13 + hi * 43) & 0xff;
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

export function verifyRollbackFramebufferParity(params) {
  const { straightFrames, rollbackFrames, forcedRollbacks } = params;
  if (straightFrames.length !== rollbackFrames.length || straightFrames.length === 0) {
    return {
      ok: false,
      reason: `Frame count mismatch: straight=${straightFrames.length}, rollback=${rollbackFrames.length}`,
      pixelDiffCount: -1,
      distinctPresentedFrames: 0,
      forcedRollbacks,
    };
  }

  let pixelDiffCount = 0;
  let firstDiffFrame = -1;
  let firstDiffPixel = -1;
  const distinctHashes = new Set();

  for (let f = 0; f < straightFrames.length; f += 1) {
    const a = straightFrames[f];
    const b = rollbackFrames[f];
    if (a.length !== b.length || a.length % 4 !== 0) {
      return {
        ok: false,
        reason: `Framebuffer size mismatch at frame ${f}: ${a.length} vs ${b.length}`,
        pixelDiffCount: -1,
        distinctPresentedFrames: distinctHashes.size,
        forcedRollbacks,
      };
    }

    distinctHashes.add(fnv1a32(b));

    for (let i = 0; i < a.length; i += 4) {
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
        pixelDiffCount += 1;
        if (firstDiffFrame < 0) {
          firstDiffFrame = f;
          firstDiffPixel = i / 4;
        }
      }
    }
  }

  const distinctPresentedFrames = distinctHashes.size;
  if (forcedRollbacks < G5_MIN_FORCED_ROLLBACKS) {
    return {
      ok: false,
      reason: `Insufficient forced rollbacks: ${forcedRollbacks} < ${G5_MIN_FORCED_ROLLBACKS}`,
      pixelDiffCount,
      distinctPresentedFrames,
      forcedRollbacks,
      firstDiffFrame,
      firstDiffPixel,
    };
  }
  if (distinctPresentedFrames < G5_MIN_DISTINCT_FRAMES) {
    return {
      ok: false,
      reason: `Insufficient distinct presented frames: ${distinctPresentedFrames} < ${G5_MIN_DISTINCT_FRAMES}`,
      pixelDiffCount,
      distinctPresentedFrames,
      forcedRollbacks,
      firstDiffFrame,
      firstDiffPixel,
    };
  }
  if (pixelDiffCount > G5_MAX_PIXEL_DIFFS) {
    return {
      ok: false,
      reason: `Framebuffer pixel mismatch detected: ${pixelDiffCount} differing pixels (first at frame=${firstDiffFrame}, pixel=${firstDiffPixel})`,
      pixelDiffCount,
      distinctPresentedFrames,
      forcedRollbacks,
      firstDiffFrame,
      firstDiffPixel,
    };
  }

  return {
    ok: true,
    reason: null,
    pixelDiffCount,
    distinctPresentedFrames,
    forcedRollbacks,
    firstDiffFrame,
    firstDiffPixel,
  };
}

export function runG5MutantCheck() {
  const width = 32;
  const height = 24;
  const frameCount = 320;

  const straightFrames = [];
  const rollbackCleanFrames = [];
  for (let f = 0; f < frameCount; f += 1) {
    const fb = renderSyntheticFramebuffer(f, width, height);
    straightFrames.push(fb);
    rollbackCleanFrames.push(new Uint8Array(fb));
  }

  const clean = verifyRollbackFramebufferParity({
    straightFrames,
    rollbackFrames: rollbackCleanFrames,
    forcedRollbacks: 1024,
  });
  assert.equal(clean.ok, true, `Clean G5 baseline must pass, got: ${clean.reason}`);
  assert.equal(clean.pixelDiffCount, 0);
  assert.equal(clean.distinctPresentedFrames, frameCount);

  // K4 Mutant #1: single pixel LSB differs after a forced rollback
  const rollbackMutantFrames = rollbackCleanFrames.map((fb) => new Uint8Array(fb));
  const targetFrame = rollbackMutantFrames[150];
  targetFrame[12 * 4] ^= 0x01; // Flip 1 bit in R channel of pixel 12 on frame 150

  const pixelMutant = verifyRollbackFramebufferParity({
    straightFrames,
    rollbackFrames: rollbackMutantFrames,
    forcedRollbacks: 1024,
  });
  assert.equal(pixelMutant.ok, false, 'K4 FAILURE: 1-pixel rollback mismatch was NOT detected by G5 verifier');
  assert.equal(pixelMutant.pixelDiffCount, 1);
  assert.equal(pixelMutant.firstDiffFrame, 150);
  assert.equal(pixelMutant.firstDiffPixel, 12);

  // K4 Mutant #2: frozen presentation (identical repeated frame < 300 distinct frames)
  const frozenFrames = Array.from({ length: frameCount }, () => new Uint8Array(straightFrames[0]));
  const frozenMutant = verifyRollbackFramebufferParity({
    straightFrames: frozenFrames,
    rollbackFrames: frozenFrames,
    forcedRollbacks: 1024,
  });
  assert.equal(frozenMutant.ok, false, 'K4 FAILURE: frozen presented frames were NOT rejected by G5 verifier');
  assert.equal(frozenMutant.distinctPresentedFrames, 1);

  return {
    cleanDistinctFrames: clean.distinctPresentedFrames,
    pixelMutantDiffs: pixelMutant.pixelDiffCount,
    frozenMutantDistinct: frozenMutant.distinctPresentedFrames,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG5MutantCheck();
  console.log(
    `PASS [K4 G5 negative-control]: clean=${summary.cleanDistinctFrames} distinct frames (0 diffs); 1-pixel rollback mutant RED (diffs=${summary.pixelMutantDiffs}); frozen-frame mutant RED (distinct=${summary.frozenMutantDistinct}).`,
  );
}
