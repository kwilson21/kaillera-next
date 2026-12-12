#include "kn_rollback.h"
#include <limits.h>
#include <stdlib.h>
#include <string.h>

static const kn_input_t KN_NEUTRAL_INPUT = {0, 0, 0, 0, 0};

bool kn_inputs_equal(kn_input_t a, kn_input_t b) {
  return a.buttons == b.buttons && a.lx == b.lx && a.ly == b.ly && a.cx == b.cx && a.cy == b.cy;
}

kn_input_t kn_predict_input(const kn_rb_engine_t *eng, int slot, int32_t frame) {
  if (!eng || slot < 0 || slot >= KN_MAX_PLAYERS) return KN_NEUTRAL_INPUT;
  kn_input_t last = eng->last_real_input[slot];
  if (eng->predictor) {
    return eng->predictor(eng->predictor_ctx, slot, frame, last);
  }
  return last;
}

static void advance_contiguous(kn_rb_engine_t *eng, int slot) {
  while (true) {
    int32_t next = eng->highest_contiguous[slot] + 1;
    int idx = next % KN_INPUT_RING_SIZE;
    if (eng->input_frame_tag[slot][idx] == next) {
      eng->highest_contiguous[slot] = next;
    } else {
      break;
    }
  }
}

static int32_t compute_confirmed_frame(const kn_rb_engine_t *eng) {
  int32_t confirmed = INT32_MAX;
  for (int p = 0; p < eng->num_players; p += 1) {
    if (eng->sealed_at_frame[p] >= 0 && eng->highest_contiguous[p] >= eng->sealed_at_frame[p] - 1) {
      continue;
    }
    if (eng->highest_contiguous[p] < confirmed) {
      confirmed = eng->highest_contiguous[p];
    }
  }
  return confirmed == INT32_MAX ? eng->highest_contiguous[eng->local_slot] : confirmed;
}

static bool save_ring_slot(kn_rb_engine_t *eng, int32_t frame) {
  kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % KN_RING_SLOTS];
  uint8_t *rdram = eng->core.get_rdram_ptr(eng->core.ctx);
  if (!rdram || !slot->rdram_copy || !slot->cpu_copy) return false;

  /* Validate CPU capture into scratch buffer BEFORE overwriting slot or marking it valid. */
  uint32_t cpu_sz = eng->core.sync_read_cpu(eng->core.ctx, eng->scratch_cpu_buf, eng->cpu_max_size);
  if (cpu_sz == 0u || cpu_sz > eng->cpu_max_size) return false;

  memcpy(slot->rdram_copy, rdram, eng->rdram_size);
  memcpy(slot->cpu_copy, eng->scratch_cpu_buf, cpu_sz);
  slot->cpu_size = cpu_sz;
  eng->core.pack_hidden_state(eng->core.ctx, slot->hidden_words);
  if (eng->core.read_softfloat) {
    eng->core.read_softfloat(eng->core.ctx, &slot->softfloat_rounding_mode, &slot->softfloat_exception_flags);
  } else {
    slot->softfloat_rounding_mode = 0u;
    slot->softfloat_exception_flags = 0u;
  }
  if (eng->hle_size > 0 && slot->hle_copy && eng->core.hle_save_to) {
    eng->core.hle_save_to(eng->core.ctx, slot->hle_copy);
    slot->hle_size = eng->hle_size;
  } else {
    slot->hle_size = 0;
  }
  slot->frame = frame;
  return true;
}

