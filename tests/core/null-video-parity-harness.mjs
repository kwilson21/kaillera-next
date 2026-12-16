import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * G4 Null-Video vs Linked Libretro Host Parity Harness.
 *
 * Compiles `core/kn_host.c` with `-DKN_LIBRETRO_LINKED=1` against an independent
 * mock libretro core (separate RDRAM, CPU, HLE, SoftFloat, and rendered video callback),
 * exercises `kn_host_bootstrap_init()` + `kn_host_load_rom()` + `retro_run()`, and
 * compares confirmed RDRAM/CPU/page hashes against `kn_host_null_video.c` over 3,600 frames.
 */
const G4_PARITY_HARNESS_C = `
#include "kn_core_abi.h"
#include "kn_page_hash.h"
#include "kn_rollback.h"
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);
extern kn_core_vtbl_t kn_host_create_vtbl(void);
extern void kn_host_destroy_vtbl(kn_core_vtbl_t *vtbl);
extern int kn_host_bootstrap_init(void);
extern int kn_host_load_rom(const uint8_t *rom_data, size_t rom_size);
extern uint32_t kn_host_get_video_frame_count(void);
extern void kn_host_deinit(void);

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

/* Independent mock libretro core driving kn_host.c directly via -DKN_LIBRETRO_LINKED=1. */
#define MOCK_RDRAM_BYTES (1024u * 1024u)
#define MOCK_CPU_BYTES 64u
#define MOCK_HLE_BYTES 32u
#define MOCK_SAVE_BYTES 64u

static uint8_t *g_rdram = NULL;
static uint32_t g_cpu[16];
static uint32_t g_hidden[KN_HIDDEN_STATE_WORDS];
static uint8_t g_hle[MOCK_HLE_BYTES];
static uint8_t g_save_ram[MOCK_SAVE_BYTES];
static kn_input_t g_inputs[KN_MAX_PLAYERS];
static uint32_t g_frame = 0u;
static bool g_headless = false;
static bool g_fb_copy = false;
static uint8_t g_sf_rm = 0u;
static uint8_t g_sf_ef = 0u;
static bool g_inited = false;
static bool g_loaded = false;
static retro_video_refresh_t g_video_cb = NULL;
static retro_audio_sample_batch_t g_audio_batch_cb = NULL;

void retro_set_environment(retro_environment_t cb) { (void)cb; }
void retro_set_video_refresh(retro_video_refresh_t cb) { g_video_cb = cb; }
void retro_set_audio_sample(retro_audio_sample_t cb) { (void)cb; }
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
  g_sf_rm = 0u;
  g_sf_ef = 0u;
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
  assert(g_inited && g_loaded && g_rdram != NULL);
  g_frame += 1u;
  uint32_t mix = g_cpu[0] ^ (g_frame * 2654435761u) ^ ((uint32_t)g_sf_rm << 8) ^ g_sf_ef;
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    uint32_t w = (uint32_t)g_inputs[p].buttons ^
                 ((uint32_t)(uint8_t)g_inputs[p].lx << 16) ^
                 ((uint32_t)(uint8_t)g_inputs[p].ly << 24);
    uint32_t c = ((uint32_t)(uint8_t)g_inputs[p].cx << 8) ^
                 ((uint32_t)(uint8_t)g_inputs[p].cy << 20);
    mix = (mix ^ w) * 16777619u;
    mix = (mix ^ c) * 16777619u;
    g_cpu[p + 1] ^= mix;
  }
  g_cpu[0] = mix;
  g_hidden[0] = g_frame;
  g_sf_rm = (uint8_t)(mix & 0x03u);
  g_sf_ef = (uint8_t)((mix >> 4) & 0x1fu);
  g_hle[g_frame % MOCK_HLE_BYTES] ^= (uint8_t)(mix & 0xffu);

  uint32_t page_offset = (g_frame * 4096u) % MOCK_RDRAM_BYTES;
  g_rdram[page_offset] = (uint8_t)(mix & 0xffu);
  g_rdram[page_offset + 1u] = (uint8_t)((mix >> 8) & 0xffu);

  if (!g_headless && g_video_cb) {
    uint32_t pixel = mix | 0xff000000u;
    g_video_cb(&pixel, 1u, 1u, 4u);
  }
  if (g_audio_batch_cb) {
    int16_t pcm[4] = {0, 0, 0, 0};
    g_audio_batch_cb(pcm, 2u);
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

void kn_set_headless(int enable) { g_headless = enable != 0; }
void kn_set_skip_rdp_replay(int enable) { (void)enable; }
void kn_set_skip_audio_output(int skip) { (void)skip; }
void kn_set_fb_rdram_copy(int enable) { g_fb_copy = enable != 0; }

/* SoftFloat globals synced directly by kn_host.c when KN_SOFTFLOAT_LINKED=1. */
uint_fast8_t softfloat_roundingMode = 0u;
uint_fast8_t softfloat_exceptionFlags = 0u;

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";

static kn_input_t corpus_input(int32_t frame, int slot) {
  kn_input_t in;
  in.buttons = (uint16_t)(((frame * 29 + slot * 53) & 0x3fff));
  in.lx = (int8_t)(((frame * 13 + slot * 19) % 255) - 128);
  in.ly = (int8_t)(((frame * 17 - slot * 7) % 255) - 128);
  in.cx = (int8_t)(((frame + slot) % 5) - 2);
  in.cy = (int8_t)(((frame * 3 + slot) % 5) - 2);
  return in;
}

int main(int argc, char **argv) {
  bool perturb_rdram = false;
  bool perturb_hash = false;
  int32_t corpus_frames = 3600;

  for (int i = 1; i < argc; i += 1) {
    if (strcmp(argv[i], "--perturb-rdram") == 0) perturb_rdram = true;
    if (strcmp(argv[i], "--perturb-hash") == 0) perturb_hash = true;
    if (strcmp(argv[i], "--frames") == 0 && i + 1 < argc) {
      corpus_frames = atoi(argv[++i]);
    }
  }

  /* Bootstrap linked host core + load synthetic ROM buffer. */
  uint8_t dummy_rom[64];
  memset(dummy_rom, 0x80, sizeof(dummy_rom));
  assert(kn_host_bootstrap_init() == 0);
  assert(kn_host_load_rom(dummy_rom, sizeof(dummy_rom)) == 0);

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  kn_core_vtbl_t host = kn_host_create_vtbl();
  assert(nv.abi_version == KN_CORE_ABI_VERSION);
  assert(host.abi_version == KN_CORE_ABI_VERSION);

  /* Exercise host ephemeral session save round-trip. */
  uint8_t save_seed[32];
  uint8_t save_out[32];
  for (int i = 0; i < 32; i += 1) save_seed[i] = (uint8_t)(i * 7 + 3);
  assert(host.write_session_save(host.ctx, save_seed, sizeof(save_seed)) == 0);
  assert(host.read_session_save(host.ctx, save_out, sizeof(save_out)) == sizeof(save_seed));
  assert(memcmp(save_seed, save_out, sizeof(save_seed)) == 0);

  kn_rb_engine_t eng_nv;
  kn_rb_engine_t eng_host;
  assert(kn_rb_init(&eng_nv, nv, 42, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_host, host, 42, 0, 2, 2, SSB64_SHA, false));
  /* Verify both cores own strictly separate RDRAM buffers. */
  assert(nv.get_rdram_ptr(nv.ctx) != host.get_rdram_ptr(host.ctx));

  int mismatches = 0;
  int checkpoints = 0;
  int first_diff_page = -1;

  for (int32_t f = 0; f < corpus_frames; f += 1) {
    kn_input_t p0 = corpus_input(f, 0);
    kn_input_t p1 = corpus_input(f, 1);

    kn_rb_feed_input(&eng_nv, 1, f + 2, p1);
    kn_rb_feed_input(&eng_host, 1, f + 2, p1);

    assert(kn_rb_step(&eng_nv, p0) == f + 1);
    assert(kn_rb_step(&eng_host, p0) == f + 1);

    int32_t completed = f + 1;
    if (completed % 60 == 0 || completed == corpus_frames) {
      if (perturb_rdram && completed == 600) {
        kn_ring_slot_t *slot = &eng_host.ring[(uint32_t)completed % KN_RING_SLOTS];
        slot->rdram_copy[42u * KN_PAGE_SIZE + 17u] ^= 0x01u;
      }

      const kn_page_checkpoint_t *cnv = kn_rb_sample_confirmed_hash(&eng_nv, completed);
      const kn_page_checkpoint_t *chost = kn_rb_sample_confirmed_hash(&eng_host, completed);
      assert(cnv != NULL && chost != NULL);
      checkpoints += 1;

      uint32_t host_rdram_hash = chost->rdram_hash;
      uint32_t host_cpu_hash = chost->cpu_hash;
      if (perturb_hash && completed == 600) {
        host_cpu_hash ^= 0x00000001u;
      }

      int32_t diff_page = kn_page_hash_first_diff(cnv, chost);
      if (cnv->rdram_hash != host_rdram_hash || cnv->cpu_hash != host_cpu_hash || diff_page != -1) {
        mismatches += 1;
        if (first_diff_page < 0) first_diff_page = diff_page;
        fprintf(
            stderr,
            "G4_MISMATCH frame=%d nv_rdram=0x%08x host_rdram=0x%08x nv_cpu=0x%08x host_cpu=0x%08x diff_page=%d\\n",
            completed,
            cnv->rdram_hash,
            host_rdram_hash,
            cnv->cpu_hash,
            host_cpu_hash,
            diff_page);
      }
    }
  }

  /* Verify linked host actually invoked video_refresh on every forward frame. */
  assert(kn_host_get_video_frame_count() == (uint32_t)corpus_frames);
  assert(g_fb_copy == false); /* D14: CopyColor/DepthToRDRAM OFF in 2P netplay. */

  kn_rb_destroy(&eng_nv);
  kn_rb_destroy(&eng_host);
  kn_null_video_destroy_vtbl(&nv);
  kn_host_destroy_vtbl(&host);
  kn_host_deinit();

  printf(
      "G4_SUMMARY frames=%d checkpoints=%d mismatches=%d first_diff_page=%d\\n",
      corpus_frames,
      checkpoints,
      mismatches,
      first_diff_page);
  return mismatches == 0 ? 0 : 2;
}
`;

