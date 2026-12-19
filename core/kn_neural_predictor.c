/**
 * core/kn_neural_predictor.c — Deterministic C11 fixed-point neural input predictor (ADR v3.1 D15).
 *
 * Pure integer scalar arithmetic (zero float/double instructions) so predictions are
 * bit-identical across x86_64, arm64, and SoftFloat/WASM builds.
 */
#include "kn_neural_predictor.h"
#include <limits.h>
#include <string.h>

#define KN_NEURAL_RL_ACTION 5 /* main=1(hold), c=1(hold), btn=0(hold) */

static int32_t kn_neural_upload_buf[KN_NEURAL_WEIGHT_WORDS];

static inline int32_t clamp_i32(int32_t value, int32_t lo, int32_t hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

static inline int32_t abs_i32(int32_t value) {
  return value < 0 ? (int32_t)(0u - (uint32_t)value) : value;
}

static inline int8_t clamp_axis_i8(int32_t value) {
  return (int8_t)clamp_i32(value, -128, 127);
}

static inline int32_t stick_magnitude(int32_t x, int32_t y) {
  int32_t ax = abs_i32(x);
  int32_t ay = abs_i32(y);
  return ax > ay ? ax : ay;
}

static inline int32_t dot_i16(const int16_t *values, const int16_t *weights, int count) {
  int32_t sum = 0;
  for (int i = 0; i < count; i += 1) {
    sum += (int32_t)values[i] * (int32_t)weights[i];
  }
  return sum;
}

static inline int32_t policy_axis(int action, int32_t last_val, int32_t baseline_val) {
  switch (action) {
    case 1:
      return last_val;
    case 2:
      return 0;
    case 3:
      return (last_val + baseline_val) / 2;
    default:
      return baseline_val;
  }
}

void kn_neural_predictor_reset_slot(kn_neural_predictor_t *pred, int slot) {
  if (!pred || slot < 0 || slot >= KN_MAX_PLAYERS) return;
  memset(&pred->prev_input[slot], 0, sizeof(pred->prev_input[slot]));
  memset(&pred->last_input[slot], 0, sizeof(pred->last_input[slot]));
  pred->prev_frame[slot] = -1;
  pred->last_frame[slot] = -1;
  pred->btn_hold[slot] = 0;
  pred->stick_hold[slot] = 0;
  pred->cstick_hold[slot] = 0;
  pred->stick_rail[slot] = 0;
  pred->btn_mean_q4[slot] = 0;
  pred->btn_mean_n[slot] = 0;
}

void kn_neural_predictor_reset_history(kn_neural_predictor_t *pred) {
  if (!pred) return;
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    kn_neural_predictor_reset_slot(pred, p);
  }
}

void kn_neural_predictor_init(kn_neural_predictor_t *pred) {
  if (!pred) return;
  memset(pred, 0, sizeof(*pred));
  pred->enabled = (KN_NEURAL_PREDICTOR_DEFAULT_ON != 0);
  pred->weights_loaded = false;
  kn_neural_predictor_reset_history(pred);
}

void kn_neural_predictor_set_enabled(kn_neural_predictor_t *pred, bool enabled) {
  if (!pred) return;
  pred->enabled = enabled;
}

bool kn_neural_predictor_is_enabled(const kn_neural_predictor_t *pred) {
  return pred != NULL && pred->enabled;
}

bool kn_neural_predictor_has_weights(const kn_neural_predictor_t *pred) {
  return pred != NULL && pred->weights_loaded;
}

