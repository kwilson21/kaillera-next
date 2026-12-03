#include "kn_page_hash.h"
#include <string.h>

uint32_t kn_fnv1a_32(const uint8_t *data, size_t len) {
  uint32_t h = 2166136261u;
  if (!data) return h;
  for (size_t i = 0; i < len; i += 1) {
    h ^= (uint32_t)data[i];
    h *= 16777619u;
  }
  return h;
}

void kn_page_hash_ring_init(kn_page_hash_ring_t *ring) {
  if (!ring) return;
  memset(ring, 0, sizeof(*ring));
  for (uint32_t i = 0; i < KN_PAGE_HASH_CHECKPOINTS; i += 1) {
    ring->slots[i].frame = -1;
  }
}

const kn_page_checkpoint_t *kn_page_hash_sample(
    kn_page_hash_ring_t *ring,
    int32_t frame,
    const uint8_t *rdram,
    uint32_t rdram_size,
    const uint8_t *cpu_buf,
    uint32_t cpu_size) {
  if (!ring || !rdram || rdram_size == 0) return NULL;
  kn_page_checkpoint_t *slot = &ring->slots[ring->head % KN_PAGE_HASH_CHECKPOINTS];
  ring->head = (ring->head + 1u) % KN_PAGE_HASH_CHECKPOINTS;

  slot->frame = frame;
  slot->rdram_hash = kn_fnv1a_32(rdram, rdram_size);
  slot->cpu_hash = kn_fnv1a_32(cpu_buf, cpu_size);

  uint32_t pages = rdram_size / KN_PAGE_SIZE;
  if (pages > KN_MAX_RDRAM_PAGES) pages = KN_MAX_RDRAM_PAGES;
  slot->page_count = pages;

  for (uint32_t p = 0; p < pages; p += 1) {
    slot->page_hashes[p] = kn_fnv1a_32(rdram + ((size_t)p * KN_PAGE_SIZE), KN_PAGE_SIZE);
  }
  return slot;
}

const kn_page_checkpoint_t *kn_page_hash_find(const kn_page_hash_ring_t *ring, int32_t frame) {
  if (!ring || frame < 0) return NULL;
  for (uint32_t i = 0; i < KN_PAGE_HASH_CHECKPOINTS; i += 1) {
    if (ring->slots[i].frame == frame) return &ring->slots[i];
  }
  return NULL;
}

int32_t kn_page_hash_first_diff(const kn_page_checkpoint_t *a, const kn_page_checkpoint_t *b) {
  if (!a || !b) return -1;
  uint32_t n = a->page_count < b->page_count ? a->page_count : b->page_count;
  for (uint32_t i = 0; i < n; i += 1) {
    if (a->page_hashes[i] != b->page_hashes[i]) return (int32_t)i;
  }
  if (a->page_count != b->page_count) return (int32_t)n;
  return -1;
}
