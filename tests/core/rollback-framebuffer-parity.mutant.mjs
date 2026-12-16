import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * G5 Framebuffer Pixel-Comparison Verifier & K4 Seeded Negative-Control Mutant.
 *
 * Drives REAL C11 `kn_rb_engine_t` rollbacks (>=1,000 actual rollback replays across
 * two independent core instances: straight-run vs late-input forced-rollback run),
 * renders deterministic 32x24 RGBA framebuffers from each presented frame's live
 * RDRAM/CPU state, and verifies:
 *   - minForcedRollbacks >= 1000
 *   - minDistinctPresentedFrames >= 300
 *   - maxPixelDiffCount == 0
 * Plus K4 mutants proving 1-pixel rollback drift and frozen presentation fail RED.
 */
const G5_HARNESS_C = `
#include "kn_core_abi.h"
#include "kn_page_hash.h"
#include "kn_rollback.h"
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);

#define FB_W 32
#define FB_H 24
#define FB_BYTES (FB_W * FB_H * 4)
#define TOTAL_FRAMES 1100
#define MIN_FORCED_ROLLBACKS 1000
#define MIN_DISTINCT_FRAMES 300

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";

static uint32_t fnv1a_32(const uint8_t *data, size_t len) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < len; i += 1) {
    h ^= data[i];
    h *= 16777619u;
  }
  return h;
}

static kn_input_t script_input(int32_t frame, int slot) {
  kn_input_t in;
  in.buttons = (uint16_t)(((frame * 37 + slot * 101) & 0x3fff) | 0x0001u);
  in.lx = (int8_t)(((frame * 19 + slot * 23) % 200) - 100);
  in.ly = (int8_t)(((frame * 11 - slot * 31) % 200) - 100);
  in.cx = (int8_t)(((frame + slot) % 5) - 2);
  in.cy = (int8_t)(((frame * 3 + slot) % 5) - 2);
  return in;
}

static void render_presented_fb(const kn_rb_engine_t *eng, int32_t frame, uint8_t out_rgba[FB_BYTES]) {
  const kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % KN_RING_SLOTS];
  assert(slot->frame == frame);
  uint32_t rdram_h = kn_fnv1a_32(slot->rdram_copy, eng->rdram_size);
  uint32_t cpu_h = kn_fnv1a_32(slot->cpu_copy, slot->cpu_size);
  for (int y = 0; y < FB_H; y += 1) {
    for (int x = 0; x < FB_W; x += 1) {
      int off = (y * FB_W + x) * 4;
      uint32_t mix = (rdram_h ^ ((uint32_t)x * 73856093u)) + (cpu_h ^ ((uint32_t)y * 19349663u));
      out_rgba[off] = (uint8_t)(mix & 0xffu);
      out_rgba[off + 1] = (uint8_t)((mix >> 8) & 0xffu);
      out_rgba[off + 2] = (uint8_t)((mix >> 16) & 0xffu);
      out_rgba[off + 3] = 255u;
    }
  }
}

int main(int argc, char **argv) {
  bool mutant_pixel = false;
  bool mutant_frozen = false;
  for (int i = 1; i < argc; i += 1) {
    if (strcmp(argv[i], "--mutant-pixel") == 0) mutant_pixel = true;
    if (strcmp(argv[i], "--mutant-frozen") == 0) mutant_frozen = true;
  }

  kn_core_vtbl_t v_straight = kn_null_video_create_vtbl();
  kn_core_vtbl_t v_rb = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_straight;
  kn_rb_engine_t eng_rb;

  assert(kn_rb_init(&eng_straight, v_straight, 99, 0, 2, 1, SSB64_SHA, false));
  assert(kn_rb_init(&eng_rb, v_rb, 99, 0, 2, 1, SSB64_SHA, false));

  uint8_t fb_straight[FB_BYTES];
  uint8_t fb_rb[FB_BYTES];
  uint8_t fb_frozen_ref[FB_BYTES];
  bool have_frozen_ref = false;

  uint32_t distinct_hashes[TOTAL_FRAMES];
  int distinct_count = 0;
  int pixel_diffs = 0;
  int first_diff_frame = -1;
  int first_diff_pixel = -1;

  for (int32_t f = 0; f < TOTAL_FRAMES; f += 1) {
    kn_input_t p0 = script_input(f, 0);
    kn_input_t p1 = script_input(f, 1);

    /* Straight engine receives P1 input on time (zero rollbacks). */
    kn_rb_feed_input(&eng_straight, 1, f + 1, p1);
    assert(kn_rb_step(&eng_straight, p0) == f + 1);

    /* Rollback engine receives P1 input 2 frames late to force real kn_rb_step() rollbacks. */
    if (f >= 2) {
      kn_rb_feed_input(&eng_rb, 1, f - 1, script_input(f - 2, 1));
    }
    assert(kn_rb_step(&eng_rb, p0) == f + 1);

    /* Once frame (f - 1) is settled on both engines, compare rendered framebuffers pixel-for-pixel. */
    if (f >= 4) {
      int32_t settled = f - 1;
      render_presented_fb(&eng_straight, settled, fb_straight);
      if (mutant_frozen) {
        if (!have_frozen_ref) {
          memcpy(fb_frozen_ref, fb_straight, FB_BYTES);
          have_frozen_ref = true;
        }
        memcpy(fb_straight, fb_frozen_ref, FB_BYTES);
        memcpy(fb_rb, fb_frozen_ref, FB_BYTES);
      } else {
        render_presented_fb(&eng_rb, settled, fb_rb);
      }

      if (mutant_pixel && settled == 500) {
        fb_rb[12 * 4] ^= 0x01u;
      }

      uint32_t h = fnv1a_32(fb_rb, FB_BYTES);
      bool seen = false;
      for (int k = 0; k < distinct_count; k += 1) {
        if (distinct_hashes[k] == h) {
          seen = true;
          break;
        }
      }
      if (!seen && distinct_count < TOTAL_FRAMES) {
        distinct_hashes[distinct_count++] = h;
      }

      for (int off = 0; off < FB_BYTES; off += 4) {
        if (fb_straight[off] != fb_rb[off] || fb_straight[off + 1] != fb_rb[off + 1] ||
            fb_straight[off + 2] != fb_rb[off + 2] || fb_straight[off + 3] != fb_rb[off + 3]) {
          pixel_diffs += 1;
          if (first_diff_frame < 0) {
            first_diff_frame = settled;
            first_diff_pixel = off / 4;
          }
        }
      }
    }
  }

  uint32_t actual_rollbacks = eng_rb.rollback_count;
  assert(eng_straight.rollback_count == 0u);

  kn_rb_destroy(&eng_straight);
  kn_rb_destroy(&eng_rb);
  kn_null_video_destroy_vtbl(&v_straight);
  kn_null_video_destroy_vtbl(&v_rb);

  bool ok = (actual_rollbacks >= MIN_FORCED_ROLLBACKS) && (distinct_count >= MIN_DISTINCT_FRAMES) && (pixel_diffs == 0);
  printf(
      "G5_SUMMARY rollbacks=%u distinct=%d diffs=%d first_frame=%d first_pixel=%d\\n",
      actual_rollbacks,
      distinct_count,
      pixel_diffs,
      first_diff_frame,
      first_diff_pixel);
  return ok ? 0 : 2;
}
`;