bool kn_neural_predictor_load_weights(
    kn_neural_predictor_t *pred,
    const int32_t *words,
    size_t word_count) {
  if (!pred) return false;
  pred->weights_loaded = false;
  if (!words || word_count != (size_t)KN_NEURAL_WEIGHT_WORDS) return false;

  int16_t tmp_hw[KN_NEURAL_HIDDEN][24];
  int32_t tmp_hb[KN_NEURAL_HIDDEN];
  int16_t tmp_aw[KN_NEURAL_ACTIONS][16];
  int32_t tmp_ab[KN_NEURAL_ACTIONS];
  memset(tmp_hw, 0, sizeof(tmp_hw));
  memset(tmp_hb, 0, sizeof(tmp_hb));
  memset(tmp_aw, 0, sizeof(tmp_aw));
  memset(tmp_ab, 0, sizeof(tmp_ab));

  const int32_t *coef = words;
  const int32_t max_bias = 1 << 20;

  for (int h = 0; h < KN_NEURAL_HIDDEN; h += 1) {
    for (int j = 0; j < KN_NEURAL_FEATURES; j += 1) {
      int32_t w = *coef++;
      if (w < INT16_MIN || w > INT16_MAX) return false;
      tmp_hw[h][j] = (int16_t)w;
    }
  }
  for (int h = 0; h < KN_NEURAL_HIDDEN; h += 1) {
    int32_t b = *coef++;
    if (b < -max_bias || b > max_bias) return false;
    tmp_hb[h] = b;
  }
  for (int a = 0; a < KN_NEURAL_ACTIONS; a += 1) {
    for (int h = 0; h < KN_NEURAL_HIDDEN; h += 1) {
      int32_t w = *coef++;
      if (w < INT16_MIN || w > INT16_MAX) return false;
      tmp_aw[a][h] = (int16_t)w;
    }
  }
  for (int a = 0; a < KN_NEURAL_ACTIONS; a += 1) {
    int32_t b = *coef++;
    if (b < -max_bias || b > max_bias) return false;
    tmp_ab[a] = b;
  }

  memcpy(pred->hidden_weights, tmp_hw, sizeof(tmp_hw));
  memcpy(pred->hidden_bias, tmp_hb, sizeof(tmp_hb));
  memcpy(pred->action_weights, tmp_aw, sizeof(tmp_aw));
  memcpy(pred->action_bias, tmp_ab, sizeof(tmp_ab));
  pred->weights_loaded = true;
  return true;
}

void kn_neural_predictor_observe(
    kn_neural_predictor_t *pred,
    int slot,
    int32_t frame,
    kn_input_t input) {
  if (!pred || slot < 0 || slot >= KN_MAX_PLAYERS || frame < 0) return;
  if (frame <= pred->last_frame[slot]) return;
  int32_t last_f = pred->last_frame[slot];
  if (last_f >= 0) {
    kn_input_t prev = pred->last_input[slot];
    int32_t gap = frame - last_f;
    /* Per-player running average of completed button holds (Q4 integer EMA, portable div). */
    if (gap == 1) {
      if (prev.buttons != 0u && input.buttons != prev.buttons && pred->btn_hold[slot] >= 1) {
        int32_t sample_q4 = clamp_i32(pred->btn_hold[slot], 1, 48) * 16;
        if (pred->btn_mean_n[slot] == 0) {
          pred->btn_mean_q4[slot] = sample_q4;
        } else {
          pred->btn_mean_q4[slot] += (sample_q4 - pred->btn_mean_q4[slot]) / 4;
        }
        if (pred->btn_mean_n[slot] < 64) pred->btn_mean_n[slot] += 1;
      }
      /* Adaptive physical stick-rail detection (controller-agnostic: held plateau in [64, 127]). */
      int32_t ax = clamp_i32(abs_i32((int32_t)input.lx), 0, 127);
      int32_t ay = clamp_i32(abs_i32((int32_t)input.ly), 0, 127);
      if (ax >= 64 && input.lx == prev.lx && ax > pred->stick_rail[slot]) pred->stick_rail[slot] = ax;
      if (ay >= 64 && input.ly == prev.ly && ay > pred->stick_rail[slot]) pred->stick_rail[slot] = ay;
    }
    if (input.buttons == 0u) {
      pred->btn_hold[slot] = 0;
    } else if (gap == 1 && input.buttons == prev.buttons) {
      pred->btn_hold[slot] = clamp_i32(pred->btn_hold[slot] + 1, 1, 64);
    } else {
      pred->btn_hold[slot] = 1;
    }
    if (input.lx == 0 && input.ly == 0) {
      pred->stick_hold[slot] = 0;
    } else if (gap == 1 && input.lx == prev.lx && input.ly == prev.ly) {
      pred->stick_hold[slot] = clamp_i32(pred->stick_hold[slot] + 1, 1, 64);
    } else {
      pred->stick_hold[slot] = 1;
    }
    if (input.cx == 0 && input.cy == 0) {
      pred->cstick_hold[slot] = 0;
    } else if (gap == 1 && input.cx == prev.cx && input.cy == prev.cy) {
      pred->cstick_hold[slot] = clamp_i32(pred->cstick_hold[slot] + 1, 1, 64);
    } else {
      pred->cstick_hold[slot] = 1;
    }
  }
  pred->prev_input[slot] = pred->last_input[slot];
  pred->prev_frame[slot] = pred->last_frame[slot];
  pred->last_input[slot] = input;
  pred->last_frame[slot] = frame;
}

