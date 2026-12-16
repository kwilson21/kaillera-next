#include "../../core/kn_core_abi.h"
#include "../../core/kn_page_hash.h"
#include "../../core/kn_rollback.h"
#include "../../core/kn_telemetry_watch.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);
extern kn_core_vtbl_t kn_host_create_vtbl(void);
extern void kn_host_destroy_vtbl(kn_core_vtbl_t *vtbl);

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";
static const char *REMIX_200_SHA = "73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130";
static const char *UNKNOWN_SHA = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

static kn_input_t make_input(int32_t f, int slot) {
  kn_input_t in;
  in.buttons = (uint16_t)(((f * 17 + slot * 31) & 0x3fff));
  in.lx = (int8_t)(((f * 7 + slot * 13) % 255) - 128);
  in.ly = (int8_t)(((f * 11 - slot * 5) % 255) - 128);
  in.cx = (int8_t)((f % 3) - 1);
  in.cy = 0;
  return in;
}

static void test_page_hash_budget_and_diff(void) {
  /* Exact 40 KiB page-hash ring budget check (D14 / G9): 5 * 2048 * 4 = 40960 bytes. */
  assert(KN_PAGE_HASH_CHECKPOINTS * KN_MAX_RDRAM_PAGES * sizeof(uint32_t) == 40960u);

  kn_page_hash_ring_t ring_a;
  kn_page_hash_ring_t ring_b;
  kn_page_hash_ring_init(&ring_a);
  kn_page_hash_ring_init(&ring_b);

  uint8_t *ram_a = (uint8_t *)calloc(1, 64u * KN_PAGE_SIZE);
  uint8_t *ram_b = (uint8_t *)calloc(1, 64u * KN_PAGE_SIZE);
  uint8_t cpu[16] = {1, 2, 3, 4};

  const kn_page_checkpoint_t *ca = kn_page_hash_sample(&ring_a, 100, ram_a, 64u * KN_PAGE_SIZE, cpu, sizeof(cpu));
  const kn_page_checkpoint_t *cb = kn_page_hash_sample(&ring_b, 100, ram_b, 64u * KN_PAGE_SIZE, cpu, sizeof(cpu));
  assert(ca != NULL && cb != NULL);
  assert(kn_page_hash_first_diff(ca, cb) == -1);

  /* Corrupt 1 byte in page 17 -> detector must pinpoint exact page 17. */
  ram_b[17u * KN_PAGE_SIZE + 123u] ^= 0x01u;
  cb = kn_page_hash_sample(&ring_b, 101, ram_b, 64u * KN_PAGE_SIZE, cpu, sizeof(cpu));
  assert(kn_page_hash_first_diff(ca, cb) == 17);

  free(ram_a);
  free(ram_b);
}

static void test_init_bounds_and_host_link(void) {
  kn_core_vtbl_t host_vtbl = kn_host_create_vtbl();
  assert(host_vtbl.abi_version == KN_CORE_ABI_VERSION);
  assert(KN_CORE_ABI_VERSION == 3);
  assert(host_vtbl.set_early_video != NULL && host_vtbl.get_early_video_frames != NULL);
  host_vtbl.set_early_video(host_vtbl.ctx, true);
  assert(host_vtbl.get_early_video_frames(host_vtbl.ctx) == 0u);
  host_vtbl.set_early_video(host_vtbl.ctx, false);
  uint8_t save_in[16] = {0xde, 0xad, 0xbe, 0xef};
  uint8_t save_out[16] = {0};
  assert(host_vtbl.write_session_save(host_vtbl.ctx, save_in, sizeof(save_in)) == 0);
  assert(host_vtbl.read_session_save(host_vtbl.ctx, save_out, sizeof(save_out)) == sizeof(save_in));
  assert(memcmp(save_in, save_out, sizeof(save_in)) == 0);
  kn_host_destroy_vtbl(&host_vtbl);

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  assert(nv.abi_version == KN_CORE_ABI_VERSION);
  assert(nv.set_early_video != NULL && nv.get_early_video_frames != NULL);
  nv.set_early_video(nv.ctx, true);
  assert(nv.get_early_video_frames(nv.ctx) == 0u);
  nv.set_early_video(nv.ctx, false);
  kn_rb_engine_t eng;

  /* Reject delay > MAX_DELAY (12), reject multiplayer delay=0, accept solo delay=0 & multiplayer delay=12. */
  assert(!kn_rb_init(&eng, nv, 1, 0, 2, 13, SSB64_SHA, false));
  assert(!kn_rb_init(&eng, nv, 1, 0, 2, 0, SSB64_SHA, false));
  assert(kn_rb_init(&eng, nv, 1, 0, 1, 0, SSB64_SHA, false));
  kn_rb_destroy(&eng);
  assert(kn_rb_init(&eng, nv, 1, 0, 2, 12, SSB64_SHA, false));
  kn_rb_destroy(&eng);
  kn_null_video_destroy_vtbl(&nv);
}

