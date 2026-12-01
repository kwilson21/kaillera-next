#ifndef KN_NEURAL_PREDICTION_H
#define KN_NEURAL_PREDICTION_H

#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include "kn_prediction_policy.h"

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

#ifndef KN_NEURAL_EXPORT
#ifdef __EMSCRIPTEN__
#define KN_NEURAL_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define KN_NEURAL_EXPORT
#endif
#endif

#define KN_NEURAL_FEATURES 22
#define KN_NEURAL_HIDDEN 12
#define KN_NEURAL_WORDS (KN_NEURAL_HIDDEN * (KN_NEURAL_FEATURES + 1) + KN_POLICY_ACTIONS * (KN_NEURAL_HIDDEN + 1))
#define KN_NEURAL_SCORE_MARGIN 1311

enum {
    KN_NEURAL_GUARD_RING = 16,
    KN_NEURAL_GUARD_MIN_SUPPORT = 24,
    KN_NEURAL_GUARD_DECAY_AT = 128
};

typedef struct {
    int tag;
    int baseline[KN_POLICY_WORDS];
    int candidate[KN_POLICY_WORDS];
} kn_neural_sample;

typedef struct {
    kn_neural_sample pending[KN_NEURAL_GUARD_RING];
    int support;
    int advantage;
} kn_neural_history;

/* Padding lets the SIMD and scalar paths use the same exact integer model. */
static struct {
    int16_t hidden_weights[KN_NEURAL_HIDDEN][24];
    int32_t hidden_bias[KN_NEURAL_HIDDEN];
    int16_t action_weights[KN_POLICY_ACTIONS][16];
    int32_t action_bias[KN_POLICY_ACTIONS];
} kn_neural;
static int32_t kn_neural_upload[KN_NEURAL_WORDS];
static bool kn_neural_enabled;

KN_NEURAL_EXPORT
int32_t *kn_neural_predictor_buffer(void) {
    return kn_neural_upload;
}

KN_NEURAL_EXPORT
int kn_configure_neural_predictor(int words) {
    kn_neural_enabled = false;
    if (words != KN_NEURAL_WORDS) return 0;
    const int32_t *coef = kn_neural_upload;
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        for (int j = 0; j < KN_NEURAL_FEATURES; ++j) {
            if (*coef < INT16_MIN || *coef > INT16_MAX) return 0;
            kn_neural.hidden_weights[h][j] = (int16_t)*coef++;
        }
        for (int j = KN_NEURAL_FEATURES; j < 24; ++j) {
            kn_neural.hidden_weights[h][j] = 0;
        }
    }
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        if (*coef < -(1 << 20) || *coef > (1 << 20)) return 0;
        kn_neural.hidden_bias[h] = *coef++;
    }
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
            if (*coef < INT16_MIN || *coef > INT16_MAX) return 0;
            kn_neural.action_weights[a][h] = (int16_t)*coef++;
        }
        for (int h = KN_NEURAL_HIDDEN; h < 16; ++h) {
            kn_neural.action_weights[a][h] = 0;
        }
    }
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        if (*coef < -(1 << 20) || *coef > (1 << 20)) return 0;
        kn_neural.action_bias[a] = *coef++;
    }
    kn_neural_enabled = true;
    return 1;
}

static inline int kn_neural_bound(int value, int min, int max) {
    return value < min ? min : value > max ? max : value;
}

static inline int kn_neural_words_same(const int *a, const int *b) {
    return a[0] == b[0] && a[1] == b[1] && a[2] == b[2] && a[3] == b[3] && a[4] == b[4];
}

static inline int kn_neural_dot(const int16_t *values, const int16_t *weights, int size) {
#ifdef __wasm_simd128__
    v128_t sum = wasm_i32x4_dot_i16x8(wasm_v128_load(values), wasm_v128_load(weights));
    for (int i = 8; i < size; i += 8) {
        sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(wasm_v128_load(values + i), wasm_v128_load(weights + i)));
    }
    return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
           wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
#else
    int sum = 0;
    for (int i = 0; i < size; ++i) sum += values[i] * weights[i];
    return sum;
#endif
}

