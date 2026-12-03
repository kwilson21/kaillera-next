/**
 * core/kn_host.c — Minimal C11 libretro frontend replacing RetroArch + EmulatorJS (ADR v3.1 D13).
 *
 * - Zero RetroArch, zero Asyncify (Path 1: synchronous `vi_frame_done` interpreter exit)
 * - Zero-initialized state arena at boot (D14)
 * - GLideN64 EnableCopyColorToRDRAM / EnableCopyDepthToRDRAM OFF in netplay, ON in solo (D14)
 * - Host ephemeral in-memory session save (never flushed to personal IndexedDB, D14)
 * - Implements pluggable `kn_core_vtbl_t` consumed by `core/kn_rollback.c`
 */
#include "kn_core_abi.h"
#include "kn_rollback.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef KN_LIBRETRO_LINKED
typedef bool (*retro_environment_t)(unsigned cmd, void *data);
typedef void (*retro_video_refresh_t)(const void *data, unsigned width, unsigned height, size_t pitch);
typedef void (*retro_audio_sample_t)(int16_t left, int16_t right);
typedef size_t (*retro_audio_sample_batch_t)(const int16_t *data, size_t frames);
typedef void (*retro_input_poll_t)(void);
typedef int16_t (*retro_input_state_t)(unsigned port, unsigned device, unsigned index, unsigned id);

typedef struct {
  const char *path;
  const void *data;
  size_t size;
  const char *meta;
} retro_game_info_t;

extern void retro_set_environment(retro_environment_t cb);
extern void retro_set_video_refresh(retro_video_refresh_t cb);
extern void retro_set_audio_sample(retro_audio_sample_t cb);
extern void retro_set_audio_sample_batch(retro_audio_sample_batch_t cb);
extern void retro_set_input_poll(retro_input_poll_t cb);
extern void retro_set_input_state(retro_input_state_t cb);
extern void retro_init(void);
extern void retro_deinit(void);
extern bool retro_load_game(const retro_game_info_t *info);
extern void retro_unload_game(void);
extern void retro_run(void);
extern uint8_t *kn_get_rdram_ptr(void);
extern uint32_t kn_get_rdram_size(void);
extern void kn_post_rdram_restore(void);
extern uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size);
extern int kn_sync_write_cpu(const uint8_t *buf, uint32_t size);
extern void kn_pack_hidden_state_impl(uint32_t *out);
extern void kn_restore_hidden_state_impl(const uint32_t *in);
extern int kn_hle_state_size(void);
extern void kn_hle_save_to(uint8_t *buf);
extern void kn_hle_restore_from(const uint8_t *buf);
extern void kn_write_controller(int slot, int buttons, int lx, int ly, int cx, int cy);
extern void kn_set_headless(int enable);
extern void kn_set_fb_rdram_copy(int enable);
#endif

#ifdef KN_SOFTFLOAT_LINKED
extern uint_fast8_t softfloat_roundingMode;
extern uint_fast8_t softfloat_exceptionFlags;
#endif

typedef struct {
  bool headless;
  bool fb_rdram_copy_enabled;
  uint8_t sf_rounding_mode;
  uint8_t sf_exception_flags;
  uint8_t *session_save_ram;
  uint32_t session_save_size;
} kn_host_ctx_t;

static int kn_host_replay_depth = 0;
static bool kn_host_fb_rdram_copy = false;
static int16_t kn_host_input_state[4][24];
size_t kn_rdram_offset_in_state = 0u;
int kn_deterministic_mode = 0;
int16_t kn_audio_buffer[48000 * 2];
int kn_audio_sample_count = 0;
int kn_audio_rate = 44100;

int kn_get_replay_depth(void) {
  return kn_host_replay_depth;
}

void simulate_input(int user, int key, int down) {
  if (user < 0 || user >= 4 || key < 0 || key >= 24) return;
  kn_host_input_state[user][key] = (int16_t)down;
}

