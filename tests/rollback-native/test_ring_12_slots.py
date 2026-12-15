"""C-RING-12-SLOTS native contract tests for the v2 12-slot full-copy split-rdram ring.

Compiles ONLY v2 `core/` sources (`kn_rollback.c`, `kn_snapshot.c`, `kn_neural_predictor.c`,
`kn_page_hash.c`, `kn_telemetry_watch.c`, `kn_host_null_video.c`) with `cc -std=c11 -shared -fPIC`
into a temporary `.so` (never touching frozen `build/kn_rollback/`).
"""

from __future__ import annotations

from collections.abc import Callable
import ctypes
import pathlib
import shutil
import subprocess
import tempfile

import pytest

_ROOT = pathlib.Path(__file__).resolve().parents[2]
_CORE_DIR = _ROOT / "core"
_CORE_SOURCES = (
    "kn_rollback.c",
    "kn_snapshot.c",
    "kn_neural_predictor.c",
    "kn_page_hash.c",
    "kn_telemetry_watch.c",
    "kn_host_null_video.c",
)

_C_SHIM = r"""
#include "kn_core_abi.h"
#include "kn_page_hash.h"
#include "kn_rollback.h"
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);

_Static_assert(KN_RING_SLOTS == 12, "KN_RING_SLOTS must be 12");
_Static_assert(KN_MAX_DELAY == 12, "KN_MAX_DELAY must be 12");
_Static_assert(KN_MIN_DELAY == 1, "KN_MIN_DELAY must be 1");
_Static_assert(KN_SOLO_DELAY == 0, "KN_SOLO_DELAY must be 0");
_Static_assert(KN_EDGE_STALL_DEPTH == 7, "KN_EDGE_STALL_DEPTH must be 7");
_Static_assert(KN_MAX_VISIBLE_RB == 7, "KN_MAX_VISIBLE_RB must be 7");

void kn_test_abi_constants(int32_t out6[6]) {
  out6[0] = KN_RING_SLOTS;
  out6[1] = KN_MAX_DELAY;
  out6[2] = KN_MIN_DELAY;
  out6[3] = KN_SOLO_DELAY;
  out6[4] = KN_EDGE_STALL_DEPTH;
  out6[5] = KN_MAX_VISIBLE_RB;
}

typedef struct {
  kn_core_vtbl_t vtbl;
  kn_rb_engine_t eng;
} kn_test_session_t;

kn_test_session_t *kn_test_session_create(int local_slot, int num_players, int delay_frames) {
  kn_test_session_t *s = (kn_test_session_t *)calloc(1, sizeof(kn_test_session_t));
  if (!s) return NULL;
  s->vtbl = kn_null_video_create_vtbl();
  if (!kn_rb_init(&s->eng, s->vtbl, 42u, local_slot, num_players, delay_frames,
                  "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d", false)) {
    kn_null_video_destroy_vtbl(&s->vtbl);
    free(s);
    return NULL;
  }
  return s;
}

void kn_test_session_destroy(kn_test_session_t *s) {
  if (!s) return;
  kn_rb_destroy(&s->eng);
  kn_null_video_destroy_vtbl(&s->vtbl);
  free(s);
}

int kn_test_step(kn_test_session_t *s, uint16_t buttons, int8_t lx, int8_t ly, int8_t cx, int8_t cy) {
  kn_input_t inp = {buttons, lx, ly, cx, cy};
  return kn_rb_step(&s->eng, inp);
}

int kn_test_feed_input(kn_test_session_t *s, int slot, int32_t frame, uint16_t buttons, int8_t lx, int8_t ly, int8_t cx, int8_t cy) {
  kn_input_t inp = {buttons, lx, ly, cx, cy};
  return kn_rb_feed_input(&s->eng, slot, frame, inp);
}

int32_t kn_test_current_frame(const kn_test_session_t *s) { return s->eng.current_frame; }
int32_t kn_test_delay_frames(const kn_test_session_t *s) { return s->eng.delay_frames; }
uint32_t kn_test_rollback_count(const kn_test_session_t *s) { return s->eng.rollback_count; }
uint32_t kn_test_replay_frames(const kn_test_session_t *s) { return s->eng.replay_frames; }
uint32_t kn_test_max_rollback_depth(const kn_test_session_t *s) { return s->eng.max_rollback_depth; }
uint32_t kn_test_mispredict_count(const kn_test_session_t *s) { return s->eng.mispredict_count; }
int32_t kn_test_ring_slot_frame(const kn_test_session_t *s, int idx) {
  if (idx < 0 || idx >= KN_RING_SLOTS) return -999;
  return s->eng.ring[idx].frame;
}

bool kn_test_seek_ring_frame(kn_test_session_t *s, int32_t target_frame) {
  return kn_rb_seek_ring_frame(&s->eng, target_frame);
}

bool kn_test_get_applied_tag(const kn_test_session_t *s, int32_t frame, int32_t *out_tag) {
  return kn_rb_get_applied_tag(&s->eng, frame, out_tag);
}

void kn_test_corrupt_ring_slot_rdram(kn_test_session_t *s, int32_t frame) {
  kn_ring_slot_t *slot = &s->eng.ring[(uint32_t)frame % KN_RING_SLOTS];
  if (slot->rdram_copy && s->eng.rdram_size > 0u) {
    slot->rdram_copy[0] ^= 0x5au;
  }
}

bool kn_test_sample_hashes(kn_test_session_t *s, int32_t frame, uint32_t *out_rdram_hash, uint32_t *out_cpu_hash) {
  const kn_page_checkpoint_t *cp = kn_rb_sample_confirmed_hash(&s->eng, frame);
  if (!cp) return false;
  *out_rdram_hash = cp->rdram_hash;
  *out_cpu_hash = cp->cpu_hash;
  return true;
}

uint32_t kn_test_export_snapshot(const kn_test_session_t *s, int32_t target_frame, uint8_t *buf, uint32_t max_size) {
  return kn_rb_export_snapshot(&s->eng, target_frame, buf, max_size);
}
"""