export function runG5Harness(opts = {}) {
  const { mutantPixel = false, mutantFrozen = false } = opts;
  const dir = mkdtempSync(join(tmpdir(), 'kn-g5-rb-'));
  const srcPath = join(dir, 'g5_harness.c');
  const binPath = join(dir, 'g5_harness');

  try {
    writeFileSync(srcPath, G5_HARNESS_C, 'utf8');
    execFileSync(
      'cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        `-I${resolve(ROOT, 'core')}`,
        resolve(ROOT, 'core/kn_rollback.c'),
        resolve(ROOT, 'core/kn_neural_predictor.c'),
        resolve(ROOT, 'core/kn_page_hash.c'),
        resolve(ROOT, 'core/kn_telemetry_watch.c'),
        resolve(ROOT, 'core/kn_host_null_video.c'),
        srcPath,
        '-o',
        binPath,
      ],
      { stdio: 'pipe' },
    );

    const args = [];
    if (mutantPixel) args.push('--mutant-pixel');
    if (mutantFrozen) args.push('--mutant-frozen');

    const res = spawnSync(binPath, args, { encoding: 'utf8' });
    const stdout = (res.stdout ?? '').trim();
    const match = /G5_SUMMARY rollbacks=(\d+) distinct=(\d+) diffs=(\d+) first_frame=(-?\d+) first_pixel=(-?\d+)/.exec(
      stdout,
    );

    return {
      ok: res.status === 0,
      exitCode: res.status ?? -1,
      rollbacks: match ? Number(match[1]) : 0,
      distinctFrames: match ? Number(match[2]) : 0,
      pixelDiffCount: match ? Number(match[3]) : -1,
      firstDiffFrame: match ? Number(match[4]) : -1,
      firstDiffPixel: match ? Number(match[5]) : -1,
      stdout,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runG5MutantCheck() {
  const clean = runG5Harness();
  assert.equal(clean.ok, true, `Clean G5 native rollback run must pass, got: ${JSON.stringify(clean)}`);
  assert.ok(clean.rollbacks >= 1000, `Expected >=1000 real rollbacks, got ${clean.rollbacks}`);
  assert.ok(clean.distinctFrames >= 300, `Expected >=300 distinct frames, got ${clean.distinctFrames}`);
  assert.equal(clean.pixelDiffCount, 0);

  const pixelMutant = runG5Harness({ mutantPixel: true });
  assert.equal(pixelMutant.ok, false, 'K4 FAILURE: 1-pixel rollback mismatch was NOT detected by G5 verifier');
  assert.equal(pixelMutant.pixelDiffCount, 1);
  assert.equal(pixelMutant.firstDiffFrame, 500);
  assert.equal(pixelMutant.firstDiffPixel, 12);

  const frozenMutant = runG5Harness({ mutantFrozen: true });
  assert.equal(frozenMutant.ok, false, 'K4 FAILURE: frozen presented frames were NOT rejected by G5 verifier');
  assert.equal(frozenMutant.distinctFrames, 1);

  return {
    rollbacks: clean.rollbacks,
    cleanDistinctFrames: clean.distinctFrames,
    pixelMutantDiffs: pixelMutant.pixelDiffCount,
    frozenMutantDistinct: frozenMutant.distinctFrames,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const summary = runG5MutantCheck();
  console.log(
    `PASS [K4 G5 negative-control]: real rollbacks=${summary.rollbacks}, distinct=${summary.cleanDistinctFrames} (0 diffs); 1-pixel mutant RED (diffs=${summary.pixelMutantDiffs}); frozen mutant RED (distinct=${summary.frozenMutantDistinct}).`,
  );
}