static int host_step_frame(void *raw_ctx, bool headless) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
  if (!ctx) return -1;
  ctx->headless = headless;
  kn_host_replay_depth = headless ? 1 : 0;
#ifdef KN_LIBRETRO_LINKED
  kn_set_headless(headless ? 1 : 0);
  retro_run(); /* Path 1: returns synchronously on vi_frame_done (zero Asyncify). */
#endif
  kn_host_replay_depth = 0;
  return 0;
}

static void host_write_input(void *raw_ctx, int slot, kn_input_t input) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_write_controller(slot, (int)input.buttons, (int)input.lx, (int)input.ly, (int)input.cx, (int)input.cy);
#else
  (void)slot;
  (void)input;
#endif
}

static uint8_t *host_get_rdram_ptr(void *raw_ctx) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  return kn_get_rdram_ptr();
#else
  return NULL;
#endif
}

static uint32_t host_get_rdram_size(void *raw_ctx) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  return kn_get_rdram_size();
#else
  return 0u;
#endif
}

static void host_post_rdram_restore(void *raw_ctx) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_post_rdram_restore();
#endif
}

static uint32_t host_sync_read_cpu(void *raw_ctx, uint8_t *buf, uint32_t max_size) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  return kn_sync_read_cpu(buf, max_size);
#else
  (void)buf;
  (void)max_size;
  return 0u;
#endif
}

static int host_sync_write_cpu(void *raw_ctx, const uint8_t *buf, uint32_t size) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  return kn_sync_write_cpu(buf, size);
#else
  (void)buf;
  (void)size;
  return 0;
#endif
}

static void host_pack_hidden(void *raw_ctx, uint32_t out_words[KN_HIDDEN_STATE_WORDS]) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_pack_hidden_state_impl(out_words);
#else
  memset(out_words, 0, sizeof(uint32_t) * KN_HIDDEN_STATE_WORDS);
#endif
}

static void host_restore_hidden(void *raw_ctx, const uint32_t in_words[KN_HIDDEN_STATE_WORDS]) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_restore_hidden_state_impl(in_words);
#else
  (void)in_words;
#endif
}

static uint32_t host_hle_size(void *raw_ctx) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  int sz = kn_hle_state_size();
  return sz > 0 ? (uint32_t)sz : 0u;
#else
  return 0u;
#endif
}

static void host_hle_save(void *raw_ctx, uint8_t *buf) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_hle_save_to(buf);
#else
  (void)buf;
#endif
}

static void host_hle_restore(void *raw_ctx, const uint8_t *buf) {
  (void)raw_ctx;
#ifdef KN_LIBRETRO_LINKED
  kn_hle_restore_from(buf);
#else
  (void)buf;
#endif
}

static void host_read_softfloat(void *raw_ctx, uint8_t *rounding_mode, uint8_t *exception_flags) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
#ifdef KN_SOFTFLOAT_LINKED
  (void)ctx;
  if (rounding_mode) *rounding_mode = (uint8_t)softfloat_roundingMode;
  if (exception_flags) *exception_flags = (uint8_t)softfloat_exceptionFlags;
#else
  if (!ctx) return;
  if (rounding_mode) *rounding_mode = ctx->sf_rounding_mode;
  if (exception_flags) *exception_flags = ctx->sf_exception_flags;
#endif
}

static void host_write_softfloat(void *raw_ctx, uint8_t rounding_mode, uint8_t exception_flags) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
#ifdef KN_SOFTFLOAT_LINKED
  (void)ctx;
  softfloat_roundingMode = rounding_mode;
  softfloat_exceptionFlags = exception_flags;
#else
  if (!ctx) return;
  ctx->sf_rounding_mode = rounding_mode;
  ctx->sf_exception_flags = exception_flags;
#endif
}

static void host_set_fb_rdram_copy(void *raw_ctx, bool enabled) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
  if (!ctx) return;
  ctx->fb_rdram_copy_enabled = enabled;
  kn_host_fb_rdram_copy = enabled;