def _compile_v2_shared_lib(
    build_dir: pathlib.Path,
    *,
    mutate_rollback: Callable[[str], str] | str | None = None,
) -> ctypes.CDLL:
    """Compile the v2 core `.c` files + C test shim into a shared library in `build_dir`."""
    src_dir = build_dir / "core_src"
    src_dir.mkdir(parents=True, exist_ok=True)
    for item in _CORE_DIR.iterdir():
        if item.suffix in (".c", ".h"):
            shutil.copy2(item, src_dir / item.name)

    if mutate_rollback is not None:
        rb_path = src_dir / "kn_rollback.c"
        original = rb_path.read_text(encoding="utf-8")
        mutated = (
            mutate_rollback(original) if callable(mutate_rollback) else mutate_rollback
        )
        assert mutated != original, "K4 mutant edit must alter kn_rollback.c"
        rb_path.write_text(mutated, encoding="utf-8")

    # 1. Verify the exact 6 v2 core files compile cleanly on their own as `-shared -fPIC`.
    bare_so = build_dir / "libkn_v2_core_only.so"
    subprocess.run(
        [
            "cc",
            "-std=c11",
            "-shared",
            "-fPIC",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            *[str(src_dir / name) for name in _CORE_SOURCES],
            "-o",
            str(bare_so),
        ],
        check=True,
        capture_output=True,
        text=True,
    )

    # 2. Compile the 6 core files + C accessor shim into the test `.so`.
    shim_c = build_dir / "test_shim.c"
    shim_c.write_text(_C_SHIM, encoding="utf-8")
    test_so = build_dir / "libkn_v2_ring_test.so"
    subprocess.run(
        [
            "cc",
            "-std=c11",
            "-shared",
            "-fPIC",
            "-O2",
            "-Wall",
            "-Wextra",
            "-Werror",
            f"-I{src_dir}",
            *[str(src_dir / name) for name in _CORE_SOURCES],
            str(shim_c),
            "-o",
            str(test_so),
        ],
        check=True,
        capture_output=True,
        text=True,
    )

    cdll = ctypes.CDLL(str(test_so))
    cdll.kn_test_abi_constants.argtypes = [ctypes.POINTER(ctypes.c_int32)]
    cdll.kn_test_abi_constants.restype = None
    cdll.kn_test_session_create.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]
    cdll.kn_test_session_create.restype = ctypes.c_void_p
    cdll.kn_test_session_destroy.argtypes = [ctypes.c_void_p]
    cdll.kn_test_session_destroy.restype = None
    cdll.kn_test_step.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint16,
        ctypes.c_int8,
        ctypes.c_int8,
        ctypes.c_int8,
        ctypes.c_int8,
    ]
    cdll.kn_test_step.restype = ctypes.c_int
    cdll.kn_test_feed_input.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int32,
        ctypes.c_uint16,
        ctypes.c_int8,
        ctypes.c_int8,
        ctypes.c_int8,
        ctypes.c_int8,
    ]
    cdll.kn_test_feed_input.restype = ctypes.c_int
    cdll.kn_test_current_frame.argtypes = [ctypes.c_void_p]
    cdll.kn_test_current_frame.restype = ctypes.c_int32
    cdll.kn_test_delay_frames.argtypes = [ctypes.c_void_p]
    cdll.kn_test_delay_frames.restype = ctypes.c_int32
    cdll.kn_test_rollback_count.argtypes = [ctypes.c_void_p]
    cdll.kn_test_rollback_count.restype = ctypes.c_uint32
    cdll.kn_test_replay_frames.argtypes = [ctypes.c_void_p]
    cdll.kn_test_replay_frames.restype = ctypes.c_uint32
    cdll.kn_test_max_rollback_depth.argtypes = [ctypes.c_void_p]
    cdll.kn_test_max_rollback_depth.restype = ctypes.c_uint32
    cdll.kn_test_mispredict_count.argtypes = [ctypes.c_void_p]
    cdll.kn_test_mispredict_count.restype = ctypes.c_uint32
    cdll.kn_test_ring_slot_frame.argtypes = [ctypes.c_void_p, ctypes.c_int]
    cdll.kn_test_ring_slot_frame.restype = ctypes.c_int32
    cdll.kn_test_seek_ring_frame.argtypes = [ctypes.c_void_p, ctypes.c_int32]
    cdll.kn_test_seek_ring_frame.restype = ctypes.c_bool
    cdll.kn_test_get_applied_tag.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int32,
        ctypes.POINTER(ctypes.c_int32),
    ]
    cdll.kn_test_get_applied_tag.restype = ctypes.c_bool
    cdll.kn_test_corrupt_ring_slot_rdram.argtypes = [ctypes.c_void_p, ctypes.c_int32]
    cdll.kn_test_corrupt_ring_slot_rdram.restype = None
    cdll.kn_test_sample_hashes.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int32,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.POINTER(ctypes.c_uint32),
    ]
    cdll.kn_test_sample_hashes.restype = ctypes.c_bool
    cdll.kn_test_export_snapshot.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int32,
        ctypes.POINTER(ctypes.c_uint8),
        ctypes.c_uint32,
    ]
    cdll.kn_test_export_snapshot.restype = ctypes.c_uint32
    return cdll


