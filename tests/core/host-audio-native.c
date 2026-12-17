/*
 * Native pin for the host PCM path (core/kn_host.c libretro audio callbacks -> kn_audio_buffer, read back through the
 * kn_host_audio_* getters in core/kn_wasm_bridge.c, which web/workers/core-audio-drain.ts drains every forward step).
 *
 * kn_host.c only registers `host_retro_audio_sample` / `host_retro_audio_batch` under -DKN_LIBRETRO_LINKED, and they
 * are static, so this binary is built like the G4 parity harness (tests/core/null-video-parity-harness.mjs): kn_host.c is
 * compiled with -DKN_LIBRETRO_LINKED=1 against a fake libretro core defined below. The fake core captures the audio
 * callbacks kn_host_bootstrap_init() registers and, inside retro_run(), delivers scripted PCM through BOTH of them
 * (batch + single sample), recording kn_get_replay_depth() at the moment it delivers.
 *
 * What is pinned (core/kn_host.c host_retro_audio_sample / host_retro_audio_batch):
 *   - forward-step PCM (kn_host_replay_depth == 0) is copied into kn_audio_buffer: frame counter + sample values,
 *     appended across steps until kn_host_audio_clear();
 *   - PCM delivered during a headless rollback replay (kn_host_replay_depth == 1) is NOT buffered, but is still
 *     counted by kn_host_get_audio_frame_count();
 *   - the same through the real rollback engine (kn_host_rb_*): replay steps are counted, only the forward step's PCM
 *     lands in the buffer.
 *
 * Failures print "HOST_AUDIO_FAIL line N: <reason>" and exit 1; success prints "host audio native verification passed".
 */
#include "../../core/kn_core_abi.h"
#include "../../core/kn_rollback.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Unit under test (core/kn_host.c) and its WASM bridge (core/kn_wasm_bridge.c). */
extern int kn_host_bootstrap_init(void);
extern int kn_host_load_rom(const uint8_t *rom_data, size_t rom_size);
extern int kn_host_step_frame(int headless);
extern uint32_t kn_host_get_audio_frame_count(void);
extern int kn_get_replay_depth(void);
extern void kn_host_deinit(void);
extern const int16_t *kn_host_audio_get_ptr(void);
extern int kn_host_audio_get_frames(void);
extern void kn_host_audio_clear(void);
extern int kn_host_audio_get_rate(void);
extern int kn_host_rb_init(uint32_t attempt_id, int local_slot, int num_players, int delay_frames);
extern int kn_host_rb_init_streaming(uint32_t attempt_id, int local_slot, int num_players);
extern int kn_host_rb_feed(int slot, int32_t frame, int buttons, int lx, int ly, int cx, int cy);
extern int kn_host_rb_set_neural_enabled(int enabled);
extern int32_t *kn_neural_predictor_buffer(void);
extern int kn_configure_neural_predictor(int words);
extern int kn_host_rb_step(int buttons, int lx, int ly, int cx, int cy);
extern uint32_t kn_host_rb_get_rollbacks(void);
extern uint32_t kn_host_rb_get_replay_frames(void);
extern uint32_t kn_host_rb_export_snapshot(int32_t target_frame, uint8_t *out_buf, uint32_t max_size);
extern int kn_host_rb_install_snapshot(const uint8_t *buf, uint32_t size);
extern int kn_host_rb_install_resync_snapshot(const uint8_t *buf, uint32_t size);
extern void kn_host_set_early_video(int enabled);
extern uint32_t kn_host_get_early_video_frames(void);
extern uint32_t kn_host_read_session_save(uint8_t *buf, uint32_t max_size);
extern int kn_host_write_session_save(const uint8_t *buf, uint32_t size);
extern void kn_host_rb_destroy(void);

#define CHECK(cond, ...)                                              \
  do {                                                                \
    if (!(cond)) {                                                    \
      fprintf(stderr, "HOST_AUDIO_FAIL line %d: ", __LINE__);         \
      fprintf(stderr, __VA_ARGS__);                                   \
      fputc('\n', stderr);                                            \
      exit(1);                                                        \
    }                                                                 \
  } while (0)

/* ---- fake libretro core (the symbols kn_host.c links against under KN_LIBRETRO_LINKED) ---------------------------- */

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