static void test_straight_vs_forced_rollbacks_parity(bool inject_mutant) {
  kn_core_vtbl_t nv_straight = kn_null_video_create_vtbl();
  kn_core_vtbl_t nv_rollback = kn_null_video_create_vtbl();
  kn_rb_engine_t straight;
  kn_rb_engine_t rollback;

  assert(kn_rb_init(&straight, nv_straight, 7, 0, 2, 2, SSB64_SHA, true));
  assert(kn_rb_init(&rollback, nv_rollback, 7, 0, 2, 2, SSB64_SHA, false));

  /* Run 300 frames: straight receives P2 input on time; rollback receives P2 input 4 frames late (forcing rollbacks). */
  for (int32_t f = 0; f < 300; f += 1) {
    kn_input_t p1 = make_input(f, 0);
    kn_input_t p2 = make_input(f, 1);

    /* Straight gets P2 input for f+2 immediately before stepping. */
    kn_rb_feed_input(&straight, 1, f + 2, p2);
    assert(kn_rb_step(&straight, p1) == f + 1);

    /* Rollback receives P2 input 4 frames late (within 7-frame rollback / 12-slot ring window). */
    if (f >= 4) {
      kn_input_t late_p2 = make_input(f - 4, 1);
      if (inject_mutant && f == 150) {
        late_p2.lx = (int8_t)(late_p2.lx ^ 0x01); /* 1-unit stick mutant (exact matching test!) */
      }
      kn_rb_feed_input(&rollback, 1, (f - 4) + 2, late_p2);
    }
    assert(kn_rb_step(&rollback, p1) == f + 1);
  }

  /* Drain final 4 late remote inputs so rollback catches up cleanly. */
  for (int32_t f = 296; f < 300; f += 1) {
    kn_rb_feed_input(&rollback, 1, f + 2, make_input(f, 1));
  }
  assert(kn_rb_step(&rollback, make_input(300, 0)) == 301);
  kn_rb_feed_input(&straight, 1, 302, make_input(300, 1));
  assert(kn_rb_step(&straight, make_input(300, 0)) == 301);

  assert(rollback.rollback_count > 100u);

  const kn_page_checkpoint_t *cs = kn_rb_sample_confirmed_hash(&straight, 298);
  const kn_page_checkpoint_t *cr = kn_rb_sample_confirmed_hash(&rollback, 298);
  assert(cs != NULL && cr != NULL);

  if (inject_mutant) {
    /* K4 negative-control mutant MUST diverge! */
    if (cs->rdram_hash == cr->rdram_hash && cs->cpu_hash == cr->cpu_hash) {
      fprintf(stderr, "K4 MUTANT FAILURE: 1-unit stick corruption was NOT detected!\n");
      exit(2);
    }
  } else {
    assert(cs->rdram_hash == cr->rdram_hash);
    assert(cs->cpu_hash == cr->cpu_hash);
    assert(kn_page_hash_first_diff(cs, cr) == -1);
  }

  /* Verify /demo.html ring seek-to-frame lab restores a saved ring frame cleanly. */
  assert(kn_rb_seek_ring_frame(&straight, 295));
  assert(straight.current_frame == 295);

  /* Verify D18 admission install + applied_tag_frame seeding. */
  int32_t tag_frames[2] = {294, 295};
  int32_t tag_values[2] = {292, 293};
  const kn_ring_slot_t *snap = &straight.ring[295u % KN_RING_SLOTS];
  assert(kn_rb_admission_install(
      &rollback,
      295,
      snap->rdram_copy,
      straight.rdram_size,
      snap->cpu_copy,
      snap->cpu_size,
      snap->hidden_words,
      snap->hle_copy,
      snap->hle_size,
      tag_frames,
      tag_values,
      2));
  int32_t out_tag = -1;
  assert(kn_rb_get_applied_tag(&rollback, 295, &out_tag) && out_tag == 293);

  /* Verify D6 confirmed-only telemetry & unknown-ROM graceful behavior. */
  kn_telemetry_sample_t sample;
  assert(kn_telemetry_read_confirmed(&straight.telemetry, 295, 295, &sample));
  assert(!kn_telemetry_read_confirmed(&straight.telemetry, 296, 295, &sample)); /* speculative blocked */

  uint8_t live_byte = 0;
  assert(kn_telemetry_read_raw_live(&straight.telemetry, nv_straight.get_rdram_ptr(nv_straight.ctx), straight.rdram_size, 0, &live_byte));
  assert(!kn_telemetry_read_raw_live(&rollback.telemetry, nv_rollback.get_rdram_ptr(nv_rollback.ctx), rollback.rdram_size, 0, &live_byte));

  kn_rb_destroy(&straight);
  kn_rb_destroy(&rollback);

  /* Unknown ROM runs normally with telemetry unavailable; verified Smash Remix 2.0.0 enables telemetry. */
  assert(kn_rb_init(&straight, nv_straight, 9, 0, 1, 0, UNKNOWN_SHA, false));
  assert(straight.telemetry.spec == NULL);
  assert(kn_rb_step(&straight, make_input(0, 0)) == 1);
  assert(!kn_telemetry_read_confirmed(&straight.telemetry, 1, 1, &sample));
  kn_rb_destroy(&straight);

  assert(kn_rb_init(&straight, nv_straight, 10, 0, 1, 0, REMIX_200_SHA, false));
  assert(straight.telemetry.spec != NULL);
  kn_rb_destroy(&straight);

  kn_null_video_destroy_vtbl(&nv_straight);
  kn_null_video_destroy_vtbl(&nv_rollback);
}

static uint32_t failing_read_cpu(void *ctx, uint8_t *buf, uint32_t max_size) {
  (void)ctx;
  (void)buf;
  (void)max_size;
  return 0u;
}

static int failing_write_cpu(void *ctx, const uint8_t *buf, uint32_t size) {
  (void)ctx;
  (void)buf;
  (void)size;
  return -1;
}

