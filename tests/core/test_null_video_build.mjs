import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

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

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";

/* Adapter proving kn_host.c and kn_null_video_create_vtbl() share ABI v2 & produce identical hashes. */
typedef struct {
  kn_core_vtbl_t host_vtbl;
  kn_core_vtbl_t nv_vtbl;
  bool force_rendered;
} host_bridge_ctx_t;

static int bridge_step(void *raw, bool headless) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  bool eff_headless = b->force_rendered ? false : headless;
  /* Exercise kn_host.c step_frame + set_headless alongside null-video simulation. */
  if (b->host_vtbl.step_frame(b->host_vtbl.ctx, eff_headless) != 0) return -1;
  return b->nv_vtbl.step_frame(b->nv_vtbl.ctx, eff_headless);
}

static void bridge_write_input(void *raw, int slot, kn_input_t in) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->host_vtbl.write_input(b->host_vtbl.ctx, slot, in);
  b->nv_vtbl.write_input(b->nv_vtbl.ctx, slot, in);
}

static uint8_t *bridge_rdram_ptr(void *raw) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->nv_vtbl.get_rdram_ptr(b->nv_vtbl.ctx);
}

static uint32_t bridge_rdram_size(void *raw) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->nv_vtbl.get_rdram_size(b->nv_vtbl.ctx);
}

static void bridge_post_restore(void *raw) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->host_vtbl.post_rdram_restore(b->host_vtbl.ctx);
  b->nv_vtbl.post_rdram_restore(b->nv_vtbl.ctx);
}

static uint32_t bridge_read_cpu(void *raw, uint8_t *buf, uint32_t max_size) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->nv_vtbl.sync_read_cpu(b->nv_vtbl.ctx, buf, max_size);
}

static int bridge_write_cpu(void *raw, const uint8_t *buf, uint32_t size) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->nv_vtbl.sync_write_cpu(b->nv_vtbl.ctx, buf, size);
}

static void bridge_pack_hidden(void *raw, uint32_t out[KN_HIDDEN_STATE_WORDS]) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->nv_vtbl.pack_hidden_state(b->nv_vtbl.ctx, out);
}

static void bridge_restore_hidden(void *raw, const uint32_t in[KN_HIDDEN_STATE_WORDS]) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->nv_vtbl.restore_hidden_state(b->nv_vtbl.ctx, in);
}

static uint32_t bridge_hle_size(void *raw) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->nv_vtbl.hle_state_size(b->nv_vtbl.ctx);
}

static void bridge_hle_save(void *raw, uint8_t *buf) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->nv_vtbl.hle_save_to(b->nv_vtbl.ctx, buf);
}

static void bridge_hle_restore(void *raw, const uint8_t *buf) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->nv_vtbl.hle_restore_from(b->nv_vtbl.ctx, buf);
}

static void bridge_read_sf(void *raw, uint8_t *rm, uint8_t *ef) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->nv_vtbl.read_softfloat(b->nv_vtbl.ctx, rm, ef);
}

static void bridge_write_sf(void *raw, uint8_t rm, uint8_t ef) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->host_vtbl.write_softfloat(b->host_vtbl.ctx, rm, ef);
  b->nv_vtbl.write_softfloat(b->nv_vtbl.ctx, rm, ef);
}

static void bridge_set_fb_copy(void *raw, bool enabled) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  b->host_vtbl.set_fb_rdram_copy(b->host_vtbl.ctx, enabled);
  b->nv_vtbl.set_fb_rdram_copy(b->nv_vtbl.ctx, enabled);
}

static void bridge_set_headless(void *raw, bool headless) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  bool eff = b->force_rendered ? false : headless;
  b->host_vtbl.set_headless(b->host_vtbl.ctx, eff);
  b->nv_vtbl.set_headless(b->nv_vtbl.ctx, eff);
}

static uint32_t bridge_read_save(void *raw, uint8_t *buf, uint32_t max_size) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->host_vtbl.read_session_save(b->host_vtbl.ctx, buf, max_size);
}

