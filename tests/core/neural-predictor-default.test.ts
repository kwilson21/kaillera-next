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
