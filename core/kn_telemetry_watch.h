#ifndef KN_TELEMETRY_WATCH_H
#define KN_TELEMETRY_WATCH_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define KN_TELEMETRY_MAX_FIELDS 8
#define KN_TELEMETRY_HISTORY 64

typedef struct {
  const char *rom_sha256;
  uint32_t scene_curr_addr;
  uint8_t battle_scene_id;
  uint32_t stocks_base_addr;
  uint32_t player_stride;
} kn_rom_watch_spec_t;

typedef struct {
  uint32_t attempt_id;
  int32_t frame;
  uint8_t scene_curr;
  bool in_battle;
  int8_t stocks[4];
} kn_telemetry_sample_t;

typedef struct {
  const kn_rom_watch_spec_t *spec; /* NULL for unknown ROMs (run normally, telemetry unavailable) */
  bool allow_raw_live_reads;       /* True ONLY for local /demo.html lab & menu-autopilot (D6) */
  uint32_t attempt_id;
  int32_t last_published_frame;
  kn_telemetry_sample_t history[KN_TELEMETRY_HISTORY];
} kn_telemetry_bridge_t;

/** Initialize bridge keyed strictly by verified ROM SHA-256 (D6). */
bool kn_telemetry_init(
    kn_telemetry_bridge_t *bridge,
    const char *rom_sha256,
    uint32_t attempt_id,
    bool allow_raw_live_reads);

/** Sample from RDRAM at `(attempt_id, frame)`; replaces entry on replay. */
void kn_telemetry_sample_frame(
    kn_telemetry_bridge_t *bridge,
    int32_t frame,
    const uint8_t *rdram,
    uint32_t rdram_size);

/**
 * Publish strictly from confirmed history (`frame <= confirmed_frame`, D6).
 * Returns true and writes sample if a confirmed entry exists for `frame`.
 */
bool kn_telemetry_read_confirmed(
    const kn_telemetry_bridge_t *bridge,
    int32_t frame,
    int32_t confirmed_frame,
    kn_telemetry_sample_t *out);

/** Raw live RAM read — strictly gated to local /demo.html lab & menu-autopilot. */
bool kn_telemetry_read_raw_live(
    const kn_telemetry_bridge_t *bridge,
    const uint8_t *rdram,
    uint32_t rdram_size,
    uint32_t addr,
    uint8_t *out_byte);

#ifdef __cplusplus
}
#endif

#endif /* KN_TELEMETRY_WATCH_H */