static void test_codex_core_safety_invariants(void) {
  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  assert(nv.abi_version == KN_CORE_ABI_VERSION);
  assert(nv.set_early_video != NULL && nv.get_early_video_frames != NULL);
  nv.set_early_video(nv.ctx, true);
  assert(nv.get_early_video_frames(nv.ctx) == 0u);
  nv.set_early_video(nv.ctx, false);
  kn_rb_engine_t eng;

  /* 1. Reject failed CPU capture (returns 0) before marking slot valid. */
  kn_core_vtbl_t bad_read = nv;
  bad_read.sync_read_cpu = failing_read_cpu;
  assert(!kn_rb_init(&eng, bad_read, 1, 0, 1, 0, SSB64_SHA, false));
  kn_rb_destroy(&eng);

  /* 2. Word-swapped (addr ^ 3) N64 RDRAM telemetry read for SSB64 battle & stocks. */
  assert(kn_rb_init(&eng, nv, 2, 0, 2, 2, SSB64_SHA, false));
  uint8_t *ram = nv.get_rdram_ptr(nv.ctx);
  ram[0x0a4ad0u ^ 3u] = 0x16u; /* battle scene */
  ram[0x0a4d33u ^ 3u] = 4u;    /* P1 4 stocks */
  kn_telemetry_sample_frame(&eng.telemetry, 5, ram, eng.rdram_size);
  kn_telemetry_sample_t tsample;
  assert(kn_telemetry_read_confirmed(&eng.telemetry, 5, 5, &tsample));
  assert(tsample.in_battle && tsample.scene_curr == 0x16u && tsample.stocks[0] == 4);

  /* 3. Out-of-order input delivery must NOT regress last_real_input predictor history. */
  kn_input_t newer = {0x8000, 50, 0, 0, 0};
  kn_input_t older = {0x4000, -50, 0, 0, 0};
  kn_rb_feed_input(&eng, 1, 10, newer);
  kn_rb_feed_input(&eng, 1, 5, older);
  assert(kn_inputs_equal(eng.last_real_input[1], newer));

  /* 4. Reject truncated HLE length & keep failed admission CPU restore from mutating live RDRAM. */
  const kn_ring_slot_t *snap = &eng.ring[0];
  uint8_t sentinel_before = ram[128];
  uint8_t *mutated_rdram = (uint8_t *)calloc(1, eng.rdram_size);
  mutated_rdram[128] = (uint8_t)(sentinel_before ^ 0xffu);
  int32_t tf[1] = {0};
  int32_t tv[1] = {0};
  assert(!kn_rb_admission_install(
      &eng, 0, mutated_rdram, eng.rdram_size, snap->cpu_copy, snap->cpu_size,
      snap->hidden_words, snap->hle_copy, 1u /* wrong HLE length */, tf, tv, 1));
  assert(ram[128] == sentinel_before);

  eng.core.sync_write_cpu = failing_write_cpu;
  assert(!kn_rb_admission_install(
      &eng, 0, mutated_rdram, eng.rdram_size, snap->cpu_copy, snap->cpu_size,
      snap->hidden_words, snap->hle_copy, snap->hle_size, tf, tv, 1));
  assert(ram[128] == sentinel_before); /* live RDRAM untouched on failed restore! */
  eng.core.sync_write_cpu = nv.sync_write_cpu;
  free(mutated_rdram);

  /* 5. Enforce 7-frame edge stall + bounded recovery timeout without overwriting ring slots. */
  eng.edge_stall_max_ticks = 3u;
  int res = 0;
  for (int i = 0; i < 20; i += 1) {
    res = kn_rb_step(&eng, make_input(i, 0));
    if (res == KN_RB_STALLED_TIMEOUT) break;
  }
  assert(res == KN_RB_STALLED_TIMEOUT);
  assert(eng.current_frame <= KN_EDGE_STALL_DEPTH + eng.delay_frames);

  kn_rb_destroy(&eng);
  kn_null_video_destroy_vtbl(&nv);
}

static void test_page_hash_zero_blind_bits(void) {
  kn_page_hash_ring_t ring_base, ring_mut;
  kn_page_hash_ring_init(&ring_base);
  kn_page_hash_ring_init(&ring_mut);

  uint8_t page_base[4096];
  uint8_t page_mut[4096];
  uint8_t cpu_base[32];
  uint8_t cpu_mut[32];
  memset(page_base, 0x5a, sizeof(page_base));
  memset(cpu_base, 0x3c, sizeof(cpu_base));

  const kn_page_checkpoint_t *base =
      kn_page_hash_sample(&ring_base, 1, page_base, sizeof(page_base), cpu_base, sizeof(cpu_base));
  assert(base != NULL);

  /* Every single bit across two full 32-byte SIMD/unrolled stripes (bytes 0..63) must affect RDRAM + page hash. */
  for (size_t byte_idx = 0; byte_idx < 64u; byte_idx += 1) {
    for (unsigned int bit = 0; bit < 8u; bit += 1) {
      memcpy(page_mut, page_base, sizeof(page_base));
      page_mut[byte_idx] ^= (uint8_t)(1u << bit);
      const kn_page_checkpoint_t *mut =
          kn_page_hash_sample(&ring_mut, 1, page_mut, sizeof(page_mut), cpu_base, sizeof(cpu_base));
      assert(mut != NULL);
      assert(mut->page_hashes[0] != base->page_hashes[0]);
      assert(mut->rdram_hash != base->rdram_hash);
      assert(kn_page_hash_first_diff(base, mut) == 0);
    }
  }

  /* Every single bit across a 32-byte CPU buffer (including byte 23 bit 7) must affect cpu_hash. */
  for (size_t byte_idx = 0; byte_idx < sizeof(cpu_base); byte_idx += 1) {
    for (unsigned int bit = 0; bit < 8u; bit += 1) {
      memcpy(cpu_mut, cpu_base, sizeof(cpu_base));
      cpu_mut[byte_idx] ^= (uint8_t)(1u << bit);
      const kn_page_checkpoint_t *mut =
          kn_page_hash_sample(&ring_mut, 1, page_base, sizeof(page_base), cpu_mut, sizeof(cpu_mut));
      assert(mut != NULL);
      assert(mut->cpu_hash != base->cpu_hash);
    }
  }
}

