import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * G1 OffscreenCanvas WebGL2 Distinct-Frame & Black-Frame Detector + K4 Negative-Control Mutant.
 *
 * Enforces governance/gates.json G1 thresholds:
 *   - minDistinctFrames: 60
 *   - maxBlackFramePct: 0
 */
const G1_MIN_DISTINCT_FRAMES = 60;
const G1_MAX_BLACK_FRAME_PCT = 0;

function fnv1a32(bytes) {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function isBlackFrame(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== 0 || rgba[i + 1] !== 0 || rgba[i + 2] !== 0) {
      return false;
    }
  }
  return true;
}

function makeNonBlackFrame(frameIndex, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const off = (y * width + x) * 4;
      rgba[off] = ((x * 5 + frameIndex * 11) % 240) + 15;
      rgba[off + 1] = ((y * 7 + frameIndex * 13) % 240) + 15;
      rgba[off + 2] = (((x + y) * 3 + frameIndex * 17) % 240) + 15;
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

function makeBlackFrame(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) {
    rgba[i] = 255;
  }
  return rgba;
}

export function verifyG1OffscreenRender(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return {
      ok: false,
      reason: 'No rendered frames captured',
      totalFrames: 0,
      distinctFrames: 0,
      blackFrames: 0,
      blackFramePct: 100,
    };
  }

  let blackFrames = 0;
  const distinctHashes = new Set();

  for (let i = 0; i < frames.length; i += 1) {
    const rgba = frames[i];
    if (isBlackFrame(rgba)) {
      blackFrames += 1;
    }
    distinctHashes.add(fnv1a32(rgba));
  }

  const totalFrames = frames.length;
  const distinctFrames = distinctHashes.size;
  const blackFramePct = (blackFrames / totalFrames) * 100;

  if (blackFramePct > G1_MAX_BLACK_FRAME_PCT) {
    return {
      ok: false,
      reason: `Black frames detected: ${blackFrames}/${totalFrames} (${blackFramePct.toFixed(2)}% > ${G1_MAX_BLACK_FRAME_PCT}%)`,
      totalFrames,
      distinctFrames,
      blackFrames,
      blackFramePct,
    };
  }
  if (distinctFrames < G1_MIN_DISTINCT_FRAMES) {
    return {
      ok: false,
      reason: `Insufficient distinct rendered frames: ${distinctFrames} < ${G1_MIN_DISTINCT_FRAMES}`,
      totalFrames,
      distinctFrames,
      blackFrames,
      blackFramePct,
    };
  }

  return {
    ok: true,
    reason: null,
    totalFrames,
    distinctFrames,
    blackFrames,
    blackFramePct,
  };
}

export function runG1MutantCheck() {
  const width = 16;
  const height = 16;

  // Clean baseline: 64 distinct non-black rendered frames
  const cleanFrames = [];
  for (let f = 0; f < 64; f += 1) {
    cleanFrames.push(makeNonBlackFrame(f, width, height));
  }
  const clean = verifyG1OffscreenRender(cleanFrames);
  assert.equal(clean.ok, true, `Clean G1 baseline must pass, got: ${clean.reason}`);
  assert.equal(clean.blackFramePct, 0);
  assert.equal(clean.distinctFrames, 64);

  // K4 Mutant #1: all-black frames (broken OffscreenCanvas WebGL2 context / black screen)
  const allBlackFrames = [];
  for (let f = 0; f < 64; f += 1) {
    allBlackFrames.push(makeBlackFrame(width, height));
  }
  const allBlack = verifyG1OffscreenRender(allBlackFrames);
  assert.equal(allBlack.ok, false, 'K4 FAILURE: all-black frames were NOT rejected by G1 detector');
  assert.equal(allBlack.blackFramePct, 100);
  assert.equal(allBlack.distinctFrames, 1);

  // K4 Mutant #2: single black frame dropped into 64 frames (violates maxBlackFramePct === 0)
  const singleBlackFrames = cleanFrames.slice();
  singleBlackFrames[31] = makeBlackFrame(width, height);
  const singleBlack = verifyG1OffscreenRender(singleBlackFrames);
  assert.equal(singleBlack.ok, false, 'K4 FAILURE: single black frame was NOT rejected by G1 detector');
  assert.equal(singleBlack.blackFrames, 1);
  assert.ok(singleBlack.blackFramePct > 0);

  // K4 Mutant #3: static non-black frame repeated 64 times (only 1 distinct frame < 60)
  const staticFrames = Array.from({ length: 64 }, () => makeNonBlackFrame(7, width, height));
  const staticRes = verifyG1OffscreenRender(staticFrames);
  assert.equal(staticRes.ok, false, 'K4 FAILURE: static non-changing frames were NOT rejected by G1 detector');
  assert.equal(staticRes.distinctFrames, 1);

  return {
    cleanDistinct: clean.distinctFrames,
    allBlackPct: allBlack.blackFramePct,
    singleBlackCount: singleBlack.blackFrames,
    staticDistinct: staticRes.distinctFrames,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG1MutantCheck();
  console.log(
    `PASS [K4 G1 negative-control]: clean=${summary.cleanDistinct} distinct frames (0% black); all-black mutant RED (${summary.allBlackPct}%); single-black mutant RED (${summary.singleBlackCount}); static mutant RED (${summary.staticDistinct} distinct).`,
  );
}
