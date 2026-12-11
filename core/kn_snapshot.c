/**
 * core/kn_snapshot.c — Versioned binary snapshot export & atomic admission install ('KNSS' v1).
 *
 * Kept separate from kn_rollback.c so standalone unit harnesses that compile only
 * kn_rollback.c continue linking cleanly without extra dependencies.
 */
#include "kn_rollback.h"
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define KN_SNAPSHOT_MAGIC 0x4B4E5353u /* 'KNSS' */
#define KN_SNAPSHOT_VERSION 1u
#define KN_SNAPSHOT_HEADER_BYTES (28u + (uint32_t)KN_HIDDEN_STATE_WORDS * 4u)

static void write_u16_le(uint8_t *dst, uint16_t v) {
  dst[0] = (uint8_t)(v & 0xffu);
  dst[1] = (uint8_t)((v >> 8) & 0xffu);
}

static void write_u32_le(uint8_t *dst, uint32_t v) {
  dst[0] = (uint8_t)(v & 0xffu);
  dst[1] = (uint8_t)((v >> 8) & 0xffu);
  dst[2] = (uint8_t)((v >> 16) & 0xffu);
  dst[3] = (uint8_t)((v >> 24) & 0xffu);
}

static uint16_t read_u16_le(const uint8_t *src) {
  return (uint16_t)(((uint16_t)src[0]) | ((uint16_t)src[1] << 8));
}

static uint32_t read_u32_le(const uint8_t *src) {
  return ((uint32_t)src[0]) | ((uint32_t)src[1] << 8) | ((uint32_t)src[2] << 16) | ((uint32_t)src[3] << 24);
}

uint32_t kn_rb_export_snapshot(
    const kn_rb_engine_t *eng,
    int32_t target_frame,
    uint8_t *out_buf,
    uint32_t max_size) {
  if (!eng) return 0u;
  int32_t frame = target_frame < 0 ? eng->current_frame : target_frame;
  if (frame < 0) return 0u;
  /* Issue #677: never export un-replayed mispredicted ring slots as authoritative state. */
  if (eng->pending_rollback_frame >= 0 && eng->pending_rollback_frame < frame) return 0u;

  const kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % KN_RING_SLOTS];
  if (slot->frame != frame || slot->cpu_size == 0u || slot->cpu_size > eng->cpu_max_size) return 0u;
  if (!slot->rdram_copy || !slot->cpu_copy || eng->rdram_size == 0u) return 0u;
  if (slot->hle_size != eng->hle_size) return 0u;
  if (slot->hle_size > 0u && !slot->hle_copy) return 0u;

  int32_t tag_frames[KN_INPUT_RING_SIZE];
  int32_t tag_values[KN_INPUT_RING_SIZE];
  uint16_t tag_count = 0u;
  for (int i = 0; i < KN_INPUT_RING_SIZE; i += 1) {
    int32_t tf = eng->applied_tag_frame[i];
    if (tf >= 0 && tf <= frame) {
      tag_frames[tag_count] = tf;
      tag_values[tag_count] = eng->applied_tag_value[i];
      tag_count += 1u;
    }
  }
  if (frame > 0 && tag_count == 0u) return 0u;

  uint64_t total64 = (uint64_t)KN_SNAPSHOT_HEADER_BYTES +
                     (uint64_t)eng->rdram_size +
                     (uint64_t)slot->cpu_size +
                     (uint64_t)slot->hle_size +
                     (uint64_t)tag_count * 8u;
  if (total64 > (uint64_t)UINT32_MAX) return 0u;
  uint32_t total_size = (uint32_t)total64;

  if (out_buf == NULL || max_size == 0u) return total_size;
  if (max_size < total_size) return 0u;

  write_u32_le(out_buf + 0u, KN_SNAPSHOT_MAGIC);
  write_u32_le(out_buf + 4u, KN_SNAPSHOT_VERSION);
  write_u32_le(out_buf + 8u, (uint32_t)frame);
  write_u32_le(out_buf + 12u, eng->rdram_size);
  write_u32_le(out_buf + 16u, slot->cpu_size);
  write_u32_le(out_buf + 20u, slot->hle_size);
  out_buf[24] = slot->softfloat_rounding_mode;
  out_buf[25] = slot->softfloat_exception_flags;
  write_u16_le(out_buf + 26u, tag_count);

  uint32_t off = 28u;
  for (int i = 0; i < KN_HIDDEN_STATE_WORDS; i += 1) {
    write_u32_le(out_buf + off, slot->hidden_words[i]);
    off += 4u;
  }

  memcpy(out_buf + off, slot->rdram_copy, eng->rdram_size);
  off += eng->rdram_size;
  memcpy(out_buf + off, slot->cpu_copy, slot->cpu_size);
  off += slot->cpu_size;
  if (slot->hle_size > 0u) {
    memcpy(out_buf + off, slot->hle_copy, slot->hle_size);
    off += slot->hle_size;
  }
  for (uint16_t i = 0u; i < tag_count; i += 1u) {
    write_u32_le(out_buf + off, (uint32_t)tag_frames[i]);
    off += 4u;
  }
  for (uint16_t i = 0u; i < tag_count; i += 1u) {
    write_u32_le(out_buf + off, (uint32_t)tag_values[i]);
    off += 4u;
  }
  return total_size;
}