static bool restore_ring_slot(kn_rb_engine_t *eng, int32_t frame) {
  const kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % KN_RING_SLOTS];
  if (slot->frame != frame || slot->cpu_size == 0u || slot->cpu_size > eng->cpu_max_size) return false;
  uint8_t *rdram = eng->core.get_rdram_ptr(eng->core.ctx);
  if (!rdram) return false;

  /* Restore CPU first so a failed write leaves live RDRAM/HLE/SoftFloat untouched. */
  if (eng->core.sync_write_cpu(eng->core.ctx, slot->cpu_copy, slot->cpu_size) != 0) return false;
  memcpy(rdram, slot->rdram_copy, eng->rdram_size);
  if (eng->core.post_rdram_restore) eng->core.post_rdram_restore(eng->core.ctx);
  eng->core.restore_hidden_state(eng->core.ctx, slot->hidden_words);
  if (eng->core.write_softfloat) {
    eng->core.write_softfloat(eng->core.ctx, slot->softfloat_rounding_mode, slot->softfloat_exception_flags);
  }
  if (slot->hle_size > 0 && slot->hle_copy && eng->core.hle_restore_from) {
    eng->core.hle_restore_from(eng->core.ctx, slot->hle_copy);
  }
  return true;
}

static bool kn_rb_init_internal(
    kn_rb_engine_t *eng, kn_core_vtbl_t core, uint32_t attempt_id, int local_slot, int num_players,
    int delay_frames, const char *rom_sha256, bool allow_raw_live_reads, bool streaming_host) {
  if (!eng || core.abi_version != KN_CORE_ABI_VERSION) return false;
  if (num_players < 1 || num_players > KN_MAX_PLAYERS) return false;
  if (local_slot < 0 || local_slot >= num_players) return false;
  if (num_players == 1 && delay_frames != KN_SOLO_DELAY) return false;
  if (num_players > 1) {
    int min_delay = streaming_host ? 0 : KN_MIN_DELAY;
    if (delay_frames < min_delay || delay_frames > KN_MAX_DELAY) return false;
  }

  memset(eng, 0, sizeof(*eng));
  eng->core = core;
  eng->attempt_id = attempt_id;
  eng->local_slot = local_slot;
  eng->num_players = num_players;
  eng->delay_frames = delay_frames;
  eng->streaming_host = streaming_host;
  eng->current_frame = 0;
  eng->pending_rollback_frame = -1;
  eng->edge_stall_max_ticks = KN_EDGE_STALL_MAX_TICKS;

  eng->rdram_size = core.get_rdram_size(core.ctx);
  eng->cpu_max_size = 512u * 1024u;
  eng->hle_size = core.hle_state_size ? core.hle_state_size(core.ctx) : 0u;
  if (eng->rdram_size == 0) return false;

  for (int i = 0; i < KN_RING_SLOTS; i += 1) {
    eng->ring[i].frame = -1;
    eng->ring[i].rdram_copy = (uint8_t *)calloc(1, eng->rdram_size);
    eng->ring[i].cpu_copy = (uint8_t *)calloc(1, eng->cpu_max_size);
    eng->ring[i].hle_copy = eng->hle_size > 0 ? (uint8_t *)calloc(1, eng->hle_size) : NULL;
    if (!eng->ring[i].rdram_copy || !eng->ring[i].cpu_copy || (eng->hle_size > 0 && !eng->ring[i].hle_copy)) {
      kn_rb_destroy(eng);
      return false;
    }
  }

  eng->scratch_cpu_buf = (uint8_t *)calloc(1, eng->cpu_max_size);
  if (!eng->scratch_cpu_buf) {
    kn_rb_destroy(eng);
    return false;
  }

  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    eng->last_real_frame[p] = -1;
    eng->highest_contiguous[p] = -1;
    eng->sealed_at_frame[p] = -1;
    for (int f = 0; f < KN_INPUT_RING_SIZE; f += 1) {
      eng->input_frame_tag[p][f] = -1;
    }
  }
  for (int f = 0; f < KN_INPUT_RING_SIZE; f += 1) {
    eng->applied_frame_tag[f] = -1;
    eng->applied_tag_frame[f] = -1;
  }

  /* Seed initial delay frames [0 .. delay_frames - 1] with neutral input. */
  for (int f = 0; f < delay_frames; f += 1) {
    for (int p = 0; p < num_players; p += 1) {
      eng->input_frame_tag[p][f % KN_INPUT_RING_SIZE] = f;
      eng->inputs[p][f % KN_INPUT_RING_SIZE] = KN_NEUTRAL_INPUT;
    }
  }
  for (int p = 0; p < num_players; p += 1) {
    advance_contiguous(eng, p);
  }

  /* D14: CopyColor/DepthToRDRAM OFF in netplay / ON in solo. */
  if (eng->core.set_fb_rdram_copy) {
    eng->core.set_fb_rdram_copy(eng->core.ctx, num_players == 1);
  }

  kn_neural_predictor_init(&eng->neural_predictor);
  kn_neural_predictor_set_active(&eng->neural_predictor);
  eng->predictor = kn_neural_predictor_callback;
  eng->predictor_ctx = &eng->neural_predictor;

  kn_page_hash_ring_init(&eng->page_hashes);
  kn_telemetry_init(&eng->telemetry, rom_sha256, attempt_id, allow_raw_live_reads);
  return save_ring_slot(eng, 0);
}