#define MOCK_RDRAM_BYTES (1024u * 1024u)
#define MOCK_CPU_BYTES 64u
#define MOCK_HLE_BYTES 32u
#define MOCK_SAVE_BYTES 64u

/* One retro_run() delivers 4 frames through the batch callback, then 2 through the single-sample callback. */
#define RUN_BATCH_FRAMES 4u
#define RUN_SINGLE_FRAMES 2u
#define RUN_FRAMES (RUN_BATCH_FRAMES + RUN_SINGLE_FRAMES)
#define MAX_LOGGED_RUNS 64u

static uint8_t *g_rdram = NULL;
static uint32_t g_cpu[16];
static uint32_t g_hidden[KN_HIDDEN_STATE_WORDS];
static uint8_t g_hle[MOCK_HLE_BYTES];
static uint8_t g_save_ram[MOCK_SAVE_BYTES];
static kn_input_t g_inputs[KN_MAX_PLAYERS];
static uint32_t g_frame = 0u;
static bool g_inited = false;
static bool g_loaded = false;
static retro_environment_t g_env_cb = NULL;
static retro_audio_sample_t g_audio_cb = NULL;
static retro_audio_sample_batch_t g_audio_batch_cb = NULL;

/* Every PCM frame the fake core has ever delivered gets the next sequence number, whatever the replay depth was. */
static uint32_t g_pcm_seq = 0u;
static uint32_t g_runs = 0u;
static int g_run_depth[MAX_LOGGED_RUNS];

static int16_t pcm_l(uint32_t seq) { return (int16_t)(1000 + (int32_t)seq); }
static int16_t pcm_r(uint32_t seq) { return (int16_t)(-2000 - (int32_t)seq); }

void retro_set_environment(retro_environment_t cb) { g_env_cb = cb; }
void retro_set_video_refresh(retro_video_refresh_t cb) { (void)cb; }
void retro_set_audio_sample(retro_audio_sample_t cb) { g_audio_cb = cb; }
void retro_set_audio_sample_batch(retro_audio_sample_batch_t cb) { g_audio_batch_cb = cb; }
void retro_set_input_poll(retro_input_poll_t cb) { (void)cb; }
void retro_set_input_state(retro_input_state_t cb) { (void)cb; }

void retro_init(void) {
  g_rdram = (uint8_t *)calloc(1, MOCK_RDRAM_BYTES);
  memset(g_cpu, 0, sizeof(g_cpu));
  memset(g_hidden, 0, sizeof(g_hidden));
  memset(g_hle, 0, sizeof(g_hle));
  memset(g_save_ram, 0, sizeof(g_save_ram));
  memset(g_inputs, 0, sizeof(g_inputs));
  g_frame = 0u;
  g_inited = true;
}

void retro_deinit(void) {
  free(g_rdram);
  g_rdram = NULL;
  g_inited = false;
}

bool retro_load_game(const retro_game_info_t *info) {
  if (!g_inited || !info || !info->data || info->size == 0u) return false;
  g_loaded = true;
  return true;
}

void retro_unload_game(void) { g_loaded = false; }

void *retro_get_memory_data(unsigned id) { return (g_loaded && id == 0u) ? g_save_ram : NULL; }
size_t retro_get_memory_size(unsigned id) { return (g_loaded && id == 0u) ? MOCK_SAVE_BYTES : 0u; }

void retro_run(void) {
  CHECK(g_inited && g_loaded && g_rdram != NULL, "retro_run before init/load");
  CHECK(g_audio_cb != NULL && g_audio_batch_cb != NULL, "kn_host_bootstrap_init did not register both audio callbacks");
  g_frame += 1u;

  /* Deterministic state evolution so rollback save/restore round-trips (same shape as the G4 mock core). */
  uint32_t mix = g_cpu[0] ^ (g_frame * 2654435761u);
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    uint32_t w = (uint32_t)g_inputs[p].buttons ^ ((uint32_t)(uint8_t)g_inputs[p].lx << 16) ^
                 ((uint32_t)(uint8_t)g_inputs[p].ly << 24);
    mix = (mix ^ w) * 16777619u;
    g_cpu[p + 1] ^= mix;
  }
  g_cpu[0] = mix;
  g_hidden[0] = g_frame;
  g_hle[g_frame % MOCK_HLE_BYTES] ^= (uint8_t)(mix & 0xffu);
  g_rdram[(g_frame * 4096u) % MOCK_RDRAM_BYTES] = (uint8_t)(mix & 0xffu);

  if (g_runs < MAX_LOGGED_RUNS) g_run_depth[g_runs] = kn_get_replay_depth();
  g_runs += 1u;

  int16_t batch[RUN_BATCH_FRAMES * 2u];
  for (uint32_t i = 0; i < RUN_BATCH_FRAMES; i += 1u) {
    batch[i * 2u] = pcm_l(g_pcm_seq + i);
    batch[i * 2u + 1u] = pcm_r(g_pcm_seq + i);
  }
  CHECK(g_audio_batch_cb(batch, RUN_BATCH_FRAMES) == RUN_BATCH_FRAMES, "batch callback must report every frame consumed");
  g_pcm_seq += RUN_BATCH_FRAMES;
  for (uint32_t i = 0; i < RUN_SINGLE_FRAMES; i += 1u) {
    g_audio_cb(pcm_l(g_pcm_seq), pcm_r(g_pcm_seq));
    g_pcm_seq += 1u;
  }
}