#ifdef KN_LIBRETRO_LINKED
  kn_set_fb_rdram_copy(enabled ? 1 : 0);
#endif
}

static void host_set_headless(void *raw_ctx, bool headless) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
  if (!ctx) return;
  ctx->headless = headless;
#ifdef KN_LIBRETRO_LINKED
  kn_set_headless(headless ? 1 : 0);
#endif
}

static uint32_t host_read_session_save(void *raw_ctx, uint8_t *buf, uint32_t max_size) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
  if (!ctx || !ctx->session_save_ram || !buf) return 0u;
  uint32_t n = ctx->session_save_size < max_size ? ctx->session_save_size : max_size;
  memcpy(buf, ctx->session_save_ram, n);
  return n;
}

static int host_write_session_save(void *raw_ctx, const uint8_t *buf, uint32_t size) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)raw_ctx;
  if (!ctx || !buf || size == 0u) return -1;
  uint8_t *copy = (uint8_t *)calloc(1, size);
  if (!copy) return -1;
  memcpy(copy, buf, size);
  free(ctx->session_save_ram);
  ctx->session_save_ram = copy;
  ctx->session_save_size = size;
  return 0;
}

kn_core_vtbl_t kn_host_create_vtbl(void) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)calloc(1, sizeof(kn_host_ctx_t));
  kn_core_vtbl_t vtbl = {
      .abi_version = KN_CORE_ABI_VERSION,
      .ctx = ctx,
      .step_frame = host_step_frame,
      .write_input = host_write_input,
      .get_rdram_ptr = host_get_rdram_ptr,
      .get_rdram_size = host_get_rdram_size,
      .post_rdram_restore = host_post_rdram_restore,
      .sync_read_cpu = host_sync_read_cpu,
      .sync_write_cpu = host_sync_write_cpu,
      .pack_hidden_state = host_pack_hidden,
      .restore_hidden_state = host_restore_hidden,
      .hle_state_size = host_hle_size,
      .hle_save_to = host_hle_save,
      .hle_restore_from = host_hle_restore,
      .read_softfloat = host_read_softfloat,
      .write_softfloat = host_write_softfloat,
      .set_fb_rdram_copy = host_set_fb_rdram_copy,
      .set_headless = host_set_headless,
      .read_session_save = host_read_session_save,
      .write_session_save = host_write_session_save,
  };
  return vtbl;
}

void kn_host_destroy_vtbl(kn_core_vtbl_t *vtbl) {
  if (!vtbl || !vtbl->ctx) return;
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)vtbl->ctx;
  free(ctx->session_save_ram);
  free(ctx);
  vtbl->ctx = NULL;
}

static bool kn_host_initialized = false;
static bool kn_host_game_loaded = false;
static uint32_t kn_host_video_frames = 0u;
static uint32_t kn_host_audio_frames = 0u;
static kn_core_vtbl_t kn_host_singleton_vtbl;
static bool kn_host_singleton_active = false;

#ifdef KN_LIBRETRO_LINKED
typedef struct {
  const char *key;
  const char *value;
} retro_variable_t;

static bool host_retro_env(unsigned cmd, void *data) {
  if (cmd == 15u && data != NULL) { /* RETRO_ENVIRONMENT_GET_VARIABLE */
    retro_variable_t *var = (retro_variable_t *)data;
    if (var->key != NULL) {
      if (strstr(var->key, "EnableCopyColorToRDRAM") != NULL) {
        var->value = kn_host_fb_rdram_copy ? "Async" : "Off";
        return true;
      }
      if (strstr(var->key, "EnableCopyDepthToRDRAM") != NULL) {
        var->value = kn_host_fb_rdram_copy ? "FromMem" : "Off";
        return true;
      }
    }
  }
  return false;
}

