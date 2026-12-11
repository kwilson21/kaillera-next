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
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef __EMSCRIPTEN__
#include <emscripten/html5.h>
#endif

#ifdef KN_LIBRETRO_LINKED
typedef bool (*retro_environment_t)(unsigned cmd, void *data);
typedef void (*retro_video_refresh_t)(const void *data, unsigned width, unsigned height, size_t pitch);
typedef void (*retro_audio_sample_t)(int16_t left, int16_t right);
typedef size_t (*retro_audio_sample_batch_t)(const int16_t *data, size_t frames);
typedef void (*retro_input_poll_t)(void);
typedef int16_t (*retro_input_state_t)(unsigned port, unsigned device, unsigned index, unsigned id);

typedef struct { const char *path; const void *data; size_t size; const char *meta; } retro_game_info_t;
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
extern void *retro_get_memory_data(unsigned id);
extern size_t retro_get_memory_size(unsigned id);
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
extern void kn_set_skip_rdp_replay(int enable);
extern void kn_set_skip_audio_output(int skip);
extern void kn_set_fb_rdram_copy(int enable);
#ifdef __EMSCRIPTEN__
extern uint32_t kn_get_early_video_frames(void);
#endif
#endif

#ifdef KN_SOFTFLOAT_LINKED
extern uint_fast8_t softfloat_roundingMode;
extern uint_fast8_t softfloat_exceptionFlags;
#endif

typedef struct {
  bool headless;
  bool fb_rdram_copy_enabled;
  bool early_video_enabled;
  uint8_t sf_rounding_mode;
  uint8_t sf_exception_flags;
  uint8_t *session_save_ram;
  uint32_t session_save_size;
} kn_host_ctx_t;

static int kn_host_replay_depth = 0;
static bool kn_host_fb_rdram_copy = false;
static bool kn_host_early_video = false;
static bool kn_host_vars_dirty = false;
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
  kn_set_skip_rdp_replay(headless ? 1 : 0);
  kn_set_skip_audio_output(headless ? 1 : 0);
  retro_run(); /* Path 1: returns synchronously on vi_frame_done (zero Asyncify). */
#endif
  kn_host_replay_depth = 0;
  return 0;
}

static void host_write_input(void *c, int slot, kn_input_t in) {
  (void)c;
#ifdef KN_LIBRETRO_LINKED
  kn_write_controller(slot, (int)in.buttons, (int)in.lx, (int)in.ly, (int)in.cx, (int)in.cy);
#else
  (void)slot; (void)in;
#endif
}

#ifdef KN_LIBRETRO_LINKED
static uint8_t *host_get_rdram_ptr(void *c) { (void)c; return kn_get_rdram_ptr(); }
static uint32_t host_get_rdram_size(void *c) { (void)c; return kn_get_rdram_size(); }
static void host_post_rdram_restore(void *c) { (void)c; kn_post_rdram_restore(); }
static uint32_t host_sync_read_cpu(void *c, uint8_t *b, uint32_t m) { (void)c; return kn_sync_read_cpu(b, m); }
static int host_sync_write_cpu(void *c, const uint8_t *b, uint32_t s) { (void)c; return kn_sync_write_cpu(b, s); }
static void host_pack_hidden(void *c, uint32_t out[KN_HIDDEN_STATE_WORDS]) { (void)c; kn_pack_hidden_state_impl(out); }
static void host_restore_hidden(void *c, const uint32_t in[KN_HIDDEN_STATE_WORDS]) { (void)c; kn_restore_hidden_state_impl(in); }
static uint32_t host_hle_size(void *c) { (void)c; int sz = kn_hle_state_size(); return sz > 0 ? (uint32_t)sz : 0u; }
static void host_hle_save(void *c, uint8_t *buf) { (void)c; kn_hle_save_to(buf); }
static void host_hle_restore(void *c, const uint8_t *buf) { (void)c; kn_hle_restore_from(buf); }
#else
static uint8_t *host_get_rdram_ptr(void *c) { (void)c; return NULL; }
static uint32_t host_get_rdram_size(void *c) { (void)c; return 0u; }
static void host_post_rdram_restore(void *c) { (void)c; }
static uint32_t host_sync_read_cpu(void *c, uint8_t *b, uint32_t m) { (void)c; (void)b; (void)m; return 0u; }
static int host_sync_write_cpu(void *c, const uint8_t *b, uint32_t s) { (void)c; (void)b; (void)s; return 0; }
static void host_pack_hidden(void *c, uint32_t out[KN_HIDDEN_STATE_WORDS]) { (void)c; memset(out, 0, sizeof(uint32_t) * KN_HIDDEN_STATE_WORDS); }
static void host_restore_hidden(void *c, const uint32_t in[KN_HIDDEN_STATE_WORDS]) { (void)c; (void)in; }
static uint32_t host_hle_size(void *c) { (void)c; return 0u; }
static void host_hle_save(void *c, uint8_t *buf) { (void)c; (void)buf; }
static void host_hle_restore(void *c, const uint8_t *buf) { (void)c; (void)buf; }
#endif

