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
  uint8_t save_in[16] = {0xde, 0xad, 0xbe, 0xef};
  uint8_t save_out[16] = {0};
  assert(host_vtbl.write_session_save(host_vtbl.ctx, save_in, sizeof(save_in)) == 0);
  assert(host_vtbl.read_session_save(host_vtbl.ctx, save_out, sizeof(save_out)) == sizeof(save_in));
  assert(memcmp(save_in, save_out, sizeof(save_in)) == 0);
  kn_host_destroy_vtbl(&host_vtbl);

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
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

  /* Unknown ROM runs normally with telemetry marked unavailable. */
  assert(kn_rb_init(&straight, nv_straight, 9, 0, 1, 0, UNKNOWN_SHA, false));
  assert(straight.telemetry.spec == NULL);
  assert(kn_rb_step(&straight, make_input(0, 0)) == 1);
  assert(!kn_telemetry_read_confirmed(&straight.telemetry, 1, 1, &sample));
  kn_rb_destroy(&straight);

  kn_null_video_destroy_vtbl(&nv_straight);
  kn_null_video_destroy_vtbl(&nv_rollback);
}

int main(int argc, char **argv) {
  bool mutant = (argc > 1 && strcmp(argv[1], "--mutant") == 0);
  test_page_hash_budget_and_diff();
  test_init_bounds_and_host_link();
  test_straight_vs_forced_rollbacks_parity(mutant);
  printf("C11 v2 core native verification passed (mutant=%s).\n", mutant ? "true" : "false");
  return 0;
}