static void test_departed_slot_seals(bool inject_mutant) {
  kn_core_vtbl_t nv = kn_null_video_create_vtbl(), nv_ref = kn_null_video_create_vtbl();
  kn_rb_engine_t eng, ref;
  kn_input_t neutral = {0, 0, 0, 0, 0}, post_seal_in = {0x4000, 77, -33, 0, 0};

  /* 1. Validation, idempotence, out-of-order purge, predictor re-derive, rollback, neutral force, K4 mutant. */
  assert(kn_rb_init(&eng, nv, 20, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&ref, nv_ref, 20, 0, 2, 2, SSB64_SHA, false));
  assert(!kn_rb_seal_slot(NULL, 1, 5) && !kn_rb_seal_slot(&eng, -1, 5) && !kn_rb_seal_slot(&eng, 2, 5) && !kn_rb_seal_slot(&eng, 1, -1));
  for (int32_t f = 0; f < 6; f += 1) {
    if (f < 4) {
      kn_rb_feed_input(&eng, 1, f + 2, make_input(f, 1));
      kn_rb_feed_input(&ref, 1, f + 2, make_input(f, 1));
    } else {
      kn_rb_feed_input(&ref, 1, f + 2, neutral);
    }
    assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1 && kn_rb_step(&ref, make_input(f, 0)) == f + 1);
  }
  kn_rb_feed_input(&eng, 1, 8, post_seal_in); /* out-of-order >= seal_frame 6 */
  assert(eng.last_real_frame[1] == 8 && eng.neural_predictor.last_frame[1] == 8);
  for (int32_t f = 6; f < 8; f += 1) {
    kn_rb_feed_input(&ref, 1, f + 2, neutral);
    assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1 && kn_rb_step(&ref, make_input(f, 0)) == f + 1);
  }
  assert(kn_rb_seal_slot(&eng, 1, 6) && eng.sealed_at_frame[1] == 6 && kn_rb_seal_slot(&eng, 1, 6) && !kn_rb_seal_slot(&eng, 1, 7));
  assert(eng.input_frame_tag[1][8 % KN_INPUT_RING_SIZE] == -1 && eng.last_real_frame[1] == 5 && eng.neural_predictor.last_frame[1] == 5);
  assert(eng.pending_rollback_frame == 6 && eng.highest_contiguous[1] == 5);
  assert(kn_rb_feed_input(&eng, 1, 6, post_seal_in) == 0 && kn_rb_feed_input(&eng, 1, 9, post_seal_in) == 0);
  assert(eng.input_frame_tag[1][6 % KN_INPUT_RING_SIZE] == -1 && eng.input_frame_tag[1][9 % KN_INPUT_RING_SIZE] == -1);
  if (inject_mutant) {
    eng.sealed_at_frame[1] = -1;
    kn_rb_feed_input(&eng, 1, 6, neutral);
    kn_rb_feed_input(&eng, 1, 7, neutral);
    kn_rb_feed_input(&eng, 1, 8, post_seal_in);
    for (int32_t f = 9; f < 16; f += 1) kn_rb_feed_input(&eng, 1, f, neutral);
  }
  for (int32_t f = 8; f < 16; f += 1) {
    kn_rb_feed_input(&ref, 1, f + 2, neutral);
    assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1 && kn_rb_step(&ref, make_input(f, 0)) == f + 1);
  }
  const kn_page_checkpoint_t *ce = kn_rb_sample_confirmed_hash(&eng, 14);
  const kn_page_checkpoint_t *cr = kn_rb_sample_confirmed_hash(&ref, 14);
  assert(ce != NULL && cr != NULL);
  if (inject_mutant) {
    if (ce->rdram_hash == cr->rdram_hash && ce->cpu_hash == cr->cpu_hash) {
      fprintf(stderr, "K4 MUTANT FAILURE: post-seal non-neutral input was NOT detected!\n");
      exit(2);
    }
  } else {
    assert(ce->rdram_hash == cr->rdram_hash && ce->cpu_hash == cr->cpu_hash && kn_page_hash_first_diff(ce, cr) == -1);
  }
  kn_rb_destroy(&eng);
  kn_rb_destroy(&ref);
  if (inject_mutant) {
    kn_null_video_destroy_vtbl(&nv);
    kn_null_video_destroy_vtbl(&nv_ref);
    return;
  }

  /* 2. Slot-0 sealed confirmed advancement + pre-seal hole preservation until seal-tail fills it. */
  assert(kn_rb_init(&eng, nv, 21, 1, 2, 2, SSB64_SHA, false));
  for (int32_t f = 0; f < 6; f += 1) {
    if (f != 3) kn_rb_feed_input(&eng, 0, f + 2, make_input(f, 0)); /* leave hole at frame 5 */
    assert(kn_rb_step(&eng, make_input(f, 1)) == f + 1);
  }
  assert(kn_rb_seal_slot(&eng, 0, 7) && eng.highest_contiguous[0] == 4);
  int res = 0;
  for (int32_t f = 6; f < 16; f += 1) {
    res = kn_rb_step(&eng, make_input(f, 1));
    if (res == KN_RB_STALLED_EDGE) break;
  }
  assert(res == KN_RB_STALLED_EDGE);
  kn_rb_feed_input(&eng, 0, 5, make_input(3, 0));
  assert(eng.highest_contiguous[0] == 6);
  for (int32_t f = eng.current_frame; f < 22; f += 1) assert(kn_rb_step(&eng, make_input(f, 1)) == f + 1);
  kn_rb_destroy(&eng);

  /* 3. Ring-wrap seal behavior (frame > 300): clamp highest_contiguous without scanning from -1. */
  assert(kn_rb_init(&eng, nv, 22, 0, 2, 2, SSB64_SHA, false));
  for (int32_t f = 0; f < 305; f += 1) {
    kn_rb_feed_input(&eng, 1, f + 2, make_input(f, 1));
    assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1);
  }
  kn_rb_feed_input(&eng, 1, 309, make_input(307, 1));
  kn_rb_feed_input(&eng, 1, 312, make_input(310, 1));
  assert(eng.highest_contiguous[1] == 306 && kn_rb_seal_slot(&eng, 1, 310) && eng.highest_contiguous[1] == 306);
  assert(eng.input_frame_tag[1][312 % KN_INPUT_RING_SIZE] == -1);
  kn_rb_feed_input(&eng, 1, 307, make_input(305, 1));
  kn_rb_feed_input(&eng, 1, 308, make_input(306, 1));
  assert(eng.highest_contiguous[1] == 309);
  for (int32_t f = 305; f < 325; f += 1) assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1);
  kn_rb_destroy(&eng);

  kn_null_video_destroy_vtbl(&nv);
  kn_null_video_destroy_vtbl(&nv_ref);
}

static void write_u32_le_test(uint8_t *dst, uint32_t v) {
  dst[0] = (uint8_t)(v & 0xffu);
  dst[1] = (uint8_t)((v >> 8) & 0xffu);
  dst[2] = (uint8_t)((v >> 16) & 0xffu);
  dst[3] = (uint8_t)((v >> 24) & 0xffu);
}

static void write_u16_le_test(uint8_t *dst, uint16_t v) {
  dst[0] = (uint8_t)(v & 0xffu);
  dst[1] = (uint8_t)((v >> 8) & 0xffu);
}

