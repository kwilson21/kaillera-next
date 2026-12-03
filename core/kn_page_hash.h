#ifndef KN_PAGE_HASH_H
#define KN_PAGE_HASH_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define KN_PAGE_SIZE 4096u
#define KN_MAX_RDRAM_PAGES 2048u /* 8 MiB / 4 KiB = 2048 pages */
#define KN_PAGE_HASH_CHECKPOINTS 5u
/* 5 checkpoints * 2048 pages * 4 bytes = 40,960 bytes (40 KiB exact RAM budget, D14/G9). */

typedef struct {
  int32_t frame;
  uint32_t rdram_hash;
  uint32_t cpu_hash;
  uint32_t page_count;
  uint32_t page_hashes[KN_MAX_RDRAM_PAGES];
} kn_page_checkpoint_t;

typedef struct {
  uint32_t head;
  kn_page_checkpoint_t slots[KN_PAGE_HASH_CHECKPOINTS];
} kn_page_hash_ring_t;

uint32_t kn_fnv1a_32(const uint8_t *data, size_t len);
void kn_page_hash_ring_init(kn_page_hash_ring_t *ring);

/**
 * Sample full RDRAM hash, separate CPU hash, and 4 KiB per-page hashes into the
 * 5-checkpoint ring (total page-hash storage strictly 40 KiB).
 */
const kn_page_checkpoint_t *kn_page_hash_sample(
    kn_page_hash_ring_t *ring,
    int32_t frame,
    const uint8_t *rdram,
    uint32_t rdram_size,
    const uint8_t *cpu_buf,
    uint32_t cpu_size);

/** Find checkpoint by confirmed frame, or NULL if evicted. */
const kn_page_checkpoint_t *kn_page_hash_find(const kn_page_hash_ring_t *ring, int32_t frame);

/** Compare two checkpoints and return first differing 4 KiB page index, or -1 if identical. */
int32_t kn_page_hash_first_diff(const kn_page_checkpoint_t *a, const kn_page_checkpoint_t *b);

#ifdef __cplusplus
}
#endif

#endif /* KN_PAGE_HASH_H */