static void host_read_softfloat(void *c, uint8_t *rm, uint8_t *ef) {
#ifdef KN_SOFTFLOAT_LINKED
  (void)c;
  if (rm) *rm = (uint8_t)softfloat_roundingMode;
  if (ef) *ef = (uint8_t)softfloat_exceptionFlags;
#else
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return;
  if (rm) *rm = ctx->sf_rounding_mode;
  if (ef) *ef = ctx->sf_exception_flags;
#endif
}

static void host_write_softfloat(void *c, uint8_t rm, uint8_t ef) {
#ifdef KN_SOFTFLOAT_LINKED
  (void)c; softfloat_roundingMode = rm; softfloat_exceptionFlags = ef;
#else
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return;
  ctx->sf_rounding_mode = rm; ctx->sf_exception_flags = ef;
#endif
}

static void host_set_fb_rdram_copy(void *c, bool en) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return;
  if (kn_host_fb_rdram_copy != en) kn_host_vars_dirty = true;
  ctx->fb_rdram_copy_enabled = en;
  kn_host_fb_rdram_copy = en;
#ifdef KN_LIBRETRO_LINKED
  kn_set_fb_rdram_copy(en ? 1 : 0);
#endif
}

static void host_set_headless(void *c, bool h) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return;
  ctx->headless = h;
#ifdef KN_LIBRETRO_LINKED
  kn_set_headless(h ? 1 : 0);
#endif
}

static void host_set_early_video(void *c, bool en) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return;
  if (kn_host_early_video != en) kn_host_vars_dirty = true;
  ctx->early_video_enabled = en;
  kn_host_early_video = en;
}

static uint32_t host_get_early_video_frames(void *c) {
  (void)c;
#if defined(KN_LIBRETRO_LINKED) && defined(__EMSCRIPTEN__)
  return kn_get_early_video_frames();
#else
  return 0u;
#endif
}

static bool kn_host_initialized = false;
static bool kn_host_game_loaded = false;
static uint32_t kn_host_video_frames = 0u;
static uint32_t kn_host_audio_frames = 0u;
static kn_core_vtbl_t kn_host_singleton_vtbl;
static bool kn_host_singleton_active = false;

static uint32_t host_read_session_save(void *c, uint8_t *buf, uint32_t max_size) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx) return 0u;
#ifdef KN_LIBRETRO_LINKED
  if (kn_host_game_loaded) {
    void *mem_ptr = retro_get_memory_data(0u);
    size_t mem_sz = retro_get_memory_size(0u);
    if (mem_ptr != NULL && mem_sz > 0u) {
      uint32_t total = mem_sz > (size_t)UINT32_MAX ? UINT32_MAX : (uint32_t)mem_sz;
      if (buf == NULL || max_size == 0u) return total;
      uint32_t n = total < max_size ? total : max_size;
      memcpy(buf, mem_ptr, n);
      return n;
    }
  }
#endif
  if (!ctx->session_save_ram || ctx->session_save_size == 0u) return 0u;
  if (buf == NULL || max_size == 0u) return ctx->session_save_size;
  uint32_t n = ctx->session_save_size < max_size ? ctx->session_save_size : max_size;
  memcpy(buf, ctx->session_save_ram, n);
  return n;
}

static bool write_live_save_ram(const uint8_t *buf, uint32_t size) {
#ifdef KN_LIBRETRO_LINKED
  void *mem_ptr = retro_get_memory_data(0u);
  size_t mem_sz = retro_get_memory_size(0u);
  if (mem_ptr != NULL && mem_sz > 0u) {
    size_t n = (size_t)size < mem_sz ? (size_t)size : mem_sz;
    memcpy(mem_ptr, buf, n);
    if (mem_sz > n) memset((uint8_t *)mem_ptr + n, 0, mem_sz - n);
    return true;
  }
#else
  (void)buf; (void)size;
#endif
  return false;
}

static int host_write_session_save(void *c, const uint8_t *buf, uint32_t size) {
  kn_host_ctx_t *ctx = (kn_host_ctx_t *)c;
  if (!ctx || !buf || size == 0u) return -1;
  if (kn_host_game_loaded && write_live_save_ram(buf, size)) return 0;
  uint8_t *copy = (uint8_t *)calloc(1, size);
  if (!copy) return -1;
  memcpy(copy, buf, size);
  free(ctx->session_save_ram);
  ctx->session_save_ram = copy;
  ctx->session_save_size = size;
  return 0;
}