static void test_snapshot_export_install_and_softfloat(void) {
  kn_core_vtbl_t nv_a = kn_null_video_create_vtbl();
  kn_core_vtbl_t nv_b = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_a, eng_b;
  assert(kn_rb_init(&eng_a, nv_a, 30, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_b, nv_b, 30, 0, 2, 2, SSB64_SHA, false));

  /* Step eng_a to frame 40 (until a frame where both SoftFloat rm and ef are non-zero). */
  int32_t target = 40;
  for (int32_t f = 0; f < target; f += 1) {
    kn_rb_feed_input(&eng_a, 1, f + 2, make_input(f, 1));
    assert(kn_rb_step(&eng_a, make_input(f, 0)) == f + 1);
  }
  uint8_t sf_rm = 0u, sf_ef = 0u;
  nv_a.read_softfloat(nv_a.ctx, &sf_rm, &sf_ef);
  while (sf_rm == 0u || sf_ef == 0u) {
    kn_rb_feed_input(&eng_a, 1, target + 2, make_input(target, 1));
    assert(kn_rb_step(&eng_a, make_input(target, 0)) == target + 1);
    target += 1;
    nv_a.read_softfloat(nv_a.ctx, &sf_rm, &sf_ef);
  }

  /* Verify kn_rb_export_snapshot rejects NULL engine, evicted ring frame, and undersized buffer. */
  assert(kn_rb_export_snapshot(NULL, -1, NULL, 0u) == 0u);
  assert(kn_rb_export_snapshot(&eng_a, 0, NULL, 0u) == 0u);
  uint32_t req_sz = kn_rb_export_snapshot(&eng_a, -1, NULL, 0u);
  assert(req_sz > 100u);
  uint8_t *snap = (uint8_t *)calloc(1, req_sz + 16u);
  assert(snap != NULL);
  assert(kn_rb_export_snapshot(&eng_a, -1, snap, req_sz - 1u) == 0u);
  assert(kn_rb_export_snapshot(&eng_a, target, snap, req_sz) == req_sz);

  /* Install snapshot into eng_b and verify SoftFloat + ring slot + applied tags are preserved. */
  assert(kn_rb_install_snapshot(&eng_b, snap, req_sz));
  assert(eng_b.current_frame == target);
  uint8_t b_rm = 0u, b_ef = 0u;
  nv_b.read_softfloat(nv_b.ctx, &b_rm, &b_ef);
  assert(b_rm == sf_rm && b_ef == sf_ef);
  const kn_ring_slot_t *slot_b = &eng_b.ring[(uint32_t)target % KN_RING_SLOTS];
  assert(slot_b->frame == target);
  assert(slot_b->softfloat_rounding_mode == sf_rm);
  assert(slot_b->softfloat_exception_flags == sf_ef);
  int32_t tag_val = -999;
  assert(kn_rb_get_applied_tag(&eng_b, target - 1, &tag_val) && tag_val == (target - 1) - eng_a.delay_frames);

  /* Resume both engines for 30 frames (with late-input rollbacks on eng_b) -> bit-exact parity! */
  kn_rb_feed_input(&eng_b, 0, target, make_input(target - 2, 0));
  kn_rb_feed_input(&eng_b, 0, target + 1, make_input(target - 1, 0));
  for (int32_t f = target; f < target + 30; f += 1) {
    kn_input_t p0 = make_input(f, 0);
    kn_input_t p1 = make_input(f, 1);
    kn_rb_feed_input(&eng_a, 1, f + 2, p1);
    assert(kn_rb_step(&eng_a, p0) == f + 1);
    if (f >= target + 2) {
      kn_rb_feed_input(&eng_b, 1, f - 2, make_input(f - 4, 1));
    }
    assert(kn_rb_step(&eng_b, p0) == f + 1);
  }
  for (int32_t f = target + 28; f <= target + 30; f += 1) {
    kn_rb_feed_input(&eng_b, 1, f, make_input(f - 2, 1));
  }
  assert(eng_b.rollback_count > 0u);
  kn_rb_feed_input(&eng_a, 1, target + 32, make_input(target + 30, 1));
  assert(kn_rb_step(&eng_a, make_input(target + 30, 0)) == target + 31);
  assert(kn_rb_step(&eng_b, make_input(target + 30, 0)) == target + 31);
  const kn_page_checkpoint_t *ca = kn_rb_sample_confirmed_hash(&eng_a, target + 29);
  const kn_page_checkpoint_t *cb = kn_rb_sample_confirmed_hash(&eng_b, target + 29);
  assert(ca != NULL && cb != NULL);
  assert(ca->rdram_hash == cb->rdram_hash && ca->cpu_hash == cb->cpu_hash);
  assert(kn_page_hash_first_diff(ca, cb) == -1);

  /* Corrupted & truncated bundles must reject atomically leaving live state untouched. */
  int32_t live_frame = eng_b.current_frame;
  uint8_t *live_rdram = nv_b.get_rdram_ptr(nv_b.ctx);
  uint8_t live_byte = live_rdram[128];
  nv_b.read_softfloat(nv_b.ctx, &b_rm, &b_ef);
  uint8_t *bad = (uint8_t *)calloc(1, req_sz + 16u);
  assert(bad != NULL);

  assert(!kn_rb_install_snapshot(&eng_b, NULL, req_sz));
  assert(!kn_rb_install_snapshot(&eng_b, snap, 0u));
  assert(!kn_rb_install_snapshot(&eng_b, snap, 50u));
  assert(!kn_rb_install_snapshot(&eng_b, snap, req_sz - 1u));
  assert(!kn_rb_install_snapshot(&eng_b, snap, req_sz + 4u));

  memcpy(bad, snap, req_sz); bad[0] ^= 0x01u; /* bad magic */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  memcpy(bad, snap, req_sz); write_u32_le_test(bad + 4u, 99u); /* bad version */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  memcpy(bad, snap, req_sz); write_u32_le_test(bad + 12u, eng_b.rdram_size - 4u); /* wrong rdram_size */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  memcpy(bad, snap, req_sz); write_u32_le_test(bad + 16u, 0u); /* cpu_size == 0 */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  memcpy(bad, snap, req_sz); write_u32_le_test(bad + 20u, eng_b.hle_size + 1u); /* wrong hle_size */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  memcpy(bad, snap, req_sz); write_u16_le_test(bad + 26u, 0u); /* tag_count == 0 when frame > 0 */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz - (uint32_t)(snap[26] | ((uint16_t)snap[27] << 8)) * 8u));
  memcpy(bad, snap, req_sz); write_u16_le_test(bad + 26u, KN_INPUT_RING_SIZE + 1u); /* tag_count > max */
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  /* Out-of-range tag frame (> snapshot_frame) must reject. */
  memcpy(bad, snap, req_sz);
  uint16_t tcnt = (uint16_t)(snap[26] | ((uint16_t)snap[27] << 8));
  uint32_t tf_off = 28u + (uint32_t)KN_HIDDEN_STATE_WORDS * 4u + eng_b.rdram_size + (uint32_t)(snap[16] | ((uint32_t)snap[17] << 8) | ((uint32_t)snap[18] << 16) | ((uint32_t)snap[19] << 24)) + eng_b.hle_size;
  assert(tcnt > 0u);
  write_u32_le_test(bad + tf_off, (uint32_t)(target + 10));
  assert(!kn_rb_install_snapshot(&eng_b, bad, req_sz));
  /* Failing sync_write_cpu keeps live RDRAM/SoftFloat/frame untouched. */
  eng_b.core.sync_write_cpu = failing_write_cpu;
  assert(!kn_rb_install_snapshot(&eng_b, snap, req_sz));
  eng_b.core.sync_write_cpu = nv_b.sync_write_cpu;

  uint8_t after_rm = 0u, after_ef = 0u;
  nv_b.read_softfloat(nv_b.ctx, &after_rm, &after_ef);
  assert(eng_b.current_frame == live_frame);
  assert(live_rdram[128] == live_byte);
  assert(after_rm == b_rm && after_ef == b_ef);

  /* Direct kn_rb_admission_install_sf preserves arbitrary SoftFloat mode/flags. */
  const kn_ring_slot_t *s0 = &eng_b.ring[(uint32_t)live_frame % KN_RING_SLOTS];
  int32_t sf_tf[1] = {live_frame - 1};
  int32_t sf_tv[1] = {live_frame - 3};
  assert(kn_rb_admission_install_sf(
      &eng_b, live_frame, s0->rdram_copy, eng_b.rdram_size, s0->cpu_copy, s0->cpu_size,
      s0->hidden_words, s0->hle_copy, s0->hle_size, sf_tf, sf_tv, 1u, 3u, 0x1du));
  nv_b.read_softfloat(nv_b.ctx, &after_rm, &after_ef);
  assert(after_rm == 3u && after_ef == 0x1du);

  free(bad);
  free(snap);
  kn_rb_destroy(&eng_a);
  kn_rb_destroy(&eng_b);
  kn_null_video_destroy_vtbl(&nv_a);
  kn_null_video_destroy_vtbl(&nv_b);
}

