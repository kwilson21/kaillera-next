#ifndef KN_V2_ROLLBACK_H
#define KN_V2_ROLLBACK_H

#include "kn_core_abi.h"
#include "kn_neural_predictor.h"
#include "kn_page_hash.h"
#include "kn_telemetry_watch.h"
#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Optional neural/heuristic predictor callback (D15: neural predictor ON by default). */
typedef kn_input_t (*kn_predictor_fn)(
    void *predictor_ctx,
    int slot,
    int32_t frame,
    kn_input_t last_real_input);

typedef struct {
  int32_t frame;
  uint8_t *rdram_copy;
  uint8_t *cpu_copy;
  uint32_t cpu_size;
  uint32_t hidden_words[KN_HIDDEN_STATE_WORDS];
  uint8_t *hle_copy;
  uint32_t hle_size;
  uint8_t softfloat_rounding_mode;
  uint8_t softfloat_exception_flags;
} kn_ring_slot_t;

typedef struct {
  kn_core_vtbl_t core;
  uint32_t attempt_id;
  int local_slot;
  int num_players;
  int delay_frames; /* Fixed per attempt (D13/D18): 0 solo/streaming, 1..12 rollback */
  bool streaming_host;
  int32_t current_frame;
  int32_t pending_rollback_frame;

  uint32_t rdram_size;
  uint32_t cpu_max_size;
  uint32_t hle_size;

  kn_ring_slot_t ring[KN_RING_SLOTS];

  /* Frame-tagged input & applied history rings (256 frames = ~4.2s @ 60 Hz). */
  int32_t input_frame_tag[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
  kn_input_t inputs[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
  kn_input_t last_real_input[KN_MAX_PLAYERS];
  int32_t last_real_frame[KN_MAX_PLAYERS];
  int32_t highest_contiguous[KN_MAX_PLAYERS];
  int32_t sealed_at_frame[KN_MAX_PLAYERS];
  uint32_t edge_stall_ticks;
  uint32_t edge_stall_max_ticks;

  int32_t applied_frame_tag[KN_INPUT_RING_SIZE];
  kn_input_t applied_inputs[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
  int32_t applied_tag_frame[KN_INPUT_RING_SIZE];
  int32_t applied_tag_value[KN_INPUT_RING_SIZE];

  /* Pluggable predictor (defaults ON to built-in fixed-point neural predictor, D15). */
  kn_neural_predictor_t neural_predictor;
  kn_predictor_fn predictor;
  void *predictor_ctx;

  /* Confirmed-frame 4 KiB page-hash ring (40 KiB) + confirmed-history RAM telemetry. */
  kn_page_hash_ring_t page_hashes;
  kn_telemetry_bridge_t telemetry;
  uint8_t *scratch_cpu_buf;

  /* Counters */
  uint32_t rollback_count;
  uint32_t replay_frames;
  uint32_t max_rollback_depth;
  uint32_t mispredict_count;
} kn_rb_engine_t;

bool kn_rb_init(
    kn_rb_engine_t *eng,
    kn_core_vtbl_t core,
    uint32_t attempt_id,
    int local_slot,
    int num_players,
    int delay_frames,
    const char *rom_sha256,
    bool allow_raw_live_reads);

/**
 * Explicit streaming-host initialization (Issue 661): permits zero input delay
 * (`delay_frames == 0`) with `num_players > 1`, while `kn_rb_init` strictly
 * rejects `num_players > 1 && delay_frames == 0` for ordinary rollback.
 */
bool kn_rb_init_streaming(
    kn_rb_engine_t *eng,
    kn_core_vtbl_t core,
    uint32_t attempt_id,
    int local_slot,
    int num_players,
    int delay_frames,
    const char *rom_sha256,
    bool allow_raw_live_reads);

void kn_rb_destroy(kn_rb_engine_t *eng);

void kn_rb_set_predictor(kn_rb_engine_t *eng, kn_predictor_fn fn, void *ctx);

/** Load 692-word fixed-point weights into the default-ON neural predictor (D15). */
bool kn_rb_load_neural_weights(kn_rb_engine_t *eng, const int32_t *words, size_t word_count);

/** Toggle the default-ON neural predictor (when disabled, falls back to repeat-last-input). */
void kn_rb_set_neural_enabled(kn_rb_engine_t *eng, bool enabled);

/** Exact-match stick + button comparison (zero stick tolerance, D18). */
bool kn_inputs_equal(kn_input_t a, kn_input_t b);

/** Predict missing remote input via kn_predict_input() hook (D15). */
kn_input_t kn_predict_input(const kn_rb_engine_t *eng, int slot, int32_t frame);

/**
 * Feed real remote input for `(slot, frame)`.
 * Returns 1 if an exact-match misprediction occurred and rollback was scheduled, 0 otherwise.
 */
int kn_rb_feed_input(kn_rb_engine_t *eng, int slot, int32_t frame, kn_input_t input);

/**
 * Apply RoomDO-authoritative sealFrame for a departed slot:
 * purges out-of-order inputs >= seal_frame, forces neutral >= seal_frame,
 * preserves pre-seal holes < seal_frame, and schedules rollback if needed.
 */
bool kn_rb_seal_slot(kn_rb_engine_t *eng, int slot, int32_t seal_frame);

/**
 * D18 Unified Admission Install: restores confirmed snapshot `(frame H)` + seeds
 * `applied_tag_frame` history strictly before resuming live stepping, including SoftFloat state.
 */
bool kn_rb_admission_install_sf(
    kn_rb_engine_t *eng,
    int32_t snapshot_frame,
    const uint8_t *rdram_bytes,
    uint32_t rdram_size,
    const uint8_t *cpu_bytes,
    uint32_t cpu_size,
    const uint32_t hidden_words[KN_HIDDEN_STATE_WORDS],
    const uint8_t *hle_bytes,
    uint32_t hle_size,
    const int32_t *tag_frames,
    const int32_t *tag_values,
    size_t tag_count,
    uint8_t softfloat_rounding_mode,
    uint8_t softfloat_exception_flags);

bool kn_rb_admission_install(
    kn_rb_engine_t *eng,
    int32_t snapshot_frame,
    const uint8_t *rdram_bytes,
    uint32_t rdram_size,
    const uint8_t *cpu_bytes,
    uint32_t cpu_size,
    const uint32_t hidden_words[KN_HIDDEN_STATE_WORDS],
    const uint8_t *hle_bytes,
    uint32_t hle_size,
    const int32_t *tag_frames,
    const int32_t *tag_values,
    size_t tag_count);

/**
 * Versioned binary snapshot export ('KNSS' v1, implemented in kn_snapshot.c).
 * Targets eng->current_frame if target_frame < 0.
 * If out_buf == NULL || max_size == 0u, returns the exact required byte size without writing.
 */
uint32_t kn_rb_export_snapshot(
    const kn_rb_engine_t *eng,
    int32_t target_frame,
    uint8_t *out_buf,
    uint32_t max_size);

/**
 * Atomically validate and install a 'KNSS' v1 binary snapshot via kn_rb_admission_install_sf.
 * Rejects truncated, corrupted, or mismatched bundles leaving live state untouched.
 */
bool kn_rb_install_snapshot(kn_rb_engine_t *eng, const uint8_t *buf, uint32_t size);

/**
 * Mid-match paused resync install: installs snapshot, preserves active slot seals
 * (`sealed_at_frame`), re-seeds neutral delay window `[snapshot_frame .. +delay_frames - 1]`,
 * and resets page-hash checkpoints without resetting monotonic rollback stats.
 */
bool kn_rb_install_resync_snapshot(kn_rb_engine_t *eng, const uint8_t *buf, uint32_t size);

/** Step 1 forward frame (replaying any pending rollback headlessly first). */
int kn_rb_step(kn_rb_engine_t *eng, kn_input_t local_input);

/** Sample confirmed frame into the 5-checkpoint 4 KiB page-hash ring (D14/G9). */
const kn_page_checkpoint_t *kn_rb_sample_confirmed_hash(kn_rb_engine_t *eng, int32_t confirmed_frame);

/** /demo.html seek-to-frame lab helper: restores a saved ring slot if present. */
bool kn_rb_seek_ring_frame(kn_rb_engine_t *eng, int32_t target_frame);

/** Query seeded applied_tag_frame for verification & admission continuity. */
bool kn_rb_get_applied_tag(const kn_rb_engine_t *eng, int32_t frame, int32_t *out_tag);

#ifdef __cplusplus
}
#endif

#endif /* KN_V2_ROLLBACK_H */
