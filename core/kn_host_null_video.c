/**
 * core/kn_host_null_video.c — Null-video headless target for CI & G4 parity (ADR v3.1 D13, G4).
 *
 * Links cleanly with `kn_rollback.c` and `kn_page_hash.c` without WebGL2/GLideN64 presentation,
 * proving the pluggable core ABI runs bit-identically with zero video dependency.
 */
#include "kn_core_abi.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define NULL_VIDEO_RDRAM_BYTES (1024u * 1024u) /* 1 MiB compact RDRAM for native CI smoke */
#define NULL_VIDEO_CPU_BYTES 64u
#define NULL_VIDEO_HLE_BYTES 32u

typedef struct {
  uint8_t *rdram;
  uint32_t cpu[16];
  uint32_t hidden[KN_HIDDEN_STATE_WORDS];
  uint8_t hle[NULL_VIDEO_HLE_BYTES];
  kn_input_t inputs[KN_MAX_PLAYERS];
  bool fb_rdram_copy;
  bool headless;
  bool early_video_enabled;
  uint32_t frame;
  uint8_t sf_rounding_mode;
  uint8_t sf_exception_flags;
} kn_null_video_ctx_t;

static int nv_step(void *raw_ctx, bool headless) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx) return -1;
  ctx->headless = headless;
  ctx->frame += 1u;

  /* Deterministic RDRAM + CPU + HLE + SoftFloat update identical whether headless=true or false (G4). */
  uint32_t mix = ctx->cpu[0] ^ (ctx->frame * 2654435761u) ^ ((uint32_t)ctx->sf_rounding_mode << 8) ^ ctx->sf_exception_flags;
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    uint32_t w = (uint32_t)ctx->inputs[p].buttons ^
                 ((uint32_t)(uint8_t)ctx->inputs[p].lx << 16) ^
                 ((uint32_t)(uint8_t)ctx->inputs[p].ly << 24);
    uint32_t c = ((uint32_t)(uint8_t)ctx->inputs[p].cx << 8) ^
                 ((uint32_t)(uint8_t)ctx->inputs[p].cy << 20);
    mix = (mix ^ w) * 16777619u;
    mix = (mix ^ c) * 16777619u;
    ctx->cpu[p + 1] ^= mix;
  }
  ctx->cpu[0] = mix;
  ctx->hidden[0] = ctx->frame;
  ctx->sf_rounding_mode = (uint8_t)(mix & 0x03u);
  ctx->sf_exception_flags = (uint8_t)((mix >> 4) & 0x1fu);
  ctx->hle[ctx->frame % NULL_VIDEO_HLE_BYTES] ^= (uint8_t)(mix & 0xffu);

  uint32_t page_offset = (ctx->frame * 4096u) % NULL_VIDEO_RDRAM_BYTES;
  ctx->rdram[page_offset] = (uint8_t)(mix & 0xffu);
  ctx->rdram[page_offset + 1u] = (uint8_t)((mix >> 8) & 0xffu);
  return 0;
}

static void nv_write_input(void *raw_ctx, int slot, kn_input_t input) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx || slot < 0 || slot >= KN_MAX_PLAYERS) return;
  ctx->inputs[slot] = input;
}

static uint8_t *nv_rdram_ptr(void *raw_ctx) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  return ctx ? ctx->rdram : NULL;
}

static uint32_t nv_rdram_size(void *raw_ctx) {
  (void)raw_ctx;
  return NULL_VIDEO_RDRAM_BYTES;
}

static void nv_post_restore(void *raw_ctx) { (void)raw_ctx; }

static uint32_t nv_read_cpu(void *raw_ctx, uint8_t *buf, uint32_t max_size) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx || !buf || max_size < NULL_VIDEO_CPU_BYTES) return 0u;
  memcpy(buf, ctx->cpu, NULL_VIDEO_CPU_BYTES);
  return NULL_VIDEO_CPU_BYTES;
}