kn_input_t kn_neural_predictor_eval(
    const kn_neural_predictor_t *pred,
    int slot,
    int32_t frame,
    kn_input_t last_real_input) {
  if (!pred || !pred->enabled || !pred->weights_loaded) {
    return last_real_input;
  }
  if (slot < 0 || slot >= KN_MAX_PLAYERS) {
    return last_real_input;
  }

  kn_input_t prev = pred->prev_input[slot];
  int32_t last_f = pred->last_frame[slot];
  int32_t prev_f = pred->prev_frame[slot];
  /* Guard match-startup frames and cold post-admission history against fake zero->first-input velocity. */
  if (prev_f < 0 || last_f < 4) {
    return last_real_input;
  }
  int32_t age = (last_f >= 0 && frame > last_f) ? (frame - last_f) : 1;
  int32_t gap = (prev_f >= 0 && last_f > prev_f) ? (last_f - prev_f) : 1;
  int32_t ext_age = clamp_i32(age, 1, 8);

  int32_t last_axes[4] = {
      (int32_t)last_real_input.lx,
      (int32_t)last_real_input.ly,
      (int32_t)last_real_input.cx,
      (int32_t)last_real_input.cy,
  };
  int32_t prev_axes[4] = {
      (int32_t)prev.lx,
      (int32_t)prev.ly,
      (int32_t)prev.cx,
      (int32_t)prev.cy,
  };
  /* True kinematic extrapolation: last + (delta * age) / gap, clamped to observed rail for main stick. */
  int32_t rail = pred->stick_rail[slot];
  int32_t main_hi = rail >= 64 ? (rail > 127 ? 127 : rail) : 127;
  int32_t main_lo = rail >= 64 ? -rail : -128;
  int32_t base_axes[4];
  for (int i = 0; i < 4; i += 1) {
    int32_t ext = last_axes[i] + (((last_axes[i] - prev_axes[i]) * ext_age) / gap);
    base_axes[i] = clamp_i32(ext, i < 2 ? main_lo : -128, i < 2 ? main_hi : 127);
  }

  int16_t features[24];
  int16_t hidden[16];
  memset(features, 0, sizeof(features));
  memset(hidden, 0, sizeof(hidden));

  features[0] = (int16_t)(clamp_i32(age, 0, 8) * 8);
  features[1] = (int16_t)(clamp_i32(gap, 0, 8) * 8);
  features[2] = last_real_input.buttons != 0u ? 64 : 0;
  features[3] = last_real_input.buttons == prev.buttons ? 64 : 0;
  for (int i = 0; i < 4; i += 1) {
    int32_t f_last = clamp_i32(last_axes[i], -64, 64);
    features[4 + i] = (int16_t)f_last;
    features[8 + i] = (int16_t)clamp_i32(last_axes[i] - prev_axes[i], -64, 64);
    features[16 + i] = (int16_t)(f_last < 0 ? -f_last : f_last);
  }
  /* Replace linearly redundant base-last diffs [12..14] with universal hold durations. */
  features[12] = (int16_t)(clamp_i32(pred->btn_hold[slot], 0, 16) * 4);
  features[13] = (int16_t)(clamp_i32(pred->stick_hold[slot], 0, 16) * 4);
  features[14] = (int16_t)(clamp_i32(pred->cstick_hold[slot], 0, 16) * 4);
  /* Lower-bound cold-start mean with active non-zero hold so a first long hold never reads as 0. */
  int32_t cur_btn_q4 = last_real_input.buttons != 0u ? pred->btn_hold[slot] * 16 : 0;
  int32_t eff_btn_q4 = pred->btn_mean_q4[slot] > cur_btn_q4 ? pred->btn_mean_q4[slot] : cur_btn_q4;
  features[15] = (int16_t)clamp_i32(eff_btn_q4 / 8, 0, 64);
  features[20] = (int16_t)clamp_i32(
      stick_magnitude(last_axes[0], last_axes[1]) - stick_magnitude(prev_axes[0], prev_axes[1]),
      -64,
      64);
  features[21] = (int16_t)clamp_i32(
      stick_magnitude(last_axes[2], last_axes[3]) - stick_magnitude(prev_axes[2], prev_axes[3]),
      -64,
      64);

  for (int h = 0; h < KN_NEURAL_HIDDEN; h += 1) {
    int32_t activation = pred->hidden_bias[h] + dot_i16(features, pred->hidden_weights[h], 24);
    hidden[h] = (int16_t)clamp_i32((activation + 128) / 256, 0, 512);
  }

  /* Compare best action against repeat-last (action 5), keeping action 0 (extrapolate) reachable. */
  int32_t repeat_last_score =
      pred->action_bias[KN_NEURAL_RL_ACTION] + dot_i16(hidden, pred->action_weights[KN_NEURAL_RL_ACTION], 16);
  int best_action = 0;
  int32_t best_score = pred->action_bias[0] + dot_i16(hidden, pred->action_weights[0], 16);
  for (int a = 1; a < KN_NEURAL_ACTIONS; a += 1) {
    int32_t score = pred->action_bias[a] + dot_i16(hidden, pred->action_weights[a], 16);
    if (score > best_score) {
      best_action = a;
      best_score = score;
    }
  }

  if (best_score - repeat_last_score < KN_NEURAL_SCORE_MARGIN) {
    return last_real_input;
  }

  kn_input_t out;
  out.buttons = (best_action & 16) != 0 ? 0u : last_real_input.buttons;
  out.lx = clamp_axis_i8(policy_axis(best_action & 3, last_axes[0], base_axes[0]));
  out.ly = clamp_axis_i8(policy_axis(best_action & 3, last_axes[1], base_axes[1]));
  out.cx = clamp_axis_i8(policy_axis((best_action >> 2) & 3, last_axes[2], base_axes[2]));
  out.cy = clamp_axis_i8(policy_axis((best_action >> 2) & 3, last_axes[3], base_axes[3]));

  /* Preserve a held C-stick direction when the model would center it. */
  bool held_c = (last_real_input.cx != 0 || last_real_input.cy != 0) &&
                last_real_input.cx == prev.cx &&
                last_real_input.cy == prev.cy;
  if (held_c && out.cx == 0 && out.cy == 0) {
    return last_real_input;
  }
  return out;
}