static void host_retro_video_refresh(const void *data, unsigned width, unsigned height, size_t pitch) {
  (void)data;
  (void)width;
  (void)height;
  (void)pitch;
  kn_host_video_frames += 1u;
}

static void host_retro_audio_sample(int16_t left, int16_t right) {
  (void)left;
  (void)right;
  kn_host_audio_frames += 1u;
}

static size_t host_retro_audio_batch(const int16_t *data, size_t frames) {
  (void)data;
  kn_host_audio_frames += (uint32_t)frames;
  return frames;
}

static void host_retro_input_poll(void) {}

static int16_t host_retro_input_state(unsigned port, unsigned device, unsigned index, unsigned id) {
  if (port >= 4u) return 0;
  if (device == 1u && id < 16u) { /* RETRO_DEVICE_JOYPAD */
    return kn_host_input_state[port][id];
  }
  if (device == 5u) { /* RETRO_DEVICE_ANALOG */
    if (index == 0u && id == 0u) return (int16_t)(kn_host_input_state[port][16] - kn_host_input_state[port][17]);
    if (index == 0u && id == 1u) return (int16_t)(kn_host_input_state[port][18] - kn_host_input_state[port][19]);
    if (index == 1u && id == 0u) return (int16_t)(kn_host_input_state[port][20] - kn_host_input_state[port][21]);
    if (index == 1u && id == 1u) return (int16_t)(kn_host_input_state[port][22] - kn_host_input_state[port][23]);
  }
  return 0;
}
#endif

/** Register libretro callbacks and initialize the emulator core (exported for WASM & native hosts). */
int kn_host_bootstrap_init(void) {
  if (kn_host_initialized) return 0;
  kn_host_video_frames = 0u;
  kn_host_audio_frames = 0u;
#ifdef KN_LIBRETRO_LINKED
  retro_set_environment(host_retro_env);
  retro_set_video_refresh(host_retro_video_refresh);
  retro_set_audio_sample(host_retro_audio_sample);
  retro_set_audio_sample_batch(host_retro_audio_batch);
  retro_set_input_poll(host_retro_input_poll);
  retro_set_input_state(host_retro_input_state);
  retro_init();
#endif
  kn_host_initialized = true;
  return 0;
}

/** Load an in-memory N64 ROM buffer into the initialized libretro core. */
int kn_host_load_rom(const uint8_t *rom_data, size_t rom_size) {
  if (!rom_data || rom_size == 0u) return -1;
  if (!kn_host_initialized && kn_host_bootstrap_init() != 0) return -1;
#ifdef KN_LIBRETRO_LINKED
  retro_game_info_t info;
  info.path = "rom.z64";
  info.data = rom_data;
  info.size = rom_size;
  info.meta = NULL;
  if (!retro_load_game(&info)) return -2;
#endif
  kn_host_game_loaded = true;
  return 0;
}

/** Return pointer to the host's ABI v2 vtable for WASM consumers. */
kn_core_vtbl_t *kn_host_get_default_vtbl(void) {
  if (!kn_host_singleton_active) {
    kn_host_singleton_vtbl = kn_host_create_vtbl();
    kn_host_singleton_active = true;
  }
  return &kn_host_singleton_vtbl;
}

uint32_t kn_host_get_video_frame_count(void) {
  return kn_host_video_frames;
}

uint32_t kn_host_get_audio_frame_count(void) {
  return kn_host_audio_frames;
}

/** Unload any active ROM and tear down the libretro core cleanly. */
void kn_host_deinit(void) {
#ifdef KN_LIBRETRO_LINKED
  if (kn_host_game_loaded) {
    retro_unload_game();
  }
  if (kn_host_initialized) {
    retro_deinit();
  }
#endif
  if (kn_host_singleton_active) {
    kn_host_destroy_vtbl(&kn_host_singleton_vtbl);
    kn_host_singleton_active = false;
  }
  kn_host_game_loaded = false;
  kn_host_initialized = false;
}