static void test_classic_lockstep_zero_rollbacks_parity(void) {
  kn_core_vtbl_t nv_a = kn_null_video_create_vtbl();
  kn_core_vtbl_t nv_b = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_a;
  kn_rb_engine_t eng_b;

  assert(kn_rb_init(&eng_a, nv_a, 31, 0, 2, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_b, nv_b, 31, 1, 2, 2, SSB64_SHA, false));

  for (int32_t f = 0; f < 120; f += 1) {
    kn_input_t p0 = make_input(f, 0);
    kn_input_t p1 = make_input(f, 1);
    assert(kn_rb_feed_input(&eng_a, 1, f + 2, p1) == 0);
    assert(kn_rb_feed_input(&eng_b, 0, f + 2, p0) == 0);
    assert(kn_rb_step(&eng_a, p0) == f + 1);
    assert(kn_rb_step(&eng_b, p1) == f + 1);
    assert(eng_a.rollback_count == 0u && eng_b.rollback_count == 0u);
    assert(eng_a.mispredict_count == 0u && eng_b.mispredict_count == 0u);
  }

  const kn_page_checkpoint_t *ca = kn_rb_sample_confirmed_hash(&eng_a, 118);
  const kn_page_checkpoint_t *cb = kn_rb_sample_confirmed_hash(&eng_b, 118);
  assert(ca != NULL && cb != NULL);
  assert(ca->rdram_hash == cb->rdram_hash && ca->cpu_hash == cb->cpu_hash);
  assert(kn_page_hash_first_diff(ca, cb) == -1);
  kn_rb_destroy(&eng_a);
  kn_rb_destroy(&eng_b);
  kn_null_video_destroy_vtbl(&nv_a);
  kn_null_video_destroy_vtbl(&nv_b);
}