export function runNullVideoParityCheck(opts = {}) {
  const { perturbRdram = false, perturbHash = false, frames = 3600, skipNativeLibBuild = false } = opts;

  if (!skipNativeLibBuild) {
    execFileSync('bash', [resolve(ROOT, 'core/build.sh'), '--native-only'], {
      cwd: ROOT,
      stdio: 'pipe',
    });
    const libPath = resolve(ROOT, 'core/dist/libkn_core_v2.so');
    const st = statSync(libPath);
    assert.ok(st.size > 0, 'libkn_core_v2.so must be non-empty');
  }

  const dir = mkdtempSync(join(tmpdir(), 'kn-g4-parity-'));
  const srcPath = join(dir, 'g4_parity.c');
  const binPath = join(dir, 'g4_parity');

  try {
    writeFileSync(srcPath, G4_PARITY_HARNESS_C, 'utf8');
    execFileSync(
      'cc',
      [
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-DKN_LIBRETRO_LINKED=1',
        `-I${resolve(ROOT, 'core')}`,
        resolve(ROOT, 'core/kn_rollback.c'),
        resolve(ROOT, 'core/kn_neural_predictor.c'),
        resolve(ROOT, 'core/kn_page_hash.c'),
        resolve(ROOT, 'core/kn_telemetry_watch.c'),
        resolve(ROOT, 'core/kn_host.c'),
        resolve(ROOT, 'core/kn_host_null_video.c'),
        srcPath,
        '-o',
        binPath,
      ],
      { stdio: 'pipe' },
    );

    const args = ['--frames', String(frames)];
    if (perturbRdram) args.push('--perturb-rdram');
    if (perturbHash) args.push('--perturb-hash');

    const res = spawnSync(binPath, args, { encoding: 'utf8' });
    const stdout = res.stdout ?? '';
    const stderr = res.stderr ?? '';
    const match = /G4_SUMMARY frames=(\d+) checkpoints=(\d+) mismatches=(\d+) first_diff_page=(-?\d+)/.exec(stdout);

    return {
      ok: res.status === 0,
      exitCode: res.status ?? -1,
      frames: match ? Number(match[1]) : 0,
      checkpoints: match ? Number(match[2]) : 0,
      mismatches: match ? Number(match[3]) : -1,
      firstDiffPage: match ? Number(match[4]) : -1,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = runNullVideoParityCheck({ frames: 3600 });
  if (!result.ok || result.mismatches !== 0 || result.frames < 3600) {
    console.error(`G4 null-video build & parity FAILED: ${JSON.stringify(result)}`);
    process.exit(1);
  }
  console.log(
    `PASS [C-CORE-ABI / G4]: native lib built, independent KN_LIBRETRO_LINKED kn_host.c <-> null-video parity passed (${result.frames} frames, ${result.checkpoints} checkpoints, 0 mismatches).`,
  );
}