bool kn_rb_install_snapshot(kn_rb_engine_t *eng, const uint8_t *buf, uint32_t size) {
  if (!eng || !buf || size < KN_SNAPSHOT_HEADER_BYTES) return false;

  uint32_t magic = read_u32_le(buf + 0u);
  uint32_t version = read_u32_le(buf + 4u);
  int32_t snapshot_frame = (int32_t)read_u32_le(buf + 8u);
  uint32_t rdram_size = read_u32_le(buf + 12u);
  uint32_t cpu_size = read_u32_le(buf + 16u);
  uint32_t hle_size = read_u32_le(buf + 20u);
  uint8_t sf_rm = buf[24];
  uint8_t sf_ef = buf[25];
  uint16_t tag_count = read_u16_le(buf + 26u);

  if (magic != KN_SNAPSHOT_MAGIC || version != KN_SNAPSHOT_VERSION) return false;
  if (snapshot_frame < 0) return false;
  if (rdram_size == 0u || rdram_size != eng->rdram_size) return false;
  if (cpu_size == 0u || cpu_size > eng->cpu_max_size) return false;
  if (hle_size != eng->hle_size) return false;
  if (tag_count > (uint16_t)KN_INPUT_RING_SIZE) return false;
  if (snapshot_frame > 0 && tag_count == 0u) return false;

  uint64_t expected64 = (uint64_t)KN_SNAPSHOT_HEADER_BYTES +
                        (uint64_t)rdram_size +
                        (uint64_t)cpu_size +
                        (uint64_t)hle_size +
                        (uint64_t)tag_count * 8u;
  if (expected64 != (uint64_t)size) return false;

  uint32_t hidden_words[KN_HIDDEN_STATE_WORDS];
  uint32_t off = 28u;
  for (int i = 0; i < KN_HIDDEN_STATE_WORDS; i += 1) {
    hidden_words[i] = read_u32_le(buf + off);
    off += 4u;
  }

  const uint8_t *rdram_ptr = buf + off;
  off += rdram_size;
  const uint8_t *cpu_ptr = buf + off;
  off += cpu_size;
  const uint8_t *hle_ptr = hle_size > 0u ? (buf + off) : NULL;
  off += hle_size;

  int32_t tag_frames[KN_INPUT_RING_SIZE];
  int32_t tag_values[KN_INPUT_RING_SIZE];
  for (uint16_t i = 0u; i < tag_count; i += 1u) {
    tag_frames[i] = (int32_t)read_u32_le(buf + off);
    if (tag_frames[i] < 0 || tag_frames[i] > snapshot_frame) return false;
    off += 4u;
  }
  for (uint16_t i = 0u; i < tag_count; i += 1u) {
    tag_values[i] = (int32_t)read_u32_le(buf + off);
    off += 4u;
  }

  return kn_rb_admission_install_sf(
      eng,
      snapshot_frame,
      rdram_ptr,
      rdram_size,
      cpu_ptr,
      cpu_size,
      hidden_words,
      hle_ptr,
      hle_size,
      tag_count > 0u ? tag_frames : NULL,
      tag_count > 0u ? tag_values : NULL,
      (size_t)tag_count,
      sf_rm,
      sf_ef);
}

bool kn_rb_install_resync_snapshot(kn_rb_engine_t *eng, const uint8_t *buf, uint32_t size) {
  if (!eng) return false;
  int32_t saved_sealed[KN_MAX_PLAYERS];
  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    saved_sealed[p] = eng->sealed_at_frame[p];
  }

  if (!kn_rb_install_snapshot(eng, buf, size)) return false;

  for (int p = 0; p < KN_MAX_PLAYERS; p += 1) {
    eng->sealed_at_frame[p] = saved_sealed[p];
  }

  const kn_input_t neutral = {0, 0, 0, 0, 0};
  int32_t sf = eng->current_frame;
  for (int p = 0; p < eng->num_players; p += 1) {
    for (int32_t f = sf; f < sf + eng->delay_frames; f += 1) {
      if (eng->sealed_at_frame[p] >= 0 && f >= eng->sealed_at_frame[p]) break;
      int idx = f % KN_INPUT_RING_SIZE;
      eng->input_frame_tag[p][idx] = f;
      eng->inputs[p][idx] = neutral;
      if (eng->highest_contiguous[p] == f - 1) {
        eng->highest_contiguous[p] = f;
      }
    }
  }

  kn_page_hash_ring_init(&eng->page_hashes);
  eng->pending_rollback_frame = -1;
  eng->edge_stall_ticks = 0u;
  return true;
}
