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

static inline uint64_t kn_read_u64_le(const uint8_t *p) {
  uint64_t v = 0u;
  memcpy(&v, p, sizeof(v));
  return v;
}

static inline uint64_t kn_rotl64(uint64_t x, unsigned int r) {
  return (x << r) | (x >> (64u - r));
}

static inline uint64_t kn_mix64(uint64_t x) {
  x ^= x >> 33;
  x *= UINT64_C(0xff51afd7ed558ccd);
  x ^= x >> 33;
  x *= UINT64_C(0xc4ceb9fe1a85ec53);
  x ^= x >> 33;
  return x;
}

/* Single-pass 4-way unrolled 64-bit word hash with bijective rotations (zero blind bits). */
static uint32_t kn_hash_fast_32(const uint8_t *data, size_t len) {
  if (!data) return 2166136261u;
  const uint64_t k1 = UINT64_C(0x9e3779b185ebca87);
  const uint64_t k2 = UINT64_C(0xc2b2ae3d27d4eb4f);
  const uint64_t k3 = UINT64_C(0x165667b19e3779f9);
  const uint64_t k4 = UINT64_C(0x85ebca77c2b2ae63);
  uint64_t h0 = k1 ^ (uint64_t)len;
  uint64_t h1 = k2;
  uint64_t h2 = k3;
  uint64_t h3 = k4;

  size_t i = 0;
  for (; i + 32u <= len; i += 32u) {
    h0 = kn_rotl64(h0 ^ (kn_read_u64_le(data + i) * k1), 27) * k2;
    h1 = kn_rotl64(h1 ^ (kn_read_u64_le(data + i + 8u) * k2), 31) * k3;
    h2 = kn_rotl64(h2 ^ (kn_read_u64_le(data + i + 16u) * k3), 29) * k4;
    h3 = kn_rotl64(h3 ^ (kn_read_u64_le(data + i + 24u) * k4), 33) * k1;
  }
  uint64_t h = kn_mix64(h0) ^ kn_rotl64(kn_mix64(h1), 17) ^ kn_rotl64(kn_mix64(h2), 31) ^ kn_rotl64(kn_mix64(h3), 47);
  for (; i + 8u <= len; i += 8u) {
    h = kn_rotl64(h ^ (kn_read_u64_le(data + i) * k1), 27) * k2;
  }
  for (; i < len; i += 1u) {
    h = kn_rotl64(h ^ ((uint64_t)data[i] * k3), 11) * k4;
  }
  h = kn_mix64(h ^ (uint64_t)len);
  return (uint32_t)(h ^ (h >> 32));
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
  slot->cpu_hash = kn_hash_fast_32(cpu_buf, cpu_size);

  uint32_t pages = rdram_size / KN_PAGE_SIZE;
  if (pages > KN_MAX_RDRAM_PAGES) pages = KN_MAX_RDRAM_PAGES;
  slot->page_count = pages;

  /* Single-pass 8 MiB RDRAM scan: hash each 4 KiB page and fold into full rdram_hash. */
  uint32_t full = 2166136261u;
  for (uint32_t p = 0; p < pages; p += 1) {
    uint32_t ph = kn_hash_fast_32(rdram + ((size_t)p * KN_PAGE_SIZE), KN_PAGE_SIZE);
    slot->page_hashes[p] = ph;
    full ^= ph;
    full *= 16777619u;
  }
  uint32_t covered = pages * KN_PAGE_SIZE;
  if (covered < rdram_size) {
    full ^= kn_hash_fast_32(rdram + covered, rdram_size - covered);
    full *= 16777619u;
  }
  slot->rdram_hash = full;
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