@pytest.fixture(scope="module")
def v2_core():
    with tempfile.TemporaryDirectory(prefix="kn-v2-ring12-") as tmp:
        yield _compile_v2_shared_lib(pathlib.Path(tmp))


def _make_input(frame: int, slot: int) -> tuple[int, int, int, int, int]:
    buttons = (frame * 29 + slot * 53) & 0x3FFF
    lx = ((frame * 13 + slot * 19) % 255) - 127
    ly = ((frame * 17 - slot * 11) % 255) - 127
    cx = (frame % 3 - 1) * 60
    cy = ((frame + slot) % 3 - 1) * 45
    return (buttons, lx, ly, cx, cy)


def _export_snapshot_bytes(lib: ctypes.CDLL, session: int, frame: int) -> bytes:
    sz = lib.kn_test_export_snapshot(session, frame, None, 0)
    assert sz > 0
    buf = (ctypes.c_uint8 * sz)()
    written = lib.kn_test_export_snapshot(session, frame, buf, sz)
    assert written == sz
    return bytes(buf)


def _run_edge_stall_wraparound_parity(
    lib: ctypes.CDLL, *, total_frames: int = 144, delay: int = 2
) -> None:
    straight = lib.kn_test_session_create(0, 2, delay)
    rollback = lib.kn_test_session_create(0, 2, delay)
    assert straight and rollback
    try:
        # Straight run receives all P1 and P2 inputs on time.
        for f in range(total_frames):
            p1 = _make_input(f, 0)
            p2 = _make_input(f, 1)
            lib.kn_test_feed_input(straight, 1, f + delay, *p2)
            assert lib.kn_test_step(straight, *p1) == f + 1

        # Rollback run hits repeated 7-frame edge stalls (KN_EDGE_STALL_DEPTH == 7) across >100 frames
        # and wraps the 12-slot ring (>12 full ring cycles for 144 frames).
        delivered_up_to = delay - 1
        f = 0
        saw_edge_stall = False
        stall_hold_until = -1
        while f < total_frames:
            p1 = _make_input(f, 0)
            # Periodically hold back P2 inputs across >7 frames to trigger KN_RB_STALLED_EDGE (-5)
            # when current_frame - confirmed > KN_EDGE_STALL_DEPTH (7), then release and replay.
            if f % 24 == 8 and stall_hold_until < f:
                stall_hold_until = f + 10

            if f < stall_hold_until:
                ret = lib.kn_test_step(rollback, *p1)
                if ret == -5:
                    saw_edge_stall = True
                    assert lib.kn_test_current_frame(rollback) == f
                    stall_hold_until = -1
                    while delivered_up_to < f + delay - 1:
                        next_in_f = delivered_up_to + 1
                        p2_orig_f = next_in_f - delay
                        if p2_orig_f >= 0:
                            lib.kn_test_feed_input(
                                rollback, 1, next_in_f, *_make_input(p2_orig_f, 1)
                            )
                        delivered_up_to = next_in_f
                    assert lib.kn_test_step(rollback, *p1) == f + 1
                    f += 1
                    continue
                assert ret == f + 1
                f += 1
                continue

            # Regular late delivery (4 frames behind) keeps rollbacks active continuously.
            if f >= 4:
                target_in_f = (f - 4) + delay
                while delivered_up_to < target_in_f:
                    next_in_f = delivered_up_to + 1
                    p2_orig_f = next_in_f - delay
                    if p2_orig_f >= 0:
                        lib.kn_test_feed_input(
                            rollback, 1, next_in_f, *_make_input(p2_orig_f, 1)
                        )
                    delivered_up_to = next_in_f

            ret = lib.kn_test_step(rollback, *p1)
            if ret == -5:
                saw_edge_stall = True
                while delivered_up_to < f + delay - 2:
                    next_in_f = delivered_up_to + 1
                    p2_orig_f = next_in_f - delay
                    if p2_orig_f >= 0:
                        lib.kn_test_feed_input(
                            rollback, 1, next_in_f, *_make_input(p2_orig_f, 1)
                        )
                    delivered_up_to = next_in_f
                ret = lib.kn_test_step(rollback, *p1)
            assert ret == f + 1
            f += 1

        # Drain all remaining late inputs and execute final headless rollback if needed.
        while delivered_up_to < total_frames + delay - 1:
            next_in_f = delivered_up_to + 1
            p2_orig_f = next_in_f - delay
            lib.kn_test_feed_input(rollback, 1, next_in_f, *_make_input(p2_orig_f, 1))
            delivered_up_to = next_in_f

        # One extra step with matching final input triggers any pending rollback replay up to total_frames.
        lib.kn_test_feed_input(
            straight, 1, total_frames + delay, *_make_input(total_frames, 1)
        )
        assert (
            lib.kn_test_step(straight, *_make_input(total_frames, 0))
            == total_frames + 1
        )
        lib.kn_test_feed_input(
            rollback, 1, total_frames + delay, *_make_input(total_frames, 1)
        )
        assert (
            lib.kn_test_step(rollback, *_make_input(total_frames, 0))
            == total_frames + 1
        )

        assert saw_edge_stall is True
        assert lib.kn_test_rollback_count(rollback) > 0
        assert lib.kn_test_mispredict_count(rollback) > 0
        assert lib.kn_test_max_rollback_depth(rollback) <= 7
        assert lib.kn_test_delay_frames(rollback) == delay

        # Verify 12-slot ring invariants after wraparound: slots hold [current - 11 .. current].
        cur = lib.kn_test_current_frame(rollback)
        assert cur == total_frames + 1
        ring_frames = {lib.kn_test_ring_slot_frame(rollback, i) for i in range(12)}
        assert ring_frames == set(range(cur - 11, cur + 1))

        # Out-of-window restore (evicted frame) must fail closed (false).
        assert lib.kn_test_seek_ring_frame(rollback, cur - 12) is False
        assert lib.kn_test_seek_ring_frame(rollback, 0) is False

        # Verify bit-exact RDRAM + CPU hashes and full KNSS snapshot bytes at confirmed frame.
        rh_s, ch_s = ctypes.c_uint32(), ctypes.c_uint32()
        rh_r, ch_r = ctypes.c_uint32(), ctypes.c_uint32()
        assert lib.kn_test_sample_hashes(
            straight, total_frames, ctypes.byref(rh_s), ctypes.byref(ch_s)
        )
        assert lib.kn_test_sample_hashes(
            rollback, total_frames, ctypes.byref(rh_r), ctypes.byref(ch_r)
        )
        assert rh_r.value == rh_s.value
        assert ch_r.value == ch_s.value
        assert _export_snapshot_bytes(
            lib, rollback, total_frames
        ) == _export_snapshot_bytes(lib, straight, total_frames)
    finally:
        lib.kn_test_session_destroy(straight)
        lib.kn_test_session_destroy(rollback)


