/* ROM-free ASan/UBSan regression for CVE-2025-9688 in write_is_viewer. */
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifdef KN_IS_VIEWER_UPSTREAM
#include "api/callbacks.h"
#include "device/cart/is_viewer.h"
#else
#define IS_BUFFER_SIZE 0x1000
#define M64MSG_WARNING 2
struct is_viewer {
  char data[IS_BUFFER_SIZE];
  char output_buffer[IS_BUFFER_SIZE];
  uint32_t buffer_pos;
};
static void DebugMessage(int level, const char *message, ...);
static void poweron_is_viewer(struct is_viewer *v) {
  memset(v->data, 0, IS_BUFFER_SIZE);
  memset(v->output_buffer, 0, IS_BUFFER_SIZE);
  v->buffer_pos = 0;
}
#ifndef KN_IS_VIEWER_GUARD_EXPR
#error "KN_IS_VIEWER_GUARD_EXPR must be supplied from patch"
#endif
static void write_is_viewer(void *opaque, uint32_t address, uint32_t value, uint32_t mask) {
  struct is_viewer *is_viewer = (struct is_viewer *)opaque;
  address &= UINT32_C(0x00000fff);
  uint32_t word = value & mask;
  if (address == 0x14 && word > 0) {
    if (KN_IS_VIEWER_GUARD_EXPR) {
      memset(is_viewer->output_buffer, 0, IS_BUFFER_SIZE);
      is_viewer->buffer_pos = 0;
      DebugMessage(M64MSG_WARNING, "IS64: prevented integer overflow, cleared buffer");
      return;
    }
    memcpy(&is_viewer->output_buffer[is_viewer->buffer_pos], &is_viewer->data[0x20], word);
    is_viewer->buffer_pos += word;
  }
}
#endif

static unsigned warnings;
void DebugMessage(int level, const char *message, ...) {
  (void)message;
  assert(level == M64MSG_WARNING);
  ++warnings;
}

static void assert_rejected(uint32_t pos, uint32_t count) {
  struct is_viewer viewer;
  poweron_is_viewer(&viewer);
  memset(viewer.data, 'x', sizeof(viewer.data));
  memset(viewer.output_buffer, 'y', sizeof(viewer.output_buffer));
  viewer.buffer_pos = pos;
  unsigned before = warnings;
  write_is_viewer(&viewer, 0x14, count, UINT32_MAX);
  assert(warnings == before + 1);
  assert(viewer.buffer_pos == 0);
  for (size_t i = 0; i < IS_BUFFER_SIZE; ++i) {
    assert(viewer.output_buffer[i] == 0);
    assert(viewer.data[i] == 'x');
  }
}

int main(void) {
  struct is_viewer viewer;
  poweron_is_viewer(&viewer);
  memcpy(viewer.data + 0x20, "abcd", 4);
  write_is_viewer(&viewer, 0x14, 0xffff0004U, 0xffffU);
  write_is_viewer(&viewer, 0x14, 4U, UINT32_MAX);
  assert(viewer.buffer_pos == 8 && memcmp(viewer.output_buffer, "abcdabcd", 8) == 0);
  write_is_viewer(&viewer, 0x14, UINT32_MAX, 0U);
  assert(viewer.buffer_pos == 8 && warnings == 0);

  poweron_is_viewer(&viewer);
  memset(viewer.data + 0x20, 'a', 32);
  viewer.buffer_pos = IS_BUFFER_SIZE - 32;
  write_is_viewer(&viewer, 0x14, 32U, UINT32_MAX);
  assert(viewer.buffer_pos == IS_BUFFER_SIZE);
  assert(memcmp(viewer.output_buffer + IS_BUFFER_SIZE - 32, viewer.data + 0x20, 32) == 0);
  assert(warnings == 0);

  poweron_is_viewer(&viewer);
  memset(viewer.data + 0x20, 'b', IS_BUFFER_SIZE - 0x20U);
  write_is_viewer(&viewer, 0x14, IS_BUFFER_SIZE - 0x20U, UINT32_MAX);
  assert(viewer.buffer_pos == IS_BUFFER_SIZE - 0x20U && warnings == 0);
  assert(memcmp(viewer.output_buffer, viewer.data + 0x20, IS_BUFFER_SIZE - 0x20U) == 0);

  /* Boundary and uint32 wraparound operand pairs that must all be rejected. */
  const uint32_t cases[][2] = {
      {0U, IS_BUFFER_SIZE - 0x20U + 1U}, {0U, IS_BUFFER_SIZE},
      {IS_BUFFER_SIZE, 1U},              {0U, IS_BUFFER_SIZE + 1U},   {IS_BUFFER_SIZE + 1U, 1U},
      {1U, UINT32_MAX},                  {0x100U, 0xffffff00U},       {0x100U, 0xfffffff0U},
      {0x800U, 0xfffff800U},             {UINT32_MAX, 1U},              {UINT32_MAX, UINT32_MAX},
      {0x80000000U, 0x80000000U},        {0x80000001U, 0x80000000U},
  };
  const size_t n = sizeof(cases) / sizeof(cases[0]);
  for (size_t i = 0; i < n; ++i) {
    assert_rejected(cases[i][0], cases[i][1]);
  }
  printf("PASS: normal/masked/zero/boundary writes and %zu rejected cases\n", n);
  return 0;
}
