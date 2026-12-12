/**
 * core/kn_wasm_bridge.c — Flat-scalar WASM bridge for kn_rollback + kn_host (ADR v3.1 D13, D14).
 *
 * Avoids passing C structs by value across the JS<->WASM boundary so Web Workers
 * can directly drive the 12-slot full-copy split-RDRAM rollback engine and sample
 * confirmed/full RDRAM hashes without manual struct layout marshalling.
 */
#include "kn_core_abi.h"
#include "kn_rollback.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>

extern kn_core_vtbl_t *kn_host_get_default_vtbl(void);
extern int16_t kn_audio_buffer[48000 * 2];
extern int kn_audio_sample_count;
extern int kn_audio_rate;

#ifndef KN_NULL_VIDEO_HOST
#define KN_NULL_VIDEO_HOST 0
#endif
int kn_null_video_mode = KN_NULL_VIDEO_HOST;

static kn_rb_engine_t *g_rb_eng = NULL;
static bool g_rb_active = false;

static int host_rb_init_impl(
    uint32_t attempt_id, int local_slot, int num_players, int delay_frames, bool streaming_host) {
  if (g_rb_active && g_rb_eng != NULL) {
    kn_rb_destroy(g_rb_eng);
    g_rb_active = false;
  }
  if (g_rb_eng == NULL) {
    g_rb_eng = (kn_rb_engine_t *)calloc(1, sizeof(kn_rb_engine_t));
    if (g_rb_eng == NULL) return -1;
  }
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL) return -2;
  bool ok = streaming_host
                ? kn_rb_init_streaming(g_rb_eng, *vtbl, attempt_id, local_slot, num_players, delay_frames, NULL, false)
                : kn_rb_init(g_rb_eng, *vtbl, attempt_id, local_slot, num_players, delay_frames, NULL, false);
  if (!ok) return -3;
  g_rb_active = true;
  return 0;
}

int kn_host_rb_init(uint32_t attempt_id, int local_slot, int num_players, int delay_frames) {
  return host_rb_init_impl(attempt_id, local_slot, num_players, delay_frames, false);
}

int kn_host_rb_init_streaming(uint32_t attempt_id, int local_slot, int num_players) {
  return host_rb_init_impl(attempt_id, local_slot, num_players, 0, true);
}

int kn_host_rb_feed(int slot, int32_t frame, int buttons, int lx, int ly, int cx, int cy) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  kn_input_t in;
  in.buttons = (uint16_t)(buttons & 0xffff);
  in.lx = (int8_t)lx;
  in.ly = (int8_t)ly;
  in.cx = (int8_t)cx;
  in.cy = (int8_t)cy;
  return kn_rb_feed_input(g_rb_eng, slot, frame, in);
}

int kn_host_rb_seal(int slot, int32_t seal_frame) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  return kn_rb_seal_slot(g_rb_eng, slot, seal_frame) ? 0 : -2;
}

int kn_host_rb_set_neural_enabled(int enabled) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  kn_rb_set_neural_enabled(g_rb_eng, enabled != 0);
  return 0;
}

int32_t kn_host_rb_get_highest_contiguous(int slot) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  if (slot < 0 || slot >= g_rb_eng->num_players) return -1;
  return g_rb_eng->highest_contiguous[slot];
}

int kn_host_rb_step(int buttons, int lx, int ly, int cx, int cy) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  kn_input_t in;
  in.buttons = (uint16_t)(buttons & 0xffff);
  in.lx = (int8_t)lx;
  in.ly = (int8_t)ly;
  in.cx = (int8_t)cx;
  in.cy = (int8_t)cy;
  return kn_rb_step(g_rb_eng, in);
}

uint32_t kn_host_rb_get_rollbacks(void) {
  return (g_rb_active && g_rb_eng != NULL) ? g_rb_eng->rollback_count : 0u;
}

uint32_t kn_host_rb_get_replay_frames(void) {
  return (g_rb_active && g_rb_eng != NULL) ? g_rb_eng->replay_frames : 0u;
}

uint32_t kn_host_rb_get_frame(void) {
  return (g_rb_active && g_rb_eng != NULL && g_rb_eng->current_frame >= 0) ? (uint32_t)g_rb_eng->current_frame : 0u;
}

uint32_t kn_host_rb_rdram_hash(void) {
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL || vtbl->get_rdram_ptr == NULL || vtbl->get_rdram_size == NULL) return 0u;
  const uint8_t *rdram = vtbl->get_rdram_ptr(vtbl->ctx);
  uint32_t sz = vtbl->get_rdram_size(vtbl->ctx);
  if (rdram == NULL || sz == 0u) return 0u;
  uint32_t h = 2166136261u;
  for (uint32_t i = 0; i < sz; i += 4u) {
    uint32_t word = ((uint32_t)rdram[i]) | ((uint32_t)rdram[i + 1u] << 8) |
                    ((uint32_t)rdram[i + 2u] << 16) | ((uint32_t)rdram[i + 3u] << 24);
    h ^= word;
    h *= 16777619u;
  }
  return h;
}