bool kn_rb_init(
    kn_rb_engine_t *eng, kn_core_vtbl_t core, uint32_t attempt_id, int local_slot,
    int num_players, int delay_frames, const char *rom_sha256, bool allow_raw_live_reads) {
  return kn_rb_init_internal(
      eng, core, attempt_id, local_slot, num_players, delay_frames, rom_sha256, allow_raw_live_reads, false);
}

bool kn_rb_init_streaming(
    kn_rb_engine_t *eng, kn_core_vtbl_t core, uint32_t attempt_id, int local_slot,
    int num_players, int delay_frames, const char *rom_sha256, bool allow_raw_live_reads) {
  return kn_rb_init_internal(
      eng, core, attempt_id, local_slot, num_players, delay_frames, rom_sha256, allow_raw_live_reads, true);
}

void kn_rb_destroy(kn_rb_engine_t *eng) {
  if (!eng) return;
  kn_neural_predictor_clear_active(&eng->neural_predictor);
  for (int i = 0; i < KN_RING_SLOTS; i += 1) {
    free(eng->ring[i].rdram_copy);
    free(eng->ring[i].cpu_copy);
    free(eng->ring[i].hle_copy);
    eng->ring[i].rdram_copy = NULL;
    eng->ring[i].cpu_copy = NULL;
    eng->ring[i].hle_copy = NULL;
    eng->ring[i].frame = -1;
  }
  free(eng->scratch_cpu_buf);
  eng->scratch_cpu_buf = NULL;
}

void kn_rb_set_predictor(kn_rb_engine_t *eng, kn_predictor_fn fn, void *ctx) {
  if (!eng) return;
  eng->predictor = fn;
  eng->predictor_ctx = ctx;
}

bool kn_rb_load_neural_weights(kn_rb_engine_t *eng, const int32_t *words, size_t word_count) {
  if (!eng) return false;
  return kn_neural_predictor_load_weights(&eng->neural_predictor, words, word_count);
}

void kn_rb_set_neural_enabled(kn_rb_engine_t *eng, bool enabled) {
  if (!eng) return;
  kn_neural_predictor_set_enabled(&eng->neural_predictor, enabled);
}