def test_ring_12_slots_abi_constants(v2_core):
    out = (ctypes.c_int32 * 6)()
    v2_core.kn_test_abi_constants(out)
    assert list(out) == [
        12,
        12,
        1,
        0,
        7,
        7,
    ]  # RING_SLOTS, MAX_DELAY, MIN_DELAY, SOLO_DELAY, EDGE_STALL_DEPTH, MAX_VISIBLE_RB


def test_kn_rb_init_delay_bounds_and_fixed_delay_per_attempt(v2_core):
    # Reject out-of-bounds delays and multiplayer zero delay.
    assert v2_core.kn_test_session_create(0, 2, 0) is None
    assert v2_core.kn_test_session_create(0, 2, -1) is None
    assert v2_core.kn_test_session_create(0, 2, 13) is None
    assert v2_core.kn_test_session_create(0, 1, 1) is None
    assert v2_core.kn_test_session_create(0, 5, 2) is None
    assert v2_core.kn_test_session_create(2, 2, 2) is None

    # Accept solo=0 and multiplayer 1..12 with fixed delay across the entire attempt.
    solo = v2_core.kn_test_session_create(0, 1, 0)
    assert solo
    try:
        assert v2_core.kn_test_delay_frames(solo) == 0
        for f in range(30):
            assert v2_core.kn_test_step(solo, *_make_input(f, 0)) == f + 1
            tag = ctypes.c_int32()
            assert v2_core.kn_test_get_applied_tag(solo, f, ctypes.byref(tag)) is True
            assert tag.value == f
        assert v2_core.kn_test_delay_frames(solo) == 0
    finally:
        v2_core.kn_test_session_destroy(solo)

    for delay in (1, 12):
        s = v2_core.kn_test_session_create(0, 4, delay)
        assert s
        try:
            assert v2_core.kn_test_delay_frames(s) == delay
            for f in range(120):
                for slot in (1, 2, 3):
                    v2_core.kn_test_feed_input(
                        s, slot, f + delay, *_make_input(f, slot)
                    )
                assert v2_core.kn_test_step(s, *_make_input(f, 0)) == f + 1
                tag = ctypes.c_int32()
                assert v2_core.kn_test_get_applied_tag(s, f, ctypes.byref(tag)) is True
                assert tag.value == f - delay
            assert v2_core.kn_test_delay_frames(s) == delay
        finally:
            v2_core.kn_test_session_destroy(s)