uint32_t kn_host_rb_cpu_hash(void) {
  static uint8_t scratch[512u * 1024u];
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL || vtbl->sync_read_cpu == NULL) return 0u;
  uint32_t sz = vtbl->sync_read_cpu(vtbl->ctx, scratch, (uint32_t)sizeof(scratch));
  if (sz == 0u || sz > (uint32_t)sizeof(scratch)) return 0u;
  uint32_t h = 2166136261u;
  for (uint32_t i = 0; i < sz; i += 1u) {
    h ^= (uint32_t)scratch[i];
    h *= 16777619u;
  }
  if (vtbl->pack_hidden_state != NULL) {
    uint32_t hidden[KN_HIDDEN_STATE_WORDS];
    vtbl->pack_hidden_state(vtbl->ctx, hidden);
    for (int i = 0; i < KN_HIDDEN_STATE_WORDS; i += 1) {
      h ^= hidden[i];
      h *= 16777619u;
    }
  }
  return h;
}

uint32_t kn_host_rb_sample_confirmed_hash(int32_t confirmed_frame) {
  if (!g_rb_active || g_rb_eng == NULL) return 0u;
  const kn_page_checkpoint_t *cp = kn_rb_sample_confirmed_hash(g_rb_eng, confirmed_frame);
  return cp != NULL ? (cp->rdram_hash ^ cp->cpu_hash) : 0u;
}

uint32_t kn_host_rb_export_snapshot(int32_t target_frame, uint8_t *out_buf, uint32_t max_size) {
  if (!g_rb_active || g_rb_eng == NULL) return 0u;
  return kn_rb_export_snapshot(g_rb_eng, target_frame, out_buf, max_size);
}

int kn_host_rb_install_snapshot(const uint8_t *buf, uint32_t size) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  return kn_rb_install_snapshot(g_rb_eng, buf, size) ? 0 : -2;
}

int kn_host_rb_install_resync_snapshot(const uint8_t *buf, uint32_t size) {
  if (!g_rb_active || g_rb_eng == NULL) return -1;
  return kn_rb_install_resync_snapshot(g_rb_eng, buf, size) ? 0 : -2;
}

void kn_host_set_early_video(int enabled) {
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl != NULL && vtbl->set_early_video != NULL) {
    vtbl->set_early_video(vtbl->ctx, enabled != 0);
  }
}

uint32_t kn_host_get_early_video_frames(void) {
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL || vtbl->get_early_video_frames == NULL) return 0u;
  return vtbl->get_early_video_frames(vtbl->ctx);
}

uint32_t kn_host_read_session_save(uint8_t *buf, uint32_t max_size) {
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL || vtbl->read_session_save == NULL) return 0u;
  return vtbl->read_session_save(vtbl->ctx, buf, max_size);
}

int kn_host_write_session_save(const uint8_t *buf, uint32_t size) {
  kn_core_vtbl_t *vtbl = kn_host_get_default_vtbl();
  if (vtbl == NULL || vtbl->write_session_save == NULL) return -1;
  return vtbl->write_session_save(vtbl->ctx, buf, size);
}

const int16_t *kn_host_audio_get_ptr(void) { return kn_audio_buffer; }
int kn_host_audio_get_frames(void) { return kn_audio_sample_count; }
void kn_host_audio_clear(void) { kn_audio_sample_count = 0; }
int kn_host_audio_get_rate(void) { return kn_audio_rate; }

#if defined(KN_LIBRETRO_LINKED) && (defined(__EMSCRIPTEN__) || defined(KN_HAS_LIBRETRO_CHEATS))
extern void retro_cheat_reset(void);
extern void retro_cheat_set(unsigned index, bool enabled, const char *code);
#endif

int kn_host_cheat_reset(void) {
  if (!kn_host_is_rom_opened()) return -1;
#if defined(KN_LIBRETRO_LINKED) && (defined(__EMSCRIPTEN__) || defined(KN_HAS_LIBRETRO_CHEATS))
  retro_cheat_reset();
  return 0;
#else
  return -1;
#endif
}

int kn_host_cheat_set(unsigned index, int enabled, const char *code) {
  if (!kn_host_is_rom_opened() || code == NULL) return -1;
#if defined(KN_LIBRETRO_LINKED) && (defined(__EMSCRIPTEN__) || defined(KN_HAS_LIBRETRO_CHEATS))
  retro_cheat_set(index, enabled != 0, code);
  return 0;
#else
  (void)index;
  (void)enabled;
  return -1;
#endif
}

void kn_host_rb_destroy(void) {
  if (g_rb_active && g_rb_eng != NULL) {
    kn_rb_destroy(g_rb_eng);
    g_rb_active = false;
  }
  if (g_rb_eng != NULL) {
    free(g_rb_eng);
    g_rb_eng = NULL;
  }
}