int kn_rb_feed_input(kn_rb_engine_t *eng, int slot, int32_t frame, kn_input_t input) {
  if (!eng || slot < 0 || slot >= eng->num_players || frame < 0) return 0;
  if (eng->sealed_at_frame[slot] >= 0 && frame >= eng->sealed_at_frame[slot]) return 0;
  if (frame <= eng->highest_contiguous[slot]) return 0;
  int idx = frame % KN_INPUT_RING_SIZE;
  if (eng->input_frame_tag[slot][idx] == frame) return 0;

  eng->input_frame_tag[slot][idx] = frame;
  eng->inputs[slot][idx] = input;
  /* Update predictor history strictly monotonically so out-of-order packets never regress it. */
  if (frame > eng->last_real_frame[slot]) {
    eng->last_real_frame[slot] = frame;
    eng->last_real_input[slot] = input;
    kn_neural_predictor_observe(&eng->neural_predictor, slot, frame, input);
  }
  advance_contiguous(eng, slot);

  if (frame < eng->current_frame && eng->applied_frame_tag[idx] == frame) {
    bool can_rollback = !eng->streaming_host || frame >= eng->current_frame - (KN_RING_SLOTS - 1);
    if (can_rollback && !kn_inputs_equal(eng->applied_inputs[slot][idx], input)) {
      eng->mispredict_count += 1;
      if (eng->pending_rollback_frame < 0 || frame < eng->pending_rollback_frame) {
        eng->pending_rollback_frame = frame;
      }
      return 1;
    }
  }
  return 0;
}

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
    uint8_t softfloat_exception_flags) {
  if (!eng || !rdram_bytes || rdram_size != eng->rdram_size || snapshot_frame < 0) return false;
  if (!cpu_bytes || cpu_size == 0u || cpu_size > eng->cpu_max_size || !hidden_words) return false;
  if (snapshot_frame > 0 && (tag_count == 0 || !tag_frames || !tag_values)) return false;
  if (tag_count > 0 && (!tag_frames || !tag_values)) return false;
  /* Strictly require HLE length to match the core's expected HLE size (prevents OOB reads). */
  if (hle_size != eng->hle_size) return false;
  if (hle_size > 0u && !hle_bytes) return false;

  uint8_t *rdram = eng->core.get_rdram_ptr(eng->core.ctx);
  if (!rdram) return false;

  /* Apply CPU restore FIRST: if rejected, live RDRAM/HLE/hidden/engine state remain untouched. */
  if (eng->core.sync_write_cpu(eng->core.ctx, cpu_bytes, cpu_size) != 0) return false;

  memcpy(rdram, rdram_bytes, rdram_size);
  if (eng->core.post_rdram_restore) eng->core.post_rdram_restore(eng->core.ctx);
  eng->core.restore_hidden_state(eng->core.ctx, hidden_words);
  if (eng->core.write_softfloat) {
    eng->core.write_softfloat(eng->core.ctx, softfloat_rounding_mode, softfloat_exception_flags);
  }
  if (hle_size > 0u && eng->core.hle_restore_from) {
    eng->core.hle_restore_from(eng->core.ctx, hle_bytes);
  }

  /* Clear ALL pre-admission ring slots, input history, predictor state, and applied tags. */
  kn_neural_predictor_reset_history(&eng->neural_predictor);
  for (int i = 0; i < KN_RING_SLOTS; i += 1) eng->ring[i].frame = -1;
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    eng->last_real_input[p] = KN_NEUTRAL_INPUT;
    eng->last_real_frame[p] = -1;
    eng->highest_contiguous[p] = snapshot_frame - 1;
    eng->sealed_at_frame[p] = -1;
    for (int f = 0; f < KN_INPUT_RING_SIZE; f += 1) {
      eng->input_frame_tag[p][f] = -1;
      eng->inputs[p][f] = KN_NEUTRAL_INPUT;
    }
  }
  for (int f = 0; f < KN_INPUT_RING_SIZE; f += 1) {
    eng->applied_frame_tag[f] = -1;
    eng->applied_tag_frame[f] = -1;
  }
  for (size_t i = 0; i < tag_count; i += 1) {
    int32_t f = tag_frames[i];
    if (f < 0) continue;
    int idx = f % KN_INPUT_RING_SIZE;
    eng->applied_tag_frame[idx] = f;
    eng->applied_tag_value[idx] = tag_values[i];
  }

  eng->current_frame = snapshot_frame;
  eng->pending_rollback_frame = -1;
  eng->edge_stall_ticks = 0u;
  return save_ring_slot(eng, snapshot_frame);
}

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
    size_t tag_count) {
  return kn_rb_admission_install_sf(
      eng, snapshot_frame, rdram_bytes, rdram_size, cpu_bytes, cpu_size,
      hidden_words, hle_bytes, hle_size, tag_frames, tag_values, tag_count, 0u, 0u);
}