kn_input_t kn_neural_predictor_callback(
    void *predictor_ctx,
    int slot,
    int32_t frame,
    kn_input_t last_real_input) {
  return kn_neural_predictor_eval(
      (const kn_neural_predictor_t *)predictor_ctx,
      slot,
      frame,
      last_real_input);
}

static kn_neural_predictor_t *kn_active_neural_predictor = NULL;

int kn_neural_predictor_default_on(void) {
  return KN_NEURAL_PREDICTOR_DEFAULT_ON;
}

int32_t *kn_neural_predictor_buffer(void) {
  return kn_neural_upload_buf;
}

void kn_neural_predictor_set_active(kn_neural_predictor_t *pred) {
  kn_active_neural_predictor = pred;
}

void kn_neural_predictor_clear_active(const kn_neural_predictor_t *pred) {
  if (kn_active_neural_predictor == pred) {
    kn_active_neural_predictor = NULL;
  }
}

int kn_configure_neural_predictor_for(kn_neural_predictor_t *pred, int words) {
  if (!pred || words < 0) return 0;
  return kn_neural_predictor_load_weights(pred, kn_neural_upload_buf, (size_t)words) ? 1 : 0;
}

int kn_configure_neural_predictor(int words) {
  return kn_configure_neural_predictor_for(kn_active_neural_predictor, words);
}
