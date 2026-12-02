"""Regression tests for C rollback core hardening (H12, H13, M7)."""

from __future__ import annotations

import ctypes

import pytest


@pytest.fixture(params=[0, 1], ids=["retro", "split-rdram"])
def rb(lib, request):
    lib.kn_set_state_backend(request.param)
    lib.kn_set_delta_save_sparse(0)
    lib.kn_set_delta_restore(0)
    lib.kn_set_delta_validate(0)
    lib.kn_rollback_init(7, 2, 0, 2)
    yield lib
    lib.kn_rollback_shutdown()


def test_negative_frames_are_safely_rejected(rb):
    """H13: frame < 0 must return 0/NULL without OOB negative indexing."""
    for neg in (-1, -7, -256, -1000000):
        assert rb.kn_feed_input(1, neg, 0xFFFF, 10, -10, 0, 0) == 0

        b, lx, ly, cx, cy = (ctypes.c_int() for _ in range(5))
        assert (
            rb.kn_get_input(
                1,
                neg,
                ctypes.byref(b),
                ctypes.byref(lx),
                ctypes.byref(ly),
                ctypes.byref(cx),
                ctypes.byref(cy),
            )
            == 0
        )

        assert rb.kn_restore_frame(neg) == 0
        assert rb.kn_get_state_for_frame(neg) is None

        hashes = (ctypes.c_uint32 * 4)()
        assert rb.kn_state_region_hashes_frame(neg, hashes, 4) == 0

    # kn_set_frame must ignore negative frames.
    rb.kn_set_frame(5)
    rb.kn_set_frame(-3)
    assert rb.kn_get_frame() == 5


def test_delta_save_defaults_off(lib):
    """H12: delta_save_enabled defaults to 0 (no 60fps memcmp when unused)."""
    lib.kn_set_state_backend(1)
    lib.kn_set_delta_save_sparse(0)
    lib.kn_set_delta_restore(0)
    lib.kn_set_delta_validate(0)
    lib.kn_rollback_init(7, 2, 0, 2)
    try:
        stats = (ctypes.c_uint32 * 24)()
        assert lib.kn_get_delta_stats(stats, 24) == 24
        # stats[23] bit 0 = delta_save_enabled
        assert (stats[23] & 1) == 0
        # Feeding + stepping with default settings should take 0 dirty-block samples.
        lib.kn_feed_input(1, 0, 0, 0, 0, 0, 0)
        for _ in range(3):
            f = lib.kn_get_frame()
            lib.kn_test_set_live(1, f)
            lib.kn_pre_tick(0, 0, 0, 0, 0, -1)
            lib.kn_test_set_live(1, f + 1)
            lib.kn_post_tick()
        assert lib.kn_get_delta_stats(stats, 24) == 24
        assert stats[0] == 0 and stats[8] == 0
    finally:
        lib.kn_rollback_shutdown()


def test_sparse_gameplay_hash_matches_live_hash(lib):
    """M7: kn_gameplay_hash reconstructs sparse split-RDRAM slots."""
    lib.kn_set_state_backend(1)
    lib.kn_set_delta_save_sparse(1)
    lib.kn_set_delta_restore(1)
    lib.kn_gameplay_hash.restype = ctypes.c_uint32
    lib.kn_live_gameplay_hash.restype = ctypes.c_uint32
    lib.kn_rollback_init(7, 2, 0, 2)
    try:
        lib.kn_feed_input(1, 0, 0, 0, 0, 0, 0)
        live_hashes = {}
        for f in range(6):
            lib.kn_test_set_live(1, f)
            live_hashes[f] = lib.kn_live_gameplay_hash()
            lib.kn_pre_tick(0, 0, 0, 0, 0, -1)
            lib.kn_test_set_live(1, f + 1)
            lib.kn_post_tick()
        for f in range(6):
            assert lib.kn_gameplay_hash(f) == live_hashes[f]
    finally:
        lib.kn_rollback_shutdown()
        lib.kn_set_delta_save_sparse(0)
        lib.kn_set_delta_restore(0)
