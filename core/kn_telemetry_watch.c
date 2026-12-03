#include "kn_telemetry_watch.h"
#include <string.h>

static const kn_rom_watch_spec_t KN_KNOWN_WATCH_SPECS[] = {
    {
        /* Super Smash Bros. (US) */
        .rom_sha256 = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d",
        .scene_curr_addr = 0x0a4ad0u,
        .battle_scene_id = 0x16u,
        .stocks_base_addr = 0x0a4d33u,
        .player_stride = 0x74u,
    },
    {
        /* Smash Remix 2.0.0 */
        .rom_sha256 = "73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130",
        .scene_curr_addr = 0x0a4ad0u,
        .battle_scene_id = 0x16u,
        .stocks_base_addr = 0x0a4d33u,
        .player_stride = 0x74u,
    },
    {
        /* Smash Remix 2.0.1 */
        .rom_sha256 = "7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403",
        .scene_curr_addr = 0x0a4ad0u,
        .battle_scene_id = 0x16u,
        .stocks_base_addr = 0x0a4d33u,
        .player_stride = 0x74u,
    },
};

bool kn_telemetry_init(
    kn_telemetry_bridge_t *bridge,
    const char *rom_sha256,
    uint32_t attempt_id,
    bool allow_raw_live_reads) {
  if (!bridge) return false;
  memset(bridge, 0, sizeof(*bridge));
  bridge->attempt_id = attempt_id;
  bridge->allow_raw_live_reads = allow_raw_live_reads;
  bridge->last_published_frame = -1;
  for (int i = 0; i < KN_TELEMETRY_HISTORY; i += 1) {
    bridge->history[i].frame = -1;
  }
  if (!rom_sha256) return false;

  const size_t count = sizeof(KN_KNOWN_WATCH_SPECS) / sizeof(KN_KNOWN_WATCH_SPECS[0]);
  for (size_t i = 0; i < count; i += 1) {
    if (strcmp(KN_KNOWN_WATCH_SPECS[i].rom_sha256, rom_sha256) == 0) {
      bridge->spec = &KN_KNOWN_WATCH_SPECS[i];
      return true;
    }
  }
  /* Unknown ROM: runs normally with telemetry marked unavailable (D6). */
  bridge->spec = NULL;
  return false;
}

void kn_telemetry_sample_frame(
    kn_telemetry_bridge_t *bridge,
    int32_t frame,
    const uint8_t *rdram,
    uint32_t rdram_size) {
  if (!bridge || !bridge->spec || !rdram || frame < 0) return;
  const kn_rom_watch_spec_t *s = bridge->spec;
  if (s->scene_curr_addr >= rdram_size) return;

  kn_telemetry_sample_t *dst = &bridge->history[frame % KN_TELEMETRY_HISTORY];
  dst->attempt_id = bridge->attempt_id;
  dst->frame = frame;
  dst->scene_curr = rdram[s->scene_curr_addr];
  dst->in_battle = (dst->scene_curr == s->battle_scene_id);
  for (uint32_t p = 0; p < 4; p += 1) {
    uint32_t addr = s->stocks_base_addr + p * s->player_stride;
    dst->stocks[p] = (dst->in_battle && addr < rdram_size) ? (int8_t)rdram[addr] : (int8_t)-1;
  }
}

bool kn_telemetry_read_confirmed(
    const kn_telemetry_bridge_t *bridge,
    int32_t frame,
    int32_t confirmed_frame,
    kn_telemetry_sample_t *out) {
  if (!bridge || !bridge->spec || !out || frame < 0 || frame > confirmed_frame) return false;
  const kn_telemetry_sample_t *src = &bridge->history[frame % KN_TELEMETRY_HISTORY];
  if (src->frame != frame || src->attempt_id != bridge->attempt_id) return false;
  *out = *src;
  return true;
}

bool kn_telemetry_read_raw_live(
    const kn_telemetry_bridge_t *bridge,
    const uint8_t *rdram,
    uint32_t rdram_size,
    uint32_t addr,
    uint8_t *out_byte) {
  if (!bridge || !bridge->allow_raw_live_reads || !rdram || !out_byte || addr >= rdram_size) {
    return false;
  }
  *out_byte = rdram[addr];
  return true;
}