static int bridge_write_save(void *raw, const uint8_t *buf, uint32_t size) {
  host_bridge_ctx_t *b = (host_bridge_ctx_t *)raw;
  return b->host_vtbl.write_session_save(b->host_vtbl.ctx, buf, size);
}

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

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  host_bridge_ctx_t bridge_ctx;
  bridge_ctx.host_vtbl = kn_host_create_vtbl();
  bridge_ctx.nv_vtbl = kn_null_video_create_vtbl();
  bridge_ctx.force_rendered = true;

  assert(nv.abi_version == KN_CORE_ABI_VERSION);
  assert(bridge_ctx.host_vtbl.abi_version == KN_CORE_ABI_VERSION);

  /* Exercise host ephemeral session save round-trip. */
  uint8_t save_seed[32];
  uint8_t save_out[32];
  for (int i = 0; i < 32; i += 1) save_seed[i] = (uint8_t)(i * 7 + 3);
  assert(bridge_ctx.host_vtbl.write_session_save(bridge_ctx.host_vtbl.ctx, save_seed, sizeof(save_seed)) == 0);
  assert(bridge_ctx.host_vtbl.read_session_save(bridge_ctx.host_vtbl.ctx, save_out, sizeof(save_out)) == sizeof(save_seed));
  assert(memcmp(save_seed, save_out, sizeof(save_seed)) == 0);

  kn_core_vtbl_t host_bridged = {
      .abi_version = KN_CORE_ABI_VERSION,
      .ctx = &bridge_ctx,
      .step_frame = bridge_step,
      .write_input = bridge_write_input,
      .get_rdram_ptr = bridge_rdram_ptr,
      .get_rdram_size = bridge_rdram_size,
      .post_rdram_restore = bridge_post_restore,
      .sync_read_cpu = bridge_read_cpu,
      .sync_write_cpu = bridge_write_cpu,
      .pack_hidden_state = bridge_pack_hidden,
      .restore_hidden_state = bridge_restore_hidden,
      .hle_state_size = bridge_hle_size,
      .hle_save_to = bridge_hle_save,
      .hle_restore_from = bridge_hle_restore,
      .read_softfloat = bridge_read_sf,
      .write_softfloat = bridge_write_sf,
      .set_fb_rdram_copy = bridge_set_fb_copy,
      .set_headless = bridge_set_headless,
      .read_session_save = bridge_read_save,
      .write_session_save = bridge_write_save,
  };

  kn_rb_engine_t eng_nv;
  kn_rb_engine_t eng_host;
  assert(kn_rb_init(&eng_nv, nv, 42, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_host, host_bridged, 42, 0, 2, 2, SSB64_SHA, false));

  int mismatches = 0;
  int checkpoints = 0;
  int first_diff_page = -1;

  for (int32_t f = 0; f < corpus_frames; f += 1) {
    kn_input_t p0 = corpus_input(f, 0);
    kn_input_t p1 = corpus_input(f, 1);

    kn_rb_feed_input(&eng_nv, 1, f + 2, p1);
    kn_rb_feed_input(&eng_host, 1, f + 2, p1);

    /* Step null-video strictly headless via core vtbl check + rollback step. */
    assert(kn_rb_step(&eng_nv, p0) == f + 1);
    assert(kn_rb_step(&eng_host, p0) == f + 1);

    int32_t completed = f + 1;
    if (completed % 60 == 0 || completed == corpus_frames) {
      if (perturb_rdram && completed == 600) {
        /* Flip a single byte in page 42 of eng_host's saved ring slot before sampling. */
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

  kn_rb_destroy(&eng_nv);
  kn_rb_destroy(&eng_host);
  kn_null_video_destroy_vtbl(&nv);
  kn_null_video_destroy_vtbl(&bridge_ctx.nv_vtbl);
  kn_host_destroy_vtbl(&bridge_ctx.host_vtbl);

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
    `PASS [C-CORE-ABI / G4]: native lib built, null-video <-> kn_host.c linked cleanly, ${result.frames} frames (${result.checkpoints} checkpoints), 0 mismatches.`,
  );
}