uint8_t *kn_get_rdram_ptr(void) { return g_rdram; }
uint32_t kn_get_rdram_size(void) { return MOCK_RDRAM_BYTES; }
void kn_post_rdram_restore(void) {}

uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size) {
  if (!buf || max_size < MOCK_CPU_BYTES) return 0u;
  memcpy(buf, g_cpu, MOCK_CPU_BYTES);
  return MOCK_CPU_BYTES;
}

int kn_sync_write_cpu(const uint8_t *buf, uint32_t size) {
  if (!buf || size != MOCK_CPU_BYTES) return -1;
  memcpy(g_cpu, buf, MOCK_CPU_BYTES);
  return 0;
}

void kn_pack_hidden_state_impl(uint32_t *out) { memcpy(out, g_hidden, sizeof(g_hidden)); }
void kn_restore_hidden_state_impl(const uint32_t *in) {
  memcpy(g_hidden, in, sizeof(g_hidden));
  g_frame = g_hidden[0];
}
int kn_hle_state_size(void) { return (int)MOCK_HLE_BYTES; }
void kn_hle_save_to(uint8_t *buf) { memcpy(buf, g_hle, MOCK_HLE_BYTES); }
void kn_hle_restore_from(const uint8_t *buf) { memcpy(g_hle, buf, MOCK_HLE_BYTES); }

void kn_write_controller(int slot, int buttons, int lx, int ly, int cx, int cy) {
  if (slot < 0 || slot >= KN_MAX_PLAYERS) return;
  g_inputs[slot].buttons = (uint16_t)buttons;
  g_inputs[slot].lx = (int8_t)lx;
  g_inputs[slot].ly = (int8_t)ly;
  g_inputs[slot].cx = (int8_t)cx;
  g_inputs[slot].cy = (int8_t)cy;
}

void kn_set_headless(int enable) { (void)enable; }
void kn_set_skip_rdp_replay(int enable) { (void)enable; }
void kn_set_skip_audio_output(int skip) { (void)skip; }
void kn_set_fb_rdram_copy(int enable) { (void)enable; }

/* ---- assertions --------------------------------------------------------------------------------------------------- */

/* Buffer frame `pos` must hold the fake core's PCM frame number `seq` (left and right). */
static void expect_buffered(int pos, uint32_t seq, const char *what) {
  const int16_t *buf = kn_host_audio_get_ptr();
  CHECK(buf[pos * 2] == pcm_l(seq) && buf[pos * 2 + 1] == pcm_r(seq),
        "%s: buffer frame %d holds (%d,%d), expected PCM seq %u = (%d,%d)", what, pos, (int)buf[pos * 2],
        (int)buf[pos * 2 + 1], (unsigned)seq, (int)pcm_l(seq), (int)pcm_r(seq));
}

static void expect_run_depths(uint32_t first_run, const int *expected, uint32_t count, const char *what) {
  CHECK(g_runs == first_run + count, "%s: expected %u retro_run calls, saw %u", what, (unsigned)(first_run + count),
        (unsigned)g_runs);
  for (uint32_t i = 0; i < count; i += 1u) {
    CHECK(g_run_depth[first_run + i] == expected[i], "%s: run %u delivered PCM at replay depth %d, expected %d", what,
          (unsigned)(first_run + i), g_run_depth[first_run + i], expected[i]);
  }
}

