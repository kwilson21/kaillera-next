import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { KNOWN_ROMS, findKnownRom } from '../../shared/roms/known-roms.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const TELEMETRY_DRIVER_C = `
#include "kn_core_abi.h"
#include "kn_rollback.h"
#include "kn_telemetry_watch.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);

static const char *SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d";
static const char *REMIX_201_SHA = "7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403";
static const char *REMIX_200_SHA = "73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130";
static const char *UNKNOWN_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

static void write_n64_u8(uint8_t *rdram, uint32_t addr, uint8_t val) {
  rdram[addr ^ 3u] = val;
}

int main(void) {
  uint32_t rdram_size = 1024u * 1024u;
  uint8_t *rdram = (uint8_t *)calloc(1, rdram_size);
  assert(rdram != NULL);

  /* 1. Verified ROM SHA-256 keying (SSB64 US & Smash Remix 2.0.1). */
  kn_telemetry_bridge_t bridge;
  assert(kn_telemetry_init(&bridge, SSB64_SHA, 11u, false));
  assert(bridge.spec != NULL);

  /* Menu scene (0x10 != 0x16): in_battle must be false and all stocks == -1. */
  write_n64_u8(rdram, 0x0a4ad0u, 0x10u);
  write_n64_u8(rdram, 0x0a4d33u + 0u * 0x74u, 4u);
  kn_telemetry_sample_frame(&bridge, 10, rdram, rdram_size);

  kn_telemetry_sample_t out;
  /* Speculative frame (10 > confirmed 9) MUST NOT publish. */
  assert(!kn_telemetry_read_confirmed(&bridge, 10, 9, &out));
  /* Confirmed frame (10 <= confirmed 10) publishes exact non-battle state. */
  assert(kn_telemetry_read_confirmed(&bridge, 10, 10, &out));
  assert(out.attempt_id == 11u);
  assert(out.frame == 10);
  assert(out.scene_curr == 0x10u);
  assert(!out.in_battle);
  assert(out.stocks[0] == -1 && out.stocks[1] == -1 && out.stocks[2] == -1 && out.stocks[3] == -1);

  /* 2. Battle scene (0x16) + replay overwrite BEFORE confirmation. */
  write_n64_u8(rdram, 0x0a4ad0u, 0x16u);
  write_n64_u8(rdram, 0x0a4d33u + 0u * 0x74u, 3u);
  write_n64_u8(rdram, 0x0a4d33u + 1u * 0x74u, 4u);
  write_n64_u8(rdram, 0x0a4d33u + 2u * 0x74u, 2u);
  write_n64_u8(rdram, 0x0a4d33u + 3u * 0x74u, 1u);
  /* Initial speculative prediction at frame 20. */
  kn_telemetry_sample_frame(&bridge, 20, rdram, rdram_size);
  assert(!kn_telemetry_read_confirmed(&bridge, 20, 15, &out));

  /* Rollback replay overwrites frame 20 before frame 20 is confirmed (P1 survives with 4 stocks). */
  write_n64_u8(rdram, 0x0a4d33u + 0u * 0x74u, 4u);
  kn_telemetry_sample_frame(&bridge, 20, rdram, rdram_size);
  assert(kn_telemetry_read_confirmed(&bridge, 20, 20, &out));
  assert(out.in_battle);
  assert(out.stocks[0] == 4);
  assert(out.stocks[1] == 4);
  assert(out.stocks[2] == 2);
  assert(out.stocks[3] == 1);

  /* 3. Raw live RAM reads blocked when allow_raw_live_reads == false, allowed ONLY when true. */
  uint8_t raw_byte = 0u;
  assert(!kn_telemetry_read_raw_live(&bridge, rdram, rdram_size, 0x0a4ad0u, &raw_byte));

  kn_telemetry_bridge_t lab_bridge;
  assert(kn_telemetry_init(&lab_bridge, REMIX_201_SHA, 12u, true));
  assert(lab_bridge.spec != NULL);
  assert(kn_telemetry_read_raw_live(&lab_bridge, rdram, rdram_size, 0x0a4ad0u, &raw_byte));
  assert(raw_byte == 0x16u);

  /* 4. Verified Smash Remix 2.0.0 telemetry enabled; arbitrary unknown ROM runs cleanly with telemetry unavailable. */
  assert(kn_telemetry_init(&bridge, REMIX_200_SHA, 13u, false));
  assert(bridge.spec != NULL);
  kn_telemetry_sample_frame(&bridge, 1, rdram, rdram_size);
  assert(kn_telemetry_read_confirmed(&bridge, 1, 1, &out));
  assert(out.in_battle);
  assert(out.stocks[0] == 4);

  assert(!kn_telemetry_init(&bridge, UNKNOWN_SHA, 13u, false));
  assert(bridge.spec == NULL);
  kn_telemetry_sample_frame(&bridge, 1, rdram, rdram_size);
  assert(!kn_telemetry_read_confirmed(&bridge, 1, 1, &out));

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  kn_rb_engine_t eng;
  assert(kn_rb_init(&eng, nv, 14u, 0, 1, 0, UNKNOWN_SHA, false));
  assert(eng.telemetry.spec == NULL);
  kn_input_t inp = {0x8000u, 10, -10, 0, 0};
  for (int f = 0; f < 30; f += 1) {
    assert(kn_rb_step(&eng, inp) == f + 1);
  }
  assert(!kn_telemetry_read_confirmed(&eng.telemetry, 15, 30, &out));

  kn_rb_destroy(&eng);
  kn_null_video_destroy_vtbl(&nv);
  free(rdram);
  printf("C-TELEMETRY-CONFIRMED verification passed.\\n");
  return 0;
}
`;

test('C-TELEMETRY-CONFIRMED (TS registry): ROM SHA-256 keyed, unverified/unknown ROMs yield null telemetry', () => {
  const ssb = findKnownRom('15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d');
  assert.ok(ssb);
  assert.equal(ssb.gameId, 'ssb64');
  assert.deepEqual(ssb.telemetry, {
    sceneCurrAddr: 0x0a4ad0,
    stocksBaseAddr: 0x0a4d33,
    playerStride: 0x74,
    battleSceneId: 0x16,
  });

  // Prefix 'S' normalization matches legacy ROM hash strings cleanly
  const ssbPrefixed = findKnownRom('S15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d');
  assert.deepEqual(ssbPrefixed, ssb);

  const remix201 = findKnownRom('7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403');
  assert.ok(remix201);
  assert.ok(remix201.telemetry !== null);

  // Smash Remix 2.0.0 shares verified SSB64 US telemetry addresses (scene_curr + stocks)
  const remix200 = findKnownRom('73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130');
  assert.ok(remix200);
  assert.deepEqual(remix200.telemetry, ssb.telemetry);

  // Arbitrary unknown ROM -> null without throwing
  assert.equal(findKnownRom('deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), null);
  assert.ok(KNOWN_ROMS.length >= 3);
});

test('C-TELEMETRY-CONFIRMED (C11 bridge): confirmed-history only, replay overwrite, scene_curr gating, unknown ROM safe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-telemetry-c11-'));
  const driverPath = join(dir, 'telemetry_driver.c');
  const binPath = join(dir, 'telemetry_driver');

  try {
    writeFileSync(driverPath, TELEMETRY_DRIVER_C, 'utf8');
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
        resolve(ROOT, 'core/kn_host_null_video.c'),
        driverPath,
        '-o',
        binPath,
      ],
      { stdio: 'pipe' },
    );

    const out = execFileSync(binPath, [], { encoding: 'utf8' });
    assert.match(out, /C-TELEMETRY-CONFIRMED verification passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
