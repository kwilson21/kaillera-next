#ifndef KN_NEURAL_PREDICTOR_H
#define KN_NEURAL_PREDICTOR_H

#include "kn_core_abi.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Deterministic fixed-point integer MLP input predictor (ADR v3.1 D15).
 *
 * - Default ON (`enabled == true` immediately after `kn_neural_predictor_init`).
 * - Pure integer arithmetic (zero FP / SoftFloat-safe / cross-arch bit-identical).
 * - When valid 692-word weights are loaded, evaluates the 22 -> 12 -> 32 action MLP.
 * - When no weights are loaded (or when disabled), deterministically repeats `last_real_input`.
 */
typedef struct {
  bool enabled;
  bool weights_loaded;
  int16_t hidden_weights[KN_NEURAL_HIDDEN][24];
  int32_t hidden_bias[KN_NEURAL_HIDDEN];
  int16_t action_weights[KN_NEURAL_ACTIONS][16];
  int32_t action_bias[KN_NEURAL_ACTIONS];
  kn_input_t prev_input[KN_MAX_PLAYERS];
  int32_t prev_frame[KN_MAX_PLAYERS];
  kn_input_t last_input[KN_MAX_PLAYERS];
  int32_t last_frame[KN_MAX_PLAYERS];
  int32_t btn_hold[KN_MAX_PLAYERS];
  int32_t stick_hold[KN_MAX_PLAYERS];
  int32_t cstick_hold[KN_MAX_PLAYERS];
  int32_t stick_rail[KN_MAX_PLAYERS];
  int32_t btn_mean_q4[KN_MAX_PLAYERS];
  int32_t btn_mean_n[KN_MAX_PLAYERS];
} kn_neural_predictor_t;

/** Initialize predictor with neural prediction ON by default (`C-PREDICTOR-DEFAULT-ON`). */
void kn_neural_predictor_init(kn_neural_predictor_t *pred);

/** Clear per-slot input history for a single slot (e.g. on seal) while preserving weights and other slots. */
void kn_neural_predictor_reset_slot(kn_neural_predictor_t *pred, int slot);

/** Clear per-slot input history (e.g. on admission install) while preserving enabled state and weights. */
void kn_neural_predictor_reset_history(kn_neural_predictor_t *pred);

/** Toggle neural predictor on/off at runtime (when off, deterministically repeats last_real_input). */
void kn_neural_predictor_set_enabled(kn_neural_predictor_t *pred, bool enabled);

/** Query whether neural prediction is enabled (true by default). */
bool kn_neural_predictor_is_enabled(const kn_neural_predictor_t *pred);

/** Query whether validated MLP weights are currently loaded. */
bool kn_neural_predictor_has_weights(const kn_neural_predictor_t *pred);

/**
 * Validate and load fixed-point MLP weights (`word_count == KN_NEURAL_WEIGHT_WORDS` == 692).
 * Fails closed on wrong count or out-of-range parameters (clears `weights_loaded` and returns false).
 */
bool kn_neural_predictor_load_weights(
    kn_neural_predictor_t *pred,
    const int32_t *words,
    size_t word_count);

/** Record a real received input monotonically per slot for delta/velocity features. */
void kn_neural_predictor_observe(
    kn_neural_predictor_t *pred,
    int slot,
    int32_t frame,
    kn_input_t input);

/**
 * Pure deterministic prediction for `(slot, frame)` given `last_real_input`.
 * Used behind `kn_predict_input()`.
 */
kn_input_t kn_neural_predictor_eval(
    const kn_neural_predictor_t *pred,
    int slot,
    int32_t frame,
    kn_input_t last_real_input);

/** `kn_predictor_fn`-compatible adapter wired as the default predictor in `kn_rb_init()`. */
kn_input_t kn_neural_predictor_callback(
    void *predictor_ctx,
    int slot,
    int32_t frame,
    kn_input_t last_real_input);

/** WASM/host convenience query confirming default-ON compile/ABI state (returns 1). */
int kn_neural_predictor_default_on(void);

/** Shared upload staging buffer for WASM weight configuration (692 int32 words). */
int32_t *kn_neural_predictor_buffer(void);

/** Bind the active predictor used by the 1-arg WASM ABI `_kn_configure_neural_predictor(words)`. */
void kn_neural_predictor_set_active(kn_neural_predictor_t *pred);

/** Clear active predictor binding if it matches `pred` (called on engine destroy). */
void kn_neural_predictor_clear_active(const kn_neural_predictor_t *pred);

/** Validate staged upload buffer into an explicit predictor instance (returns 1 on success, 0 on reject). */
int kn_configure_neural_predictor_for(kn_neural_predictor_t *pred, int words);

/** 1-argument WASM ABI matching `web/src/play/input-predictor.ts` (`_kn_configure_neural_predictor(692)`). */
int kn_configure_neural_predictor(int words);

#ifdef __cplusplus
}
#endif

#endif /* KN_NEURAL_PREDICTOR_H */