static void test_forward_steps_fill_buffer_and_clear_resets(void) {
  CHECK(kn_host_audio_get_frames() == 0, "buffer must start empty, has %d frames", kn_host_audio_get_frames());
  CHECK(kn_host_audio_get_rate() == 44100, "default PCM rate must be 44100, is %d", kn_host_audio_get_rate());

  /* Forward step: both the batch frames and the single-sample frames are buffered, in delivery order. */
  CHECK(kn_host_step_frame(0) == 0, "forward step failed");
  CHECK(kn_host_audio_get_frames() == (int)RUN_FRAMES, "forward step buffered %d frames, expected %u",
        kn_host_audio_get_frames(), (unsigned)RUN_FRAMES);
  for (uint32_t i = 0; i < RUN_FRAMES; i += 1u) expect_buffered((int)i, i, "first forward step");
  CHECK(kn_host_get_audio_frame_count() == RUN_FRAMES, "audio frame counter is %u after one step, expected %u",
        (unsigned)kn_host_get_audio_frame_count(), (unsigned)RUN_FRAMES);

  /* Without a drain the next forward step APPENDS (the worker drains once per step; the buffer is not a ring). */
  CHECK(kn_host_step_frame(0) == 0, "second forward step failed");
  CHECK(kn_host_audio_get_frames() == (int)(2u * RUN_FRAMES), "buffer holds %d frames after two steps, expected %u",
        kn_host_audio_get_frames(), (unsigned)(2u * RUN_FRAMES));
  for (uint32_t i = 0; i < 2u * RUN_FRAMES; i += 1u) expect_buffered((int)i, i, "two forward steps");

  /* kn_host_audio_clear() resets the count; the next step starts again at buffer frame 0. */
  kn_host_audio_clear();
  CHECK(kn_host_audio_get_frames() == 0, "clear left %d frames buffered", kn_host_audio_get_frames());
  CHECK(kn_host_step_frame(0) == 0, "forward step after clear failed");
  CHECK(kn_host_audio_get_frames() == (int)RUN_FRAMES, "step after clear buffered %d frames, expected %u",
        kn_host_audio_get_frames(), (unsigned)RUN_FRAMES);
  for (uint32_t i = 0; i < RUN_FRAMES; i += 1u) expect_buffered((int)i, 2u * RUN_FRAMES + i, "step after clear");

  const int depths[3] = {0, 0, 0};
  expect_run_depths(0u, depths, 3u, "forward steps");
}

static void test_replay_steps_are_counted_but_not_buffered(void) {
  kn_host_audio_clear();
  int16_t before[8 * 2];
  memcpy(before, kn_host_audio_get_ptr(), sizeof(before));
  const uint32_t counted_before = kn_host_get_audio_frame_count();
  const uint32_t runs_before = g_runs;
  const uint32_t seq_before = g_pcm_seq;

  /* A headless step is what kn_rb_step() runs for every rollback replay frame (step_one(..., true)). */
  CHECK(kn_host_step_frame(1) == 0, "replay step failed");
  const int replay_depth[1] = {1};
  expect_run_depths(runs_before, replay_depth, 1u, "replay step");
  CHECK(g_pcm_seq == seq_before + RUN_FRAMES, "fake core must still have delivered PCM during the replay");
  CHECK(kn_host_audio_get_frames() == 0, "replay PCM was buffered: %d frames, expected 0", kn_host_audio_get_frames());
  CHECK(memcmp(before, kn_host_audio_get_ptr(), sizeof(before)) == 0, "replay PCM was written into kn_audio_buffer");
  CHECK(kn_host_get_audio_frame_count() == counted_before + RUN_FRAMES,
        "replay PCM must still be counted: counter %u, expected %u", (unsigned)kn_host_get_audio_frame_count(),
        (unsigned)(counted_before + RUN_FRAMES));
  CHECK(kn_get_replay_depth() == 0, "replay depth must be back to 0 after the step, is %d", kn_get_replay_depth());

  /* The forward step after a replay buffers only its own PCM, from buffer frame 0. */
  CHECK(kn_host_step_frame(0) == 0, "forward step after replay failed");
  CHECK(kn_host_audio_get_frames() == (int)RUN_FRAMES, "forward step after replay buffered %d frames, expected %u",
        kn_host_audio_get_frames(), (unsigned)RUN_FRAMES);
  for (uint32_t i = 0; i < RUN_FRAMES; i += 1u) {
    expect_buffered((int)i, seq_before + RUN_FRAMES + i, "forward step after replay");
  }
  CHECK(kn_host_get_audio_frame_count() == counted_before + 2u * RUN_FRAMES, "counter must include replay and forward PCM");
}