static bool step_one(kn_rb_engine_t *eng, int32_t frame, bool headless) {
  int idx = frame % KN_INPUT_RING_SIZE;
  eng->applied_frame_tag[idx] = frame;
  eng->applied_tag_frame[idx] = frame;
  eng->applied_tag_value[idx] = frame - eng->delay_frames;

  for (int p = 0; p < eng->num_players; p += 1) {
    kn_input_t inp;
    if (eng->sealed_at_frame[p] >= 0 && frame >= eng->sealed_at_frame[p]) {
      inp = KN_NEUTRAL_INPUT;
    } else if (eng->input_frame_tag[p][idx] == frame) {
      inp = eng->inputs[p][idx];
    } else {
      inp = kn_predict_input(eng, p, frame);
    }
    eng->applied_inputs[p][idx] = inp;
    eng->core.write_input(eng->core.ctx, p, inp);
  }

  if (eng->core.set_headless) eng->core.set_headless(eng->core.ctx, headless);
  if (eng->core.step_frame(eng->core.ctx, headless) != 0) return false;

  uint8_t *rdram = eng->core.get_rdram_ptr(eng->core.ctx);
  kn_telemetry_sample_frame(&eng->telemetry, frame + 1, rdram, eng->rdram_size);
  return save_ring_slot(eng, frame + 1);
}

int kn_rb_step(kn_rb_engine_t *eng, kn_input_t local_input) {
  if (!eng) return -1;
  int32_t input_frame = eng->current_frame + eng->delay_frames;
  int in_idx = input_frame % KN_INPUT_RING_SIZE;
  if (eng->input_frame_tag[eng->local_slot][in_idx] != input_frame) {
    eng->input_frame_tag[eng->local_slot][in_idx] = input_frame;
    eng->inputs[eng->local_slot][in_idx] = local_input;
    if (input_frame > eng->last_real_frame[eng->local_slot]) {
      eng->last_real_frame[eng->local_slot] = input_frame;
      eng->last_real_input[eng->local_slot] = local_input;
      kn_neural_predictor_observe(&eng->neural_predictor, eng->local_slot, input_frame, local_input);
    }
    advance_contiguous(eng, eng->local_slot);
  }

  /* 1. Execute pending rollback headlessly (D12/D13: skip presentation & SAB audio writes). */
  if (eng->pending_rollback_frame >= 0 && eng->pending_rollback_frame < eng->current_frame) {
    int32_t start = eng->pending_rollback_frame;
    eng->pending_rollback_frame = -1;
    if (!restore_ring_slot(eng, start)) return -2;

    uint32_t depth = (uint32_t)(eng->current_frame - start);
    eng->rollback_count += 1;
    eng->replay_frames += depth;
    if (depth > eng->max_rollback_depth) eng->max_rollback_depth = depth;

    for (int32_t f = start; f < eng->current_frame; f += 1) {
      if (!step_one(eng, f, true)) return -3;
    }
  }

  /* 2. Enforce 7-frame rollback edge stall with bounded recovery deadline before overwriting ring. */
  if (eng->num_players > 1 && !eng->streaming_host) {
    int32_t confirmed = compute_confirmed_frame(eng);
    if (eng->current_frame - confirmed > KN_EDGE_STALL_DEPTH) {
      eng->edge_stall_ticks += 1u;
      if (eng->edge_stall_ticks >= eng->edge_stall_max_ticks) {
        return KN_RB_STALLED_TIMEOUT;
      }
      return KN_RB_STALLED_EDGE;
    }
  }

  /* 3. Step current frame forward with presentation + SAB audio writes active. */
  eng->edge_stall_ticks = 0u;
  if (!step_one(eng, eng->current_frame, false)) return -4;
  eng->current_frame += 1;
  return eng->current_frame;
}

const kn_page_checkpoint_t *kn_rb_sample_confirmed_hash(kn_rb_engine_t *eng, int32_t confirmed_frame) {
  if (!eng || confirmed_frame < 0) return NULL;
  const kn_ring_slot_t *slot = &eng->ring[(uint32_t)confirmed_frame % KN_RING_SLOTS];
  if (slot->frame != confirmed_frame) return NULL;
  return kn_page_hash_sample(
      &eng->page_hashes, confirmed_frame, slot->rdram_copy, eng->rdram_size, slot->cpu_copy, slot->cpu_size);
}

