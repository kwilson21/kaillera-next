#ifndef KN_CORE_ABI_H
#define KN_CORE_ABI_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define KN_CORE_ABI_VERSION 3
#define KN_HIDDEN_STATE_WORDS 18
#define KN_MAX_PLAYERS 4
#define KN_RING_SLOTS 12
#define KN_MIN_DELAY 1
#define KN_MAX_DELAY 12
#define KN_SOLO_DELAY 0
#define KN_MAX_VISIBLE_RB 7
#define KN_EDGE_STALL_DEPTH 7
#define KN_EDGE_STALL_MAX_TICKS 600u /* 10s @ 60 Hz bounded recovery deadline */
#define KN_INPUT_RING_SIZE 256

/* Neural input predictor ABI constants (ADR v3.1 D15, C-PREDICTOR-DEFAULT-ON). */
#define KN_NEURAL_PREDICTOR_DEFAULT_ON 1
#define KN_NEURAL_FEATURES 22
#define KN_NEURAL_HIDDEN 12
#define KN_NEURAL_ACTIONS 32
#define KN_NEURAL_WEIGHT_WORDS \
  (KN_NEURAL_HIDDEN * (KN_NEURAL_FEATURES + 1) + KN_NEURAL_ACTIONS * (KN_NEURAL_HIDDEN + 1))
#define KN_NEURAL_SCORE_MARGIN 1311

#define KN_RB_STALLED_EDGE (-5)
#define KN_RB_STALLED_TIMEOUT (-6)

typedef struct {
  uint16_t buttons;
  int8_t lx;
  int8_t ly;
  int8_t cx;
  int8_t cy;
} kn_input_t;

/**
 * Pluggable C11 core ABI (ADR v3.1 D13).
 * Implemented by:
 *   1. mupen64plus-libretro-nx WebGL2 target (core/kn_host.c)
 *   2. Null-video headless referee/CI target (core/kn_host_null_video.c)
 *   3. Native unit test core (tests/core/fake_core_v2.c)
 */
typedef struct {
  uint32_t abi_version;
  void *ctx;

  /** Step exactly 1 emulated frame synchronously (Path 1 vi_frame_done, zero Asyncify). */
  int (*step_frame)(void *ctx, bool headless);

  /** Write controller input for a player slot (0..3) before stepping. */
  void (*write_input)(void *ctx, int slot, kn_input_t input);

  /** Direct RDRAM pointer & size (8 MiB N64 Expansion Pak; zero-malloc split-rdram). */
  uint8_t *(*get_rdram_ptr)(void *ctx);
  uint32_t (*get_rdram_size)(void *ctx);
  void (*post_rdram_restore)(void *ctx);

  /** CPU/CP0/TLB/event-queue state serialization (zero-malloc into caller buffer). */
  uint32_t (*sync_read_cpu)(void *ctx, uint8_t *buf, uint32_t max_size);
  int (*sync_write_cpu)(void *ctx, const uint8_t *buf, uint32_t size);

  /** Hidden emulator/plugin words (18 uint32s) + RSP HLE state + SoftFloat globals. */
  void (*pack_hidden_state)(void *ctx, uint32_t out_words[KN_HIDDEN_STATE_WORDS]);
  void (*restore_hidden_state)(void *ctx, const uint32_t in_words[KN_HIDDEN_STATE_WORDS]);
  uint32_t (*hle_state_size)(void *ctx);
  void (*hle_save_to)(void *ctx, uint8_t *buf);
  void (*hle_restore_from)(void *ctx, const uint8_t *buf);
  void (*read_softfloat)(void *ctx, uint8_t *rounding_mode, uint8_t *exception_flags);
  void (*write_softfloat)(void *ctx, uint8_t rounding_mode, uint8_t exception_flags);

  /** Determinism controls (D14): CopyColor/DepthToRDRAM OFF in netplay / ON in solo. */
  void (*set_fb_rdram_copy)(void *ctx, bool enabled);
  void (*set_headless)(void *ctx, bool headless);

  /** Host ephemeral in-memory cartridge save (D14: never flushed to personal IDB). */
  uint32_t (*read_session_save)(void *ctx, uint8_t *buf, uint32_t max_size);
  int (*write_session_save)(void *ctx, const uint8_t *buf, uint32_t size);

  /** Faster rendering (early video presentation) toggle & frame telemetry (Stage 8 ABI 3). */
  void (*set_early_video)(void *ctx, bool enabled);
  uint32_t (*get_early_video_frames)(void *ctx);
} kn_core_vtbl_t;

int kn_host_is_rom_opened(void);
int kn_host_cheat_reset(void);
int kn_host_cheat_set(unsigned index, int enabled, const char *code);

#ifdef __cplusplus
}
#endif

#endif /* KN_CORE_ABI_H */