static void test_rollback_engine_replays_are_not_buffered(void) {
  kn_host_audio_clear();
  CHECK(kn_host_rb_init(1u, 0, 2, 2) == 0, "kn_host_rb_init failed");

  /* Five forward frames with the remote slot unfed (predicted): each step buffers exactly its own PCM. */
  for (int f = 0; f < 5; f += 1) {
    CHECK(kn_host_rb_step(0, 0, 0, 0, 0) == f + 1, "forward rb step %d failed", f);
    CHECK(kn_host_audio_get_frames() == (int)RUN_FRAMES, "rb forward step %d buffered %d frames, expected %u", f,
          kn_host_audio_get_frames(), (unsigned)RUN_FRAMES);
    kn_host_audio_clear();
  }
  CHECK(kn_host_rb_get_rollbacks() == 0u, "no rollback expected yet");

  /* The late real remote input for frame 3 differs from the prediction, scheduling a rollback to frame 3. */
  CHECK(kn_host_rb_feed(1, 3, 0x2a55, 77, -33, 5, -5) == 1, "late remote input must schedule a rollback");
  const uint32_t counted_before = kn_host_get_audio_frame_count();
  const uint32_t runs_before = g_runs;
  const uint32_t seq_before = g_pcm_seq;
  CHECK(kn_host_rb_step(0, 0, 0, 0, 0) == 6, "rollback step failed");

  CHECK(kn_host_rb_get_rollbacks() == 1u, "exactly one rollback expected, saw %u", (unsigned)kn_host_rb_get_rollbacks());
  CHECK(kn_host_rb_get_replay_frames() == 2u, "frames 3 and 4 replay: expected 2 replay frames, saw %u",
        (unsigned)kn_host_rb_get_replay_frames());
  const int depths[3] = {1, 1, 0}; /* two headless replay frames, then the forward frame 5 */
  expect_run_depths(runs_before, depths, 3u, "rollback step");
  CHECK(kn_host_get_audio_frame_count() == counted_before + 3u * RUN_FRAMES,
        "replay + forward PCM are all counted: counter %u, expected %u", (unsigned)kn_host_get_audio_frame_count(),
        (unsigned)(counted_before + 3u * RUN_FRAMES));
  CHECK(kn_host_audio_get_frames() == (int)RUN_FRAMES,
        "only the forward step PCM is buffered: %d frames, expected %u (replay PCM leaked into the buffer)",
        kn_host_audio_get_frames(), (unsigned)RUN_FRAMES);
  /* The two replay runs consumed PCM seq [seq_before, seq_before + 2 * RUN_FRAMES); the buffer holds the third run. */
  for (uint32_t i = 0; i < RUN_FRAMES; i += 1u) {
    expect_buffered((int)i, seq_before + 2u * RUN_FRAMES + i, "rollback step");
  }

  /* Verify WASM bridge snapshot export + install round-trip while active. */
  uint32_t snap_sz = kn_host_rb_export_snapshot(-1, NULL, 0u);
  CHECK(snap_sz > 0u, "kn_host_rb_export_snapshot size query returned 0");
  uint8_t *snap_buf = (uint8_t *)calloc(1, snap_sz);
  CHECK(snap_buf != NULL, "calloc snapshot failed");
  CHECK(kn_host_rb_export_snapshot(-1, snap_buf, snap_sz) == snap_sz, "kn_host_rb_export_snapshot write failed");
  CHECK(kn_host_rb_install_snapshot(snap_buf, snap_sz) == 0, "kn_host_rb_install_snapshot failed");
  CHECK(kn_host_rb_install_resync_snapshot(snap_buf, snap_sz) == 0, "kn_host_rb_install_resync_snapshot failed");
  CHECK(kn_host_rb_install_snapshot(snap_buf, snap_sz - 1u) < 0, "truncated snapshot must fail");
  free(snap_buf);
  kn_host_set_early_video(1);
  CHECK(kn_host_get_early_video_frames() == 0u, "native early_video_frames must be 0");
  kn_host_set_early_video(0);

  kn_host_rb_destroy();
}