bool kn_rb_seek_ring_frame(kn_rb_engine_t *eng, int32_t target_frame) {
  if (!eng || target_frame < 0) return false;
  if (!restore_ring_slot(eng, target_frame)) return false;
  eng->current_frame = target_frame;
  eng->pending_rollback_frame = -1;
  return true;
}

bool kn_rb_get_applied_tag(const kn_rb_engine_t *eng, int32_t frame, int32_t *out_tag) {
  if (!eng || !out_tag || frame < 0) return false;
  int idx = frame % KN_INPUT_RING_SIZE;
  if (eng->applied_tag_frame[idx] != frame) return false;
  *out_tag = eng->applied_tag_value[idx];
  return true;
}

static void recompute_slot_history(kn_rb_engine_t *eng, int slot, int32_t seal_frame) {
  int32_t best_f = -1, prev_f = -1;
  kn_input_t best_in = KN_NEUTRAL_INPUT, prev_in = KN_NEUTRAL_INPUT;
  for (int i = 0; i < KN_INPUT_RING_SIZE; i += 1) {
    int32_t f = eng->input_frame_tag[slot][i];
    if (f < 0 || f >= seal_frame) continue;
    if (f > best_f) {
      prev_f = best_f;
      prev_in = best_in;
      best_f = f;
      best_in = eng->inputs[slot][i];
    } else if (f > prev_f) {
      prev_f = f;
      prev_in = eng->inputs[slot][i];
    }
  }
  eng->last_real_frame[slot] = best_f;
  eng->last_real_input[slot] = best_in;
  eng->neural_predictor.prev_frame[slot] = -1;
  eng->neural_predictor.last_frame[slot] = -1;
  eng->neural_predictor.prev_input[slot] = KN_NEUTRAL_INPUT;
  eng->neural_predictor.last_input[slot] = KN_NEUTRAL_INPUT;
  if (prev_f >= 0) kn_neural_predictor_observe(&eng->neural_predictor, slot, prev_f, prev_in);
  if (best_f >= 0) kn_neural_predictor_observe(&eng->neural_predictor, slot, best_f, best_in);
}

bool kn_rb_seal_slot(kn_rb_engine_t *eng, int slot, int32_t seal_frame) {
  if (!eng || slot < 0 || slot >= eng->num_players || seal_frame < 0) return false;
  if (eng->sealed_at_frame[slot] >= 0) return eng->sealed_at_frame[slot] == seal_frame;

  eng->sealed_at_frame[slot] = seal_frame;
  for (int i = 0; i < KN_INPUT_RING_SIZE; i += 1) {
    if (eng->input_frame_tag[slot][i] >= seal_frame) {
      eng->input_frame_tag[slot][i] = -1;
      eng->inputs[slot][i] = KN_NEUTRAL_INPUT;
    }
  }
  if (eng->last_real_frame[slot] >= seal_frame || eng->neural_predictor.last_frame[slot] >= seal_frame) {
    recompute_slot_history(eng, slot, seal_frame);
  }
  if (eng->highest_contiguous[slot] >= seal_frame) eng->highest_contiguous[slot] = seal_frame - 1;
  int32_t min_f = eng->streaming_host ? eng->current_frame - (KN_RING_SLOTS - 1) : 0;
  for (int32_t f = seal_frame > min_f ? seal_frame : min_f; f < eng->current_frame; f += 1) {
    int idx = f % KN_INPUT_RING_SIZE;
    if (eng->applied_frame_tag[idx] == f &&
        !kn_inputs_equal(eng->applied_inputs[slot][idx], KN_NEUTRAL_INPUT)) {
      eng->mispredict_count += 1;
      if (eng->pending_rollback_frame < 0 || f < eng->pending_rollback_frame) {
        eng->pending_rollback_frame = f;
      }
      break;
    }
  }
  return true;
}