kn_core_vtbl_t kn_host_create_vtbl(void) {
  kn_core_vtbl_t vtbl = {
      .abi_version = KN_CORE_ABI_VERSION, .ctx = calloc(1, sizeof(kn_host_ctx_t)),
      .step_frame = host_step_frame, .write_input = host_write_input,
      .get_rdram_ptr = host_get_rdram_ptr, .get_rdram_size = host_get_rdram_size,
      .post_rdram_restore = host_post_rdram_restore,
      .sync_read_cpu = host_sync_read_cpu, .sync_write_cpu = host_sync_write_cpu,
      .pack_hidden_state = host_pack_hidden, .restore_hidden_state = host_restore_hidden,
      .hle_state_size = host_hle_size, .hle_save_to = host_hle_save, .hle_restore_from = host_hle_restore,
      .read_softfloat = host_read_softfloat, .write_softfloat = host_write_softfloat,
      .set_fb_rdram_copy = host_set_fb_rdram_copy, .set_headless = host_set_headless,
      .read_session_save = host_read_session_save, .write_session_save = host_write_session_save,
      .set_early_video = host_set_early_video, .get_early_video_frames = host_get_early_video_frames,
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

#ifdef KN_LIBRETRO_LINKED
typedef struct { const char *key; const char *value; } retro_variable_t;

typedef void (*retro_hw_context_reset_t)(void);
typedef uintptr_t (*retro_hw_get_current_framebuffer_t)(void);
typedef void (*retro_proc_address_t)(void);
typedef retro_proc_address_t (*retro_hw_get_proc_address_t)(const char *sym);

typedef struct {
  unsigned context_type; retro_hw_context_reset_t context_reset;
  retro_hw_get_current_framebuffer_t get_current_framebuffer;
  retro_hw_get_proc_address_t get_proc_address;
  bool depth; bool stencil; bool bottom_left_origin;
  unsigned version_major; unsigned version_minor;
  bool cache_context; retro_hw_context_reset_t context_destroy; bool debug_context;
} retro_hw_render_callback_t;

static retro_hw_render_callback_t kn_hw_render;
static bool kn_hw_render_registered = false;

static uintptr_t host_get_current_framebuffer(void) { return 0u; }
static retro_proc_address_t host_get_proc_address(const char *sym) {
#ifdef __EMSCRIPTEN__
  void *raw = emscripten_webgl_get_proc_address(sym);
  retro_proc_address_t fn = NULL;
  if (raw != NULL) memcpy(&fn, &raw, sizeof(fn));
  return fn;
#else
  (void)sym; return NULL;
#endif
}
typedef void (*retro_log_printf_t)(unsigned level, const char *fmt, ...);
typedef struct { retro_log_printf_t log; } retro_log_callback_t;

static void host_retro_log(unsigned level, const char *fmt, ...) {
  if (level < 2u || fmt == NULL) return; /* Log warnings & errors only. */
  va_list ap;
  va_start(ap, fmt);
  vfprintf(stderr, fmt, ap);
  va_end(ap);
}

static bool host_retro_env(unsigned cmd, void *data) {
  if (cmd == 9u || cmd == 31u) { /* GET_SYSTEM_DIRECTORY / GET_SAVE_DIRECTORY */
    if (data != NULL) *(const char **)data = "/tmp";
    return true;
  }
  if (cmd == 10u) return true; /* RETRO_ENVIRONMENT_SET_PIXEL_FORMAT */
  if (cmd == 17u && data != NULL) { /* RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE */
    *(bool *)data = kn_host_vars_dirty;
    kn_host_vars_dirty = false;
    return true;
  }
  if (cmd == 27u && data != NULL) { /* RETRO_ENVIRONMENT_GET_LOG_INTERFACE */
    ((retro_log_callback_t *)data)->log = host_retro_log;
    return true;
  }
  if (cmd == 14u && data != NULL) { /* RETRO_ENVIRONMENT_SET_HW_RENDER */
    retro_hw_render_callback_t *cb = (retro_hw_render_callback_t *)data;
    cb->get_current_framebuffer = host_get_current_framebuffer;
    cb->get_proc_address = host_get_proc_address;
    kn_hw_render = *cb;
    kn_hw_render_registered = true;
    return true;
  }
  if (cmd == 15u && data != NULL) { /* RETRO_ENVIRONMENT_GET_VARIABLE */
    retro_variable_t *var = (retro_variable_t *)data;
    if (var->key == NULL) return false;
    if (strstr(var->key, "EnableCopyColorToRDRAM") != NULL) {
      var->value = kn_host_fb_rdram_copy ? "Async" : "Off";
      return true;
    }
    if (strstr(var->key, "EnableCopyDepthToRDRAM") != NULL) {
      var->value = kn_host_fb_rdram_copy ? "FromMem" : "Off";
      return true;
    }
    if (strstr(var->key, "EarlyVideoPresentation") != NULL) {
      var->value = kn_host_early_video ? "True" : "False";
      return true;
    }
    static const struct { const char *sub; const char *val; } k_vars[] = {
      {"cpucore", "pure_interpreter"},
      {"rdp-plugin", "gliden64"},
      {"rsp-plugin", "hle"},
      {"43screensize", "640x480"},
      {"NativeResFactor", "1"},
    };
    for (size_t i = 0; i < sizeof(k_vars) / sizeof(k_vars[0]); i += 1) {
      if (strstr(var->key, k_vars[i].sub) != NULL) {
        var->value = k_vars[i].val;
        return true;
      }
    }
  }
  return false;
}

static void host_retro_video_refresh(const void *d, unsigned w, unsigned h, size_t p) {
  (void)d; (void)w; (void)h; (void)p;
  kn_host_video_frames += 1u;
}
static void host_retro_audio_sample(int16_t l, int16_t r) {
  kn_host_audio_frames += 1u;
  if (kn_host_replay_depth == 0 && kn_audio_sample_count < 48000) {
    kn_audio_buffer[kn_audio_sample_count * 2] = l;
    kn_audio_buffer[kn_audio_sample_count * 2 + 1] = r;
    kn_audio_sample_count += 1;
  }
}
static size_t host_retro_audio_batch(const int16_t *d, size_t n) {
  kn_host_audio_frames += (uint32_t)n;
  if (kn_host_replay_depth == 0 && d != NULL && kn_audio_sample_count < 48000) {
    size_t avail = (size_t)(48000 - kn_audio_sample_count);
    size_t take = n < avail ? n : avail;
    memcpy(&kn_audio_buffer[kn_audio_sample_count * 2], d, take * 2u * sizeof(int16_t));
    kn_audio_sample_count += (int)take;
  }
  return n;
}
static void host_retro_input_poll(void) {}
static int16_t host_retro_input_state(unsigned port, unsigned device, unsigned index, unsigned id) {
  if (port >= 4u) return 0;
  if (device == 1u && id < 16u) return kn_host_input_state[port][id];
  if (device == 5u && index == 0u) return id == 0u ? (int16_t)(kn_host_input_state[port][16] - kn_host_input_state[port][17]) : (id == 1u ? (int16_t)(kn_host_input_state[port][18] - kn_host_input_state[port][19]) : 0);
  if (device == 5u && index == 1u) return id == 0u ? (int16_t)(kn_host_input_state[port][20] - kn_host_input_state[port][21]) : (id == 1u ? (int16_t)(kn_host_input_state[port][22] - kn_host_input_state[port][23]) : 0);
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
  retro_game_info_t info = {"rom.z64", rom_data, rom_size, NULL};
  if (!retro_load_game(&info)) return -2;
  if (kn_hw_render_registered && kn_hw_render.context_reset != NULL) kn_hw_render.context_reset();
  if (kn_host_singleton_active && kn_host_singleton_vtbl.ctx != NULL) {
    kn_host_ctx_t *ctx = (kn_host_ctx_t *)kn_host_singleton_vtbl.ctx;
    if (ctx->session_save_ram != NULL && ctx->session_save_size > 0u) {
      write_live_save_ram(ctx->session_save_ram, ctx->session_save_size);
    }
  }
#endif
  kn_host_game_loaded = true;
  kn_host_vars_dirty = false;
  return 0;
}

/** Return pointer to the host's ABI v3 vtable for WASM consumers. */
kn_core_vtbl_t *kn_host_get_default_vtbl(void) {
  if (!kn_host_singleton_active) {
    kn_host_singleton_vtbl = kn_host_create_vtbl();
    kn_host_singleton_active = true;
  }
  return &kn_host_singleton_vtbl;
}

int kn_host_step_frame(int headless) {
  return host_step_frame(kn_host_get_default_vtbl()->ctx, headless != 0);
}

uint32_t kn_host_get_video_frame_count(void) { return kn_host_video_frames; }
uint32_t kn_host_get_audio_frame_count(void) { return kn_host_audio_frames; }

/** Unload any active ROM and tear down the libretro core cleanly. */
void kn_host_deinit(void) {
#ifdef KN_LIBRETRO_LINKED
  if (kn_hw_render_registered && kn_hw_render.context_destroy != NULL) kn_hw_render.context_destroy();
  kn_hw_render_registered = false;
  if (kn_host_game_loaded) retro_unload_game();
  if (kn_host_initialized) retro_deinit();
#endif
  if (kn_host_singleton_active) {
    kn_host_destroy_vtbl(&kn_host_singleton_vtbl);
    kn_host_singleton_active = false;
  }
  kn_host_game_loaded = false;
  kn_host_initialized = false;
}