static void test_session_save_pre_load_and_post_load(void) {
  /* Pre-load staging before ROM load, flushed into RETRO_MEMORY_SAVE_RAM inside kn_host_load_rom. */
  CHECK(kn_host_read_session_save(NULL, 0u) == 0u, "empty pre-load save must report size 0");
  uint8_t staged[20];
  for (uint32_t i = 0u; i < sizeof(staged); i += 1u) staged[i] = (uint8_t)(0x40u + i);
  CHECK(kn_host_write_session_save(staged, sizeof(staged)) == 0, "pre-load write_session_save failed");
  CHECK(kn_host_read_session_save(NULL, 0u) == sizeof(staged), "staged size query mismatch");
  uint8_t read_back[MOCK_SAVE_BYTES];
  memset(read_back, 0, sizeof(read_back));
  CHECK(kn_host_read_session_save(read_back, sizeof(read_back)) == sizeof(staged), "pre-load read mismatch");
  CHECK(memcmp(staged, read_back, sizeof(staged)) == 0, "pre-load staged bytes mismatch");

  /* Fill live save RAM with non-zero sentinel before ROM load to confirm tail zeroing. */
  memset(g_save_ram, 0xee, sizeof(g_save_ram));
  uint8_t dummy_rom[64];
  memset(dummy_rom, 0x80, sizeof(dummy_rom));
  CHECK(kn_host_bootstrap_init() == 0, "bootstrap_init failed");
  CHECK(kn_host_load_rom(dummy_rom, sizeof(dummy_rom)) == 0, "load_rom failed");

  CHECK(memcmp(g_save_ram, staged, sizeof(staged)) == 0, "staged save was not flushed to RETRO_MEMORY_SAVE_RAM");
  for (size_t i = sizeof(staged); i < sizeof(g_save_ram); i += 1) {
    CHECK(g_save_ram[i] == 0u, "live save RAM tail not zeroed at byte %zu", i);
  }
  CHECK(kn_host_read_session_save(NULL, 0u) == MOCK_SAVE_BYTES, "post-load size query must report live save RAM size");

  /* Core mutates live save RAM -> host read sees live mutation. */
  g_save_ram[10] = 0xaau;
  CHECK(kn_host_read_session_save(read_back, sizeof(read_back)) == MOCK_SAVE_BYTES, "post-load read length mismatch");
  CHECK(read_back[10] == 0xaau, "post-load read did not observe live RETRO_MEMORY_SAVE_RAM mutation");

  /* Post-load write mutates live RETRO_MEMORY_SAVE_RAM directly and zeroes tail. */
  uint8_t updated[12];
  for (uint32_t i = 0u; i < sizeof(updated); i += 1u) updated[i] = (uint8_t)(0x90u + i);
  CHECK(kn_host_write_session_save(updated, sizeof(updated)) == 0, "post-load write failed");
  CHECK(memcmp(g_save_ram, updated, sizeof(updated)) == 0, "post-load write did not update live save RAM");
  for (size_t i = sizeof(updated); i < sizeof(g_save_ram); i += 1) {
    CHECK(g_save_ram[i] == 0u, "post-load write did not zero tail at byte %zu", i);
  }
  kn_host_deinit();
}