static int nv_write_cpu(void *raw_ctx, const uint8_t *buf, uint32_t size) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx || !buf || size != NULL_VIDEO_CPU_BYTES) return -1;
  memcpy(ctx->cpu, buf, NULL_VIDEO_CPU_BYTES);
  return 0;
}

static void nv_pack_hidden(void *raw_ctx, uint32_t out[KN_HIDDEN_STATE_WORDS]) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  memcpy(out, ctx->hidden, sizeof(ctx->hidden));
}

static void nv_restore_hidden(void *raw_ctx, const uint32_t in[KN_HIDDEN_STATE_WORDS]) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  memcpy(ctx->hidden, in, sizeof(ctx->hidden));
  ctx->frame = ctx->hidden[0];
}

static uint32_t nv_hle_size(void *raw_ctx) {
  (void)raw_ctx;
  return NULL_VIDEO_HLE_BYTES;
}

static void nv_hle_save(void *raw_ctx, uint8_t *buf) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  memcpy(buf, ctx->hle, NULL_VIDEO_HLE_BYTES);
}

static void nv_hle_restore(void *raw_ctx, const uint8_t *buf) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  memcpy(ctx->hle, buf, NULL_VIDEO_HLE_BYTES);
}

static void nv_read_softfloat(void *raw_ctx, uint8_t *rounding_mode, uint8_t *exception_flags) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx) return;
  if (rounding_mode) *rounding_mode = ctx->sf_rounding_mode;
  if (exception_flags) *exception_flags = ctx->sf_exception_flags;
}

static void nv_write_softfloat(void *raw_ctx, uint8_t rounding_mode, uint8_t exception_flags) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (!ctx) return;
  ctx->sf_rounding_mode = rounding_mode;
  ctx->sf_exception_flags = exception_flags;
}

static void nv_set_fb_copy(void *raw_ctx, bool enabled) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (ctx) ctx->fb_rdram_copy = enabled;
}

static void nv_set_headless(void *raw_ctx, bool headless) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (ctx) ctx->headless = headless;
}

static void nv_set_early_video(void *raw_ctx, bool enabled) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)raw_ctx;
  if (ctx) ctx->early_video_enabled = enabled;
}

static uint32_t nv_get_early_video_frames(void *raw_ctx) {
  (void)raw_ctx;
  return 0u;
}

kn_core_vtbl_t kn_null_video_create_vtbl(void) {
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)calloc(1, sizeof(kn_null_video_ctx_t));
  ctx->rdram = (uint8_t *)calloc(1, NULL_VIDEO_RDRAM_BYTES);
  kn_core_vtbl_t vtbl = {
      .abi_version = KN_CORE_ABI_VERSION,
      .ctx = ctx,
      .step_frame = nv_step,
      .write_input = nv_write_input,
      .get_rdram_ptr = nv_rdram_ptr,
      .get_rdram_size = nv_rdram_size,
      .post_rdram_restore = nv_post_restore,
      .sync_read_cpu = nv_read_cpu,
      .sync_write_cpu = nv_write_cpu,
      .pack_hidden_state = nv_pack_hidden,
      .restore_hidden_state = nv_restore_hidden,
      .hle_state_size = nv_hle_size,
      .hle_save_to = nv_hle_save,
      .hle_restore_from = nv_hle_restore,
      .read_softfloat = nv_read_softfloat,
      .write_softfloat = nv_write_softfloat,
      .set_fb_rdram_copy = nv_set_fb_copy,
      .set_headless = nv_set_headless,
      .read_session_save = NULL,
      .write_session_save = NULL,
      .set_early_video = nv_set_early_video,
      .get_early_video_frames = nv_get_early_video_frames,
  };
  return vtbl;
}

void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl) {
  if (!vtbl || !vtbl->ctx) return;
  kn_null_video_ctx_t *ctx = (kn_null_video_ctx_t *)vtbl->ctx;
  free(ctx->rdram);
  free(ctx);
  vtbl->ctx = NULL;
}