static inline void kn_neural_extract_features(int age, int gap, const int *last, const int *previous,
                                              const int *prediction, int16_t features[24]) {
    memset(features, 0, sizeof(int16_t) * 24);
    features[0] = (int16_t)(kn_neural_bound(age, 0, 8) * 8);
    features[1] = (int16_t)(kn_neural_bound(gap, 0, 8) * 8);
    features[2] = last[0] != 0 ? 64 : 0;
    features[3] = last[0] == previous[0] ? 64 : 0;
    for (int i = 0; i < 4; ++i) {
        features[4 + i] = (int16_t)kn_neural_bound(last[i + 1], -64, 64);
        features[8 + i] = (int16_t)kn_neural_bound(last[i + 1] - previous[i + 1], -64, 64);
        features[12 + i] = (int16_t)kn_neural_bound(prediction[i + 1] - last[i + 1], -64, 64);
        features[16 + i] = features[4 + i] < 0 ? (int16_t)(-features[4 + i]) : features[4 + i];
    }
    features[20] = (int16_t)kn_neural_bound(
        kn_policy_magnitude(last[1], last[2]) - kn_policy_magnitude(previous[1], previous[2]), -64, 64);
    features[21] = (int16_t)kn_neural_bound(
        kn_policy_magnitude(last[3], last[4]) - kn_policy_magnitude(previous[3], previous[4]), -64, 64);
}

static void kn_neural_predict(kn_neural_history *history, int tag, int age, int gap,
                              const int *last, const int *previous, int *prediction) {
    if (history && tag > 0) {
        history->pending[tag % KN_NEURAL_GUARD_RING].tag = 0;
    }

    int16_t features[24];
    int16_t hidden[16] = {0};
    kn_neural_extract_features(age, gap, last, previous, prediction, features);

    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        int activation = kn_neural.hidden_bias[h] + kn_neural_dot(features, kn_neural.hidden_weights[h], 24);
        hidden[h] = (int16_t)kn_neural_bound((activation + 128) / 256, 0, 512);
    }

    int baseline_score = kn_neural.action_bias[0] + kn_neural_dot(hidden, kn_neural.action_weights[0], 16);
    int best = 0;
    int best_score = baseline_score;
    for (int action = 1; action < KN_POLICY_ACTIONS; ++action) {
        int score = kn_neural.action_bias[action] + kn_neural_dot(hidden, kn_neural.action_weights[action], 16);
        if (score > best_score) {
            best = action;
            best_score = score;
        }
    }
    if (best_score - baseline_score < KN_NEURAL_SCORE_MARGIN) return;

    int result[KN_POLICY_WORDS];
    kn_policy_apply(best, last, prediction, result);
    /* Preserve a held C-stick direction when the model would center it. */
    if ((last[3] || last[4]) && last[3] == previous[3] && last[4] == previous[4] && !result[3] && !result[4]) return;
    if (kn_neural_words_same(prediction, result)) return;

    if (history && tag > 0) {
        kn_neural_sample *sample = &history->pending[tag % KN_NEURAL_GUARD_RING];
        sample->tag = tag;
        memcpy(sample->baseline, prediction, sizeof(result));
        memcpy(sample->candidate, result, sizeof(result));
        /* Self-healing guard: if local match evidence shows net harm, abstain to stock
         * while continuing to shadow-observe so recovery is automatic if play changes. */
        if (history->support >= KN_NEURAL_GUARD_MIN_SUPPORT && history->advantage < 0) return;
    }

    memcpy(prediction, result, sizeof(result));
}

static void kn_neural_observe(kn_neural_history *history, int tag, int cost, const int *actual) {
    if (!history || tag <= 0) return;
    kn_neural_sample *sample = &history->pending[tag % KN_NEURAL_GUARD_RING];
    if (sample->tag != tag) return;
    sample->tag = 0;
    if (history->support >= KN_NEURAL_GUARD_DECAY_AT) {
        history->support /= 2;
        history->advantage /= 2;
    }
    ++history->support;
    history->advantage += cost * (kn_neural_words_same(sample->candidate, actual)
                                  - kn_neural_words_same(sample->baseline, actual));
}
#endif