static void test_resync_and_issue_677(bool inject_mutant) {
  kn_core_vtbl_t nv_h = kn_null_video_create_vtbl();
  kn_core_vtbl_t nv_g = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_host, eng_guest;
  assert(kn_rb_init(&eng_host, nv_h, 40, 0, 3, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_guest, nv_g, 40, 1, 3, 2, SSB64_SHA, false));

  /* 3P match: feed slot 2 pre-seal frames [2, 3], seal slot 2 at frame 4, step to frame 6 with late remote input on host. */
  for (int32_t f = 0; f < 2; f += 1) {
    kn_rb_feed_input(&eng_host, 2, f + 2, make_input(f, 2));
    kn_rb_feed_input(&eng_guest, 2, f + 2, make_input(f, 2));
  }
  assert(kn_rb_seal_slot(&eng_host, 2, 4));
  assert(kn_rb_seal_slot(&eng_guest, 2, 4));
  for (int32_t f = 0; f < 6; f += 1) {
    kn_input_t p0 = make_input(f, 0);
    kn_input_t p1 = make_input(f, 1);
    if (f < 2) kn_rb_feed_input(&eng_host, 1, f + 2, p1);
    kn_rb_feed_input(&eng_guest, 0, f + 2, make_input(f + 5, 0)); /* force divergence on guest */
    kn_rb_feed_input(&eng_guest, 1, f + 2, p1);
    assert(kn_rb_step(&eng_host, p0) == f + 1);
    assert(kn_rb_step(&eng_guest, p1) == f + 1);
  }

  /* Trigger pending rollback at frame 3 < current_frame (6) on eng_host -> Issue #677 MUST block snapshot export! */
  kn_input_t late_p1 = {0x1234u, 77, -55, 0, 0};
  assert(kn_rb_feed_input(&eng_host, 1, 4, late_p1) == 1);
  assert(eng_host.pending_rollback_frame == 4 && eng_host.current_frame == 6);
  assert(kn_rb_export_snapshot(&eng_host, -1, NULL, 0u) == 0u);
  assert(kn_rb_export_snapshot(&eng_host, 6, NULL, 0u) == 0u);

  if (inject_mutant) {
    /* Mutant A: bypass #677 by installing un-replayed dirty slot 6 into guest and compare against replayed host. */
    const kn_ring_slot_t *dirty = &eng_host.ring[6u % KN_RING_SLOTS];
    int32_t tf[6] = {0, 1, 2, 3, 4, 5}, tv[6] = {-2, -1, 0, 1, 2, 3};
    assert(kn_rb_admission_install_sf(
        &eng_guest, 6, dirty->rdram_copy, eng_host.rdram_size, dirty->cpu_copy, dirty->cpu_size,
        dirty->hidden_words, dirty->hle_copy, dirty->hle_size, tf, tv, 6u,
        dirty->softfloat_rounding_mode, dirty->softfloat_exception_flags));
    assert(kn_rb_feed_input(&eng_host, 1, 5, make_input(3, 1)) >= 0);
    assert(kn_rb_step(&eng_host, make_input(6, 0)) == 7);
    assert(kn_rb_step(&eng_guest, make_input(6, 0)) == 7);
    const kn_page_checkpoint_t *ch = kn_rb_sample_confirmed_hash(&eng_host, 7);
    const kn_page_checkpoint_t *cg = kn_rb_sample_confirmed_hash(&eng_guest, 7);
    assert(ch != NULL && cg != NULL);
    if (ch->rdram_hash == cg->rdram_hash && ch->cpu_hash == cg->cpu_hash) {
      fprintf(stderr, "K4 MUTANT FAILURE: #677 un-replayed snapshot export did NOT diverge!\n");
      exit(2);
    }
    kn_rb_destroy(&eng_host);
    kn_rb_destroy(&eng_guest);
    kn_null_video_destroy_vtbl(&nv_h);
    kn_null_video_destroy_vtbl(&nv_g);
    return;
  }

  /* Drain pending rollback via kn_rb_step -> export snapshot now succeeds! */
  kn_rb_feed_input(&eng_host, 1, 5, make_input(3, 1));
  kn_rb_feed_input(&eng_host, 1, 6, make_input(4, 1));
  kn_rb_feed_input(&eng_host, 1, 7, make_input(5, 1));
  kn_rb_feed_input(&eng_host, 1, 8, make_input(6, 1));
  assert(kn_rb_step(&eng_host, make_input(6, 0)) == 7);
  assert(eng_host.pending_rollback_frame == -1);

  /* Advance to frame 10 with clean confirmed state, then export and install paused-resync snapshot on BOTH. */
  for (int32_t f = 7; f < 10; f += 1) {
    kn_rb_feed_input(&eng_host, 1, f + 2, make_input(f, 1));
    assert(kn_rb_step(&eng_host, make_input(f, 0)) == f + 1);
  }
  int32_t F = eng_host.current_frame;
  assert(F == 10);
  uint32_t snap_sz = kn_rb_export_snapshot(&eng_host, -1, NULL, 0u);
  assert(snap_sz > 0u);
  uint8_t *snap = (uint8_t *)calloc(1, snap_sz);
  assert(snap != NULL);
  assert(kn_rb_export_snapshot(&eng_host, -1, snap, snap_sz) == snap_sz);

  /* Rejected resync install leaves guest state untouched. */
  assert(!kn_rb_install_resync_snapshot(&eng_guest, snap, snap_sz - 1u));
  assert(eng_guest.current_frame == 6 && eng_guest.sealed_at_frame[2] == 4);

  uint32_t host_rb_before = eng_host.rollback_count;
  assert(kn_rb_install_resync_snapshot(&eng_host, snap, snap_sz));
  assert(kn_rb_install_resync_snapshot(&eng_guest, snap, snap_sz));
  free(snap);

  /* Verify seals preserved, delay window [F .. F+delay-1] seeded neutral, rollback stats monotonic, and post-seal feed rejected. */
  assert(eng_host.rollback_count == host_rb_before);
  assert(eng_host.current_frame == F && eng_guest.current_frame == F);
  assert(eng_host.sealed_at_frame[2] == 4 && eng_guest.sealed_at_frame[2] == 4);
  assert(eng_host.highest_contiguous[0] == F + 1 && eng_host.highest_contiguous[1] == F + 1);
  assert(eng_guest.highest_contiguous[0] == F + 1 && eng_guest.highest_contiguous[1] == F + 1);
  kn_input_t post_seal = {0x4000u, 80, -40, 0, 0};
  assert(kn_rb_feed_input(&eng_guest, 2, F + 2, post_seal) == 0);
  assert(eng_guest.input_frame_tag[2][(F + 2) % KN_INPUT_RING_SIZE] == -1);

  /* Step 120 frames forward on BOTH -> bit-identical RDRAM + CPU hashes! */
  for (int32_t f = F; f < F + 120; f += 1) {
    kn_input_t p0 = make_input(f, 0);
    kn_input_t p1 = make_input(f, 1);
    kn_rb_feed_input(&eng_host, 1, f + 2, p1);
    kn_rb_feed_input(&eng_guest, 0, f + 2, p0);
    kn_rb_feed_input(&eng_guest, 2, f + 2, post_seal); /* must be ignored due to preserved seal */
    assert(kn_rb_step(&eng_host, p0) == f + 1);
    assert(kn_rb_step(&eng_guest, p1) == f + 1);
  }
  const kn_page_checkpoint_t *ch = kn_rb_sample_confirmed_hash(&eng_host, F + 118);
  const kn_page_checkpoint_t *cg = kn_rb_sample_confirmed_hash(&eng_guest, F + 118);
  assert(ch != NULL && cg != NULL);
  assert(ch->rdram_hash == cg->rdram_hash && ch->cpu_hash == cg->cpu_hash);
  assert(kn_page_hash_first_diff(ch, cg) == -1);

  kn_rb_destroy(&eng_host);
  kn_rb_destroy(&eng_guest);
  kn_null_video_destroy_vtbl(&nv_h);
  kn_null_video_destroy_vtbl(&nv_g);
}