def test_ring_12_slots_edge_stall_wraparound_bit_exact_parity(v2_core):
    _run_edge_stall_wraparound_parity(v2_core, total_frames=144, delay=2)


def test_ring_12_slots_corruption_and_out_of_window_restore_fail(v2_core):
    # Out-of-window restore fails closed, uncorrupted rollback matches straight run with identical late inputs,
    # and only RDRAM slot corruption causes hash divergence.
    straight = v2_core.kn_test_session_create(0, 2, 2)
    uncorrupted = v2_core.kn_test_session_create(0, 2, 2)
    corrupted = v2_core.kn_test_session_create(0, 2, 2)
    assert straight and uncorrupted and corrupted
    try:
        for f in range(40):
            p1 = _make_input(f, 0)
            p2 = _make_input(f, 1)
            late_p2 = (p2[0] ^ 0x8000, p2[1], p2[2], p2[3], p2[4]) if f >= 34 else p2
            v2_core.kn_test_feed_input(straight, 1, f + 2, *late_p2)
            assert v2_core.kn_test_step(straight, *p1) == f + 1
            if f < 34:
                v2_core.kn_test_feed_input(uncorrupted, 1, f + 2, *p2)
                v2_core.kn_test_feed_input(corrupted, 1, f + 2, *p2)
            assert v2_core.kn_test_step(uncorrupted, *p1) == f + 1
            assert v2_core.kn_test_step(corrupted, *p1) == f + 1

        # Evicted slot 0..28 must not be restorable from the 12-slot ring.
        assert v2_core.kn_test_seek_ring_frame(corrupted, 28) is False
        assert v2_core.kn_test_seek_ring_frame(corrupted, 36) is True

        # Feed identical late inputs (34..39) to both rollback sessions, corrupting slot 36 only in `corrupted`.
        v2_core.kn_test_seek_ring_frame(corrupted, 40)
        v2_core.kn_test_corrupt_ring_slot_rdram(corrupted, 36)
        for f in range(34, 40):
            p2 = _make_input(f, 1)
            late_p2 = (p2[0] ^ 0x8000, p2[1], p2[2], p2[3], p2[4])
            v2_core.kn_test_feed_input(uncorrupted, 1, f + 2, *late_p2)
            v2_core.kn_test_feed_input(corrupted, 1, f + 2, *late_p2)
        assert v2_core.kn_test_step(uncorrupted, *_make_input(40, 0)) == 41
        assert v2_core.kn_test_step(corrupted, *_make_input(40, 0)) == 41
        assert v2_core.kn_test_step(straight, *_make_input(40, 0)) == 41

        rh_s, ch_s = ctypes.c_uint32(), ctypes.c_uint32()
        rh_u, ch_u = ctypes.c_uint32(), ctypes.c_uint32()
        rh_c, ch_c = ctypes.c_uint32(), ctypes.c_uint32()
        assert v2_core.kn_test_sample_hashes(straight, 40, ctypes.byref(rh_s), ctypes.byref(ch_s))
        assert v2_core.kn_test_sample_hashes(uncorrupted, 40, ctypes.byref(rh_u), ctypes.byref(ch_u))
        assert v2_core.kn_test_sample_hashes(corrupted, 40, ctypes.byref(rh_c), ctypes.byref(ch_c))
        assert (rh_u.value, ch_u.value) == (rh_s.value, ch_s.value)
        assert rh_c.value != rh_u.value
    finally:
        v2_core.kn_test_session_destroy(straight)
        v2_core.kn_test_session_destroy(uncorrupted)
        v2_core.kn_test_session_destroy(corrupted)


def test_k4_ring_mutant_fails_red():
    def shrink_ring_modulus(src: str) -> str:
        target = "kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % KN_RING_SLOTS];"
        assert target in src
        return src.replace(
            target, "kn_ring_slot_t *slot = &eng->ring[(uint32_t)frame % 4u];", 1
        )

    def skip_state_restore(src: str) -> str:
        target = "if (eng->core.sync_write_cpu(eng->core.ctx, slot->cpu_copy, slot->cpu_size) != 0) return false;"
        assert target in src
        return src.replace(target, "/* K4 mutant: skip CPU restore on rollback */", 1)

    for mutant_fn in (shrink_ring_modulus, skip_state_restore):
        with tempfile.TemporaryDirectory(prefix="kn-v2-ring12-mutant-") as tmp:
            mutant_lib = _compile_v2_shared_lib(
                pathlib.Path(tmp), mutate_rollback=mutant_fn
            )
            with pytest.raises(AssertionError):
                _run_edge_stall_wraparound_parity(mutant_lib, total_frames=144, delay=2)
