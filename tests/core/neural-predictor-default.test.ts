import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const DRIVER_C = `
#include "kn_core_abi.h"
#include "kn_neural_predictor.h"
#include "kn_rollback.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";

static void build_synthetic_weights(int32_t out[KN_NEURAL_WEIGHT_WORDS], int winning_action) {
  memset(out, 0, sizeof(int32_t) * KN_NEURAL_WEIGHT_WORDS);
  /* Layout: hidden_weights[12][22], hidden_bias[12], action_weights[32][12], action_bias[32] */
  int hidden_w_len = KN_NEURAL_HIDDEN * KN_NEURAL_FEATURES;
  int hidden_b_off = hidden_w_len;
  int action_w_off = hidden_b_off + KN_NEURAL_HIDDEN;
  int action_b_off = action_w_off + KN_NEURAL_ACTIONS * KN_NEURAL_HIDDEN;

  /* Activate hidden unit 0 positively from features[0] (age) and bias. */
  out[0] = 32;
  out[hidden_b_off + 0] = 25600;
  /* Give winning_action strong positive weight from hidden unit 0 + positive bias above margin. */
  out[action_w_off + winning_action * KN_NEURAL_HIDDEN + 0] = 40;
  out[action_b_off + winning_action] = KN_NEURAL_SCORE_MARGIN + 200;
}

int main(void) {
  assert(KN_NEURAL_PREDICTOR_DEFAULT_ON == 1);
  assert(KN_NEURAL_WEIGHT_WORDS == 692);
  assert(kn_neural_predictor_default_on() == 1);

  kn_core_vtbl_t nv_a = kn_null_video_create_vtbl();
  kn_core_vtbl_t nv_b = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_a;
  kn_rb_engine_t eng_b;

  assert(kn_rb_init(&eng_a, nv_a, 1, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_b, nv_b, 1, 0, 2, 2, SSB64_SHA, false));

  /* 1. Default-ON check immediately after kn_rb_init (C-PREDICTOR-DEFAULT-ON). */
  assert(kn_neural_predictor_is_enabled(&eng_a.neural_predictor));
  assert(!kn_neural_predictor_has_weights(&eng_a.neural_predictor));
  assert(eng_a.predictor == kn_neural_predictor_callback);
  assert(eng_a.predictor_ctx == &eng_a.neural_predictor);

  /* 2. Repeat-last-input fallback when no weights are loaded. */
  kn_input_t prev_in = {0x8000u, 20, -10, 0, 0};
  kn_input_t last_in = {0x8000u, 60, -30, 0, 0};
  kn_rb_feed_input(&eng_a, 1, 10, prev_in);
  kn_rb_feed_input(&eng_a, 1, 11, last_in);
  kn_rb_feed_input(&eng_b, 1, 10, prev_in);
  kn_rb_feed_input(&eng_b, 1, 11, last_in);

  kn_input_t fallback_pred = kn_predict_input(&eng_a, 1, 12);
  assert(kn_inputs_equal(fallback_pred, last_in));

  /* 3. Load deterministic 692-word weights via upload buffer & direct loader. */
  /* Action 18 = bit 4 (release buttons) | main stick action 2 (center main stick). */
  int32_t weights[KN_NEURAL_WEIGHT_WORDS];
  build_synthetic_weights(weights, 18);

  int32_t *upload = kn_neural_predictor_buffer();
  memcpy(upload, weights, sizeof(weights));
  /* Verify explicit helper on eng_a AND exact 1-arg WASM ABI targeting auto-bound active eng_b. */
  assert(kn_configure_neural_predictor_for(&eng_a.neural_predictor, KN_NEURAL_WEIGHT_WORDS) == 1);
  assert(kn_configure_neural_predictor(KN_NEURAL_WEIGHT_WORDS) == 1);
  assert(kn_neural_predictor_has_weights(&eng_a.neural_predictor));
  assert(kn_neural_predictor_has_weights(&eng_b.neural_predictor));

  kn_input_t pred_a1 = kn_predict_input(&eng_a, 1, 12);
  kn_input_t pred_a2 = kn_predict_input(&eng_a, 1, 12);
  kn_input_t pred_b1 = kn_predict_input(&eng_b, 1, 12);

  /* Bit-identical determinism across repeated calls and independent engine instances. */
  assert(kn_inputs_equal(pred_a1, pred_a2));
  assert(kn_inputs_equal(pred_a1, pred_b1));
  assert(pred_a1.buttons == 0u);
  assert(pred_a1.lx == 0 && pred_a1.ly == 0);

  /* 4. Held C-stick guard: do not center a held C-stick direction. */
  int32_t cstick_center_weights[KN_NEURAL_WEIGHT_WORDS];
  /* Action 8 = (2 << 2): center C-stick */
  build_synthetic_weights(cstick_center_weights, 8);
  assert(kn_rb_load_neural_weights(&eng_a, cstick_center_weights, KN_NEURAL_WEIGHT_WORDS));
  kn_input_t held_c = {0x0000u, 0, 0, 80, 0};
  kn_rb_feed_input(&eng_a, 1, 12, held_c);
  kn_rb_feed_input(&eng_a, 1, 13, held_c);
  kn_input_t pred_c = kn_predict_input(&eng_a, 1, 14);
  assert(kn_inputs_equal(pred_c, held_c));

  /* 5. Disabling neural predictor falls back to repeat-last; re-enabling restores MLP. */
  assert(kn_rb_load_neural_weights(&eng_a, weights, KN_NEURAL_WEIGHT_WORDS));
  kn_rb_feed_input(&eng_a, 1, 14, last_in);
  kn_rb_set_neural_enabled(&eng_a, false);
  assert(!kn_neural_predictor_is_enabled(&eng_a.neural_predictor));
  assert(kn_inputs_equal(kn_predict_input(&eng_a, 1, 15), last_in));
  kn_rb_set_neural_enabled(&eng_a, true);
  assert(kn_predict_input(&eng_a, 1, 15).buttons == 0u);

  /* 6. Invalid weights fail closed (wrong count or out-of-range int16/bias). */
  assert(!kn_rb_load_neural_weights(&eng_a, weights, KN_NEURAL_WEIGHT_WORDS - 1));
  assert(!kn_neural_predictor_has_weights(&eng_a.neural_predictor));
  assert(kn_inputs_equal(kn_predict_input(&eng_a, 1, 15), last_in));

  weights[0] = 40000; /* exceeds INT16_MAX */
  assert(!kn_rb_load_neural_weights(&eng_a, weights, KN_NEURAL_WEIGHT_WORDS));
  assert(!kn_neural_predictor_has_weights(&eng_a.neural_predictor));

  /* 7. Kinematic extrapolation (action 0 reachable), adaptive stick rail, and per-slot reset. */
  int32_t extrap_weights[KN_NEURAL_WEIGHT_WORDS];
  build_synthetic_weights(extrap_weights, 0); /* Action 0: extrap main stick, extrap C-stick, hold buttons */
  assert(kn_rb_load_neural_weights(&eng_a, extrap_weights, KN_NEURAL_WEIGHT_WORDS));
  assert(kn_rb_load_neural_weights(&eng_b, extrap_weights, KN_NEURAL_WEIGHT_WORDS));
  kn_neural_predictor_reset_history(&eng_a.neural_predictor);
  kn_neural_predictor_reset_history(&eng_b.neural_predictor);
  kn_input_t r0 = {0x0000u, 10, 0, 0, 0};
  kn_input_t r1 = {0x0000u, 20, 0, 0, 0};
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 20, r0);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 21, r1);
  kn_neural_predictor_observe(&eng_b.neural_predictor, 1, 20, r0);
  kn_neural_predictor_observe(&eng_b.neural_predictor, 1, 21, r1);
  /* 2 frames ahead at +10/frame -> exact 20 + 20 = 40 (old delta/2 formula gave 25). */
  kn_input_t p_ramp_a = kn_neural_predictor_eval(&eng_a.neural_predictor, 1, 23, r1);
  kn_input_t p_ramp_b = kn_neural_predictor_eval(&eng_b.neural_predictor, 1, 23, r1);
  assert(kn_inputs_equal(p_ramp_a, p_ramp_b));
  assert(p_ramp_a.lx == 40 && p_ramp_a.ly == 0);
  /* Adaptive rail: holding 80 across 2 contiguous frames learns rail=80 and clamps extrapolation. */
  kn_input_t rail_hold = {0x0000u, 80, 0, 0, 0};
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 22, rail_hold);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 23, rail_hold);
  kn_input_t r_jump = {0x0000u, 70, 0, 0, 0};
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 24, r_jump);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 1, 25, rail_hold);
  assert(eng_a.neural_predictor.stick_rail[1] == 80);
  assert(kn_neural_predictor_eval(&eng_a.neural_predictor, 1, 28, rail_hold).lx == 80);
  /* Startup guard: frames < 4 (or cold prev_frame < 0) stay on repeat-last. */
  kn_neural_predictor_reset_slot(&eng_a.neural_predictor, 2);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 2, r0);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 3, r1);
  assert(kn_inputs_equal(kn_neural_predictor_eval(&eng_a.neural_predictor, 2, 4, r1), r1));
  /* Per-player button hold habit EMA updates when a button hold ends and resets per slot. */
  kn_input_t b_on = {0x8000u, 0, 0, 0, 0};
  kn_input_t b_off = {0x0000u, 0, 0, 0, 0};
  for (int f = 10; f < 16; f += 1) kn_neural_predictor_observe(&eng_a.neural_predictor, 2, f, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 16, b_off);
  assert(eng_a.neural_predictor.btn_mean_n[2] == 1);
  assert(eng_a.neural_predictor.btn_mean_q4[2] == 6 * 16);
  kn_neural_predictor_reset_slot(&eng_a.neural_predictor, 2);
  assert(eng_a.neural_predictor.btn_mean_n[2] == 0);
  assert(eng_a.neural_predictor.btn_mean_q4[2] == 0);

  /* Neutral/idle contiguous frames must never inflate hold counters or habit EMA. */
  kn_input_t idle = {0x0000u, 0, 0, 0, 0};
  for (int f = 10; f < 20; f += 1) kn_neural_predictor_observe(&eng_a.neural_predictor, 2, f, idle);
  assert(eng_a.neural_predictor.btn_hold[2] == 0);
  assert(eng_a.neural_predictor.stick_hold[2] == 0);
  assert(eng_a.neural_predictor.cstick_hold[2] == 0);
  assert(eng_a.neural_predictor.btn_mean_q4[2] == 0);

  /* Multi-sample button EMA update (first=6, second=2 -> 6*16 + (2*16 - 6*16)/4 = 80). */
  for (int f = 20; f < 26; f += 1) kn_neural_predictor_observe(&eng_a.neural_predictor, 2, f, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 26, b_off);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 27, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 28, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 29, b_off);
  assert(eng_a.neural_predictor.btn_mean_n[2] == 2);
  assert(eng_a.neural_predictor.btn_mean_q4[2] == 80);

  /* Negative -128 stick rail clamps stick_rail <= 127 and gap > 1 ignores rail/EMA update. */
  kn_neural_predictor_reset_slot(&eng_a.neural_predictor, 2);
  kn_input_t neg_max = {0x0000u, -128, 0, 0, 0};
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 10, neg_max);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 11, neg_max);
  assert(eng_a.neural_predictor.stick_rail[2] == 127);
  /* Gap > 1 resets hold counters and does not update button EMA. */
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 15, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 19, b_off);
  assert(eng_a.neural_predictor.btn_mean_n[2] == 0);
  assert(eng_a.neural_predictor.btn_hold[2] == 0);

  /* Score margin boundary: KN_NEURAL_SCORE_MARGIN - 1 falls back; KN_NEURAL_SCORE_MARGIN activates. */
  int32_t margin_w[KN_NEURAL_WEIGHT_WORDS];
  memset(margin_w, 0, sizeof(margin_w));
  int ab_off = KN_NEURAL_HIDDEN * (KN_NEURAL_FEATURES + 1) + KN_NEURAL_ACTIONS * KN_NEURAL_HIDDEN;
  margin_w[ab_off + 18] = KN_NEURAL_SCORE_MARGIN - 1;
  assert(kn_rb_load_neural_weights(&eng_a, margin_w, KN_NEURAL_WEIGHT_WORDS));
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 20, b_on);
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 21, b_on);
  assert(kn_neural_predictor_eval(&eng_a.neural_predictor, 2, 22, b_on).buttons == b_on.buttons);
  margin_w[ab_off + 18] = KN_NEURAL_SCORE_MARGIN;
  assert(kn_rb_load_neural_weights(&eng_a, margin_w, KN_NEURAL_WEIGHT_WORDS));
  assert(kn_neural_predictor_eval(&eng_a.neural_predictor, 2, 22, b_on).buttons == 0u);

  /* Out-of-order observe does not regress history or counters. */
  kn_neural_predictor_observe(&eng_a.neural_predictor, 2, 18, neg_max);
  assert(eng_a.neural_predictor.last_frame[2] == 21);

  /* Resetting slot 1 clears slot 1 history/rail while preserving weights and slot 0 state. */
  kn_neural_predictor_observe(&eng_a.neural_predictor, 0, 5, r1);
  kn_neural_predictor_reset_slot(&eng_a.neural_predictor, 1);
  assert(eng_a.neural_predictor.last_frame[1] == -1);
  assert(eng_a.neural_predictor.stick_rail[1] == 0);
  assert(eng_a.neural_predictor.last_frame[0] == 5);
  assert(kn_neural_predictor_has_weights(&eng_a.neural_predictor));

  kn_rb_destroy(&eng_a);
  kn_rb_destroy(&eng_b);
  kn_null_video_destroy_vtbl(&nv_a);
  kn_null_video_destroy_vtbl(&nv_b);

  printf("C-PREDICTOR-DEFAULT-ON verification passed.\\n");
  return 0;
}
`;

test('C-PREDICTOR-DEFAULT-ON: neural predictor is ON by default and evaluates deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-neural-pred-'));
  const driverPath = join(dir, 'driver.c');
  const binPath = join(dir, 'driver');

  try {
    writeFileSync(driverPath, DRIVER_C, 'utf8');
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
        driverPath,
        '-o',
        binPath,
      ],
      { stdio: 'pipe' },
    );

    const out = execFileSync(binPath, [], { encoding: 'utf8' });
    assert.match(out, /C-PREDICTOR-DEFAULT-ON verification passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