static void test_streaming_host_zero_delay(void) {
  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  kn_rb_engine_t eng;

  /* Ordinary rollback init MUST still reject delay_frames == 0 with num_players > 1. */
  assert(!kn_rb_init(&eng, nv, 55, 0, 2, 0, SSB64_SHA, false));

  /* Streaming init rejects invalid bounds but explicitly allows delay_frames == 0 for num_players > 1. */
  assert(!kn_rb_init_streaming(&eng, nv, 55, 0, 2, -1, SSB64_SHA, false));
  assert(!kn_rb_init_streaming(&eng, nv, 55, 0, 2, 13, SSB64_SHA, false));
  assert(!kn_rb_init_streaming(&eng, nv, 55, 0, 1, 1, SSB64_SHA, false));
  assert(kn_rb_init_streaming(&eng, nv, 55, 0, 2, 0, SSB64_SHA, false));
  assert(eng.streaming_host);
  assert(eng.delay_frames == 0);
  assert(eng.highest_contiguous[0] == -1 && eng.highest_contiguous[1] == -1);

  /* Step past 7-frame rollback edge depth without remote input stalls, then exercise late guest input + rollback. */
  for (int32_t f = 0; f < 16; f += 1) {
    assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1);
    int idx = f % KN_INPUT_RING_SIZE;
    assert(eng.applied_tag_value[idx] == f);
  }
  kn_input_t late_p2 = {0x8000u, 50, -25, 0, 0};
  assert(kn_rb_feed_input(&eng, 1, 14, late_p2) == 1);
  assert(kn_rb_step(&eng, make_input(16, 0)) == 17);
  assert(eng.rollback_count >= 1u);
  /* Stale remote frames outside ring window must never corrupt ring restore. */
  assert(kn_rb_feed_input(&eng, 1, 0, late_p2) == 0);
  assert(kn_rb_step(&eng, make_input(17, 0)) == 18);
  kn_rb_destroy(&eng);

  /* Sealing at frame 1 after >= KN_RING_SLOTS streaming frames must not trigger evicted-slot rollback (-2). */
  assert(kn_rb_init_streaming(&eng, nv, 56, 0, 2, 0, SSB64_SHA, false));
  kn_rb_feed_input(&eng, 1, 1, late_p2);
  kn_rb_feed_input(&eng, 1, 2, (kn_input_t){0, 0, 0, 0, 0});
  for (int32_t f = 0; f < 30; f += 1) assert(kn_rb_step(&eng, make_input(f, 0)) == f + 1);
  assert(kn_rb_seal_slot(&eng, 1, 1));
  assert(kn_rb_step(&eng, make_input(30, 0)) == 31);
  kn_rb_destroy(&eng);
  kn_null_video_destroy_vtbl(&nv);
}

static void test_resync_seal_wipe_mutant(void) {
  /* Mutant B: wiping sealed_at_frame across resync allows post-seal input -> MUST diverge! */
  kn_core_vtbl_t nv_h = kn_null_video_create_vtbl(), nv_g = kn_null_video_create_vtbl();
  kn_rb_engine_t eng_host, eng_guest;
  assert(kn_rb_init(&eng_host, nv_h, 41, 0, 3, 2, SSB64_SHA, false));
  assert(kn_rb_init(&eng_guest, nv_g, 41, 1, 3, 2, SSB64_SHA, false));
  for (int32_t f = 0; f < 2; f += 1) {
    kn_rb_feed_input(&eng_host, 2, f + 2, make_input(f, 2));
    kn_rb_feed_input(&eng_guest, 2, f + 2, make_input(f, 2));
  }
  assert(kn_rb_seal_slot(&eng_host, 2, 4) && kn_rb_seal_slot(&eng_guest, 2, 4));
  for (int32_t f = 0; f < 6; f += 1) {
    kn_rb_feed_input(&eng_host, 1, f + 2, make_input(f, 1));
    kn_rb_feed_input(&eng_guest, 0, f + 2, make_input(f, 0));
    assert(kn_rb_step(&eng_host, make_input(f, 0)) == f + 1);
    assert(kn_rb_step(&eng_guest, make_input(f, 1)) == f + 1);
  }
  uint32_t sz = kn_rb_export_snapshot(&eng_host, -1, NULL, 0u);
  uint8_t *snap = (uint8_t *)calloc(1, sz);
  assert(snap != NULL && kn_rb_export_snapshot(&eng_host, -1, snap, sz) == sz);
  assert(kn_rb_install_resync_snapshot(&eng_host, snap, sz) && kn_rb_install_resync_snapshot(&eng_guest, snap, sz));
  free(snap);

  eng_guest.sealed_at_frame[2] = -1; /* inject seal-wipe mutant */
  kn_input_t post_seal = {0x4000u, 80, -40, 0, 0};
  kn_rb_feed_input(&eng_guest, 2, 6, post_seal);
  kn_rb_feed_input(&eng_guest, 2, 7, post_seal);
  for (int32_t f = 6; f < 16; f += 1) {
    kn_rb_feed_input(&eng_host, 1, f + 2, make_input(f, 1));
    kn_rb_feed_input(&eng_guest, 0, f + 2, make_input(f, 0));
    kn_rb_feed_input(&eng_guest, 2, f + 2, post_seal);
    assert(kn_rb_step(&eng_host, make_input(f, 0)) == f + 1);
    assert(kn_rb_step(&eng_guest, make_input(f, 1)) == f + 1);
  }
  const kn_page_checkpoint_t *ch = kn_rb_sample_confirmed_hash(&eng_host, 14);
  const kn_page_checkpoint_t *cg = kn_rb_sample_confirmed_hash(&eng_guest, 14);
  assert(ch != NULL && cg != NULL);
  if (ch->rdram_hash == cg->rdram_hash && ch->cpu_hash == cg->cpu_hash) {
    fprintf(stderr, "K4 MUTANT FAILURE: seal-wipe after resync was NOT detected!\n");
    exit(2);
  }
  kn_rb_destroy(&eng_host);
  kn_rb_destroy(&eng_guest);
  kn_null_video_destroy_vtbl(&nv_h);
  kn_null_video_destroy_vtbl(&nv_g);
}

int main(int argc, char **argv) {
  bool mutant = (argc > 1 && strcmp(argv[1], "--mutant") == 0);
  test_page_hash_budget_and_diff();
  test_page_hash_zero_blind_bits();
  test_init_bounds_and_host_link();
  test_straight_vs_forced_rollbacks_parity(mutant);
  test_codex_core_safety_invariants();
  test_departed_slot_seals(mutant);
  test_snapshot_export_install_and_softfloat();
  test_classic_lockstep_zero_rollbacks_parity();
  test_resync_and_issue_677(mutant);
  test_streaming_host_zero_delay();
  if (mutant) test_resync_seal_wipe_mutant();
  printf("C11 v2 core native verification passed (mutant=%s).\n", mutant ? "true" : "false");
  return 0;
}