static void test_bridge_neural_toggle_and_weights(void) {
  kn_host_audio_clear();
  CHECK(kn_host_rb_set_neural_enabled(0) == -1, "set_neural_enabled before init must return -1");
  CHECK(kn_host_rb_init(2u, 0, 2, 2) == 0, "kn_host_rb_init failed");

  int32_t *buf = kn_neural_predictor_buffer();
  CHECK(buf != NULL, "neural predictor upload buffer missing");
  memset(buf, 0, sizeof(int32_t) * (size_t)KN_NEURAL_WEIGHT_WORDS);
  buf[0] = 32;
  buf[KN_NEURAL_HIDDEN * KN_NEURAL_FEATURES] = 25600;
  int action_w_off = KN_NEURAL_HIDDEN * KN_NEURAL_FEATURES + KN_NEURAL_HIDDEN;
  int action_b_off = action_w_off + KN_NEURAL_ACTIONS * KN_NEURAL_HIDDEN;
  buf[action_w_off + 18 * KN_NEURAL_HIDDEN] = 40;
  buf[action_b_off + 18] = KN_NEURAL_SCORE_MARGIN + 200;
  CHECK(kn_configure_neural_predictor(KN_NEURAL_WEIGHT_WORDS) == 1, "kn_configure_neural_predictor(692) failed");
  CHECK(kn_host_rb_set_neural_enabled(0) == 0, "kn_host_rb_set_neural_enabled(0) failed");
  CHECK(kn_host_rb_set_neural_enabled(1) == 0, "kn_host_rb_set_neural_enabled(1) failed");

  kn_host_rb_destroy();
  CHECK(kn_host_rb_set_neural_enabled(1) == -1, "set_neural_enabled after destroy must return -1");

  /* Issue 661: streaming host init allows 2P delay=0 while kn_host_rb_init strictly rejects it. */
  CHECK(kn_host_rb_init(3u, 0, 2, 0) == -3, "kn_host_rb_init must reject 2P delay=0");
  CHECK(kn_host_rb_init_streaming(3u, 0, 2) == 0, "kn_host_rb_init_streaming(2P) failed");
  for (int f = 0; f < 10; f += 1) {
    CHECK(kn_host_rb_step(0, 0, 0, 0, 0) == f + 1, "streaming host bridge step stalled at delay=0");
  }
  kn_host_rb_destroy();
}

static void test_early_video_variable_update(void) {
  CHECK(g_env_cb != NULL, "g_env_cb not registered");
  bool dirty = true;
  /* Drain any prior update flag set by earlier tests before checking toggle behavior. */
  CHECK(g_env_cb(17u, &dirty), "GET_VARIABLE_UPDATE failed");
  dirty = true;
  CHECK(g_env_cb(17u, &dirty) && !dirty, "initial variable update must be clean");
  kn_host_set_early_video(1);
  CHECK(g_env_cb(17u, &dirty) && dirty, "set_early_video(1) must mark variable update dirty");
  CHECK(g_env_cb(17u, &dirty) && !dirty, "GET_VARIABLE_UPDATE must clear dirty bit");
  struct { const char *key; const char *value; } var = {"mupen64plus-EarlyVideoPresentation", NULL};
  CHECK(g_env_cb(15u, &var) && var.value != NULL && strcmp(var.value, "True") == 0,
        "EarlyVideoPresentation must read True after runtime toggle");
  kn_host_set_early_video(0);
  CHECK(g_env_cb(17u, &dirty) && dirty, "set_early_video(0) must mark variable update dirty");
  var.value = NULL;
  CHECK(g_env_cb(15u, &var) && var.value != NULL && strcmp(var.value, "False") == 0,
        "EarlyVideoPresentation must read False after runtime toggle");

  /* kn_host_deinit() must reset kn_host_early_video back to false across sequential core lifetimes. */
  kn_host_set_early_video(1);
  var.value = NULL;
  CHECK(g_env_cb(15u, &var) && var.value != NULL && strcmp(var.value, "True") == 0,
        "EarlyVideoPresentation must read True before deinit");
  kn_host_deinit();
  CHECK(kn_host_bootstrap_init() == 0, "kn_host_bootstrap_init after deinit failed");
  dirty = true;
  CHECK(g_env_cb(17u, &dirty) && !dirty, "deinit must clear variable update dirty flag");
  var.value = NULL;
  CHECK(g_env_cb(15u, &var) && var.value != NULL && strcmp(var.value, "False") == 0,
        "kn_host_deinit must reset EarlyVideoPresentation back to False");
}

int main(void) {
  test_session_save_pre_load_and_post_load();

  uint8_t dummy_rom[64];
  memset(dummy_rom, 0x80, sizeof(dummy_rom));
  CHECK(kn_host_bootstrap_init() == 0, "kn_host_bootstrap_init failed");
  CHECK(kn_host_load_rom(dummy_rom, sizeof(dummy_rom)) == 0, "kn_host_load_rom failed");

  test_forward_steps_fill_buffer_and_clear_resets();
  test_replay_steps_are_counted_but_not_buffered();
  test_rollback_engine_replays_are_not_buffered();
  test_bridge_neural_toggle_and_weights();
  test_early_video_variable_update();

  kn_host_deinit();
  printf("C11 v2 host audio native verification passed (forward PCM buffered, replay PCM counted but not buffered).\n");
  return 0;
}
