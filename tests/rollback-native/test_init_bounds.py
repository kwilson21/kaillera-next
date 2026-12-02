"""H6 & M14/M15 native regression tests: init argument bounds, num_players clamping,
and abandoned-timeline delta restore safety."""

from __future__ import annotations

import pytest


@pytest.mark.parametrize(
    ("max_frames", "delay_frames", "local_slot", "num_players"),
    [
        (0, 2, 0, 2),
        (-1, 2, 0, 2),
        (65, 2, 0, 2),
        (12, 2, -1, 4),
        (12, 2, 4, 4),
        (12, 2, 99, 4),
    ],
)
def test_rollback_init_rejects_out_of_bounds_args(lib, max_frames, delay_frames, local_slot, num_players):
    lib.kn_rollback_shutdown()
    lib.kn_rollback_init(max_frames, delay_frames, local_slot, num_players)
    # Rejected init must leave engine uninitialized so kn_pre_tick returns -1
    # without indexing rb.inputs[local_slot] out of bounds or dividing by zero.
    assert lib.kn_pre_tick(1, 0, 0, 0, 0, 0) == -1
    lib.kn_rollback_shutdown()


def test_rollback_init_clamps_delay_and_num_players(lib):
    lib.kn_rollback_shutdown()
    lib.kn_rollback_init(8, -5, 0, 0)
    assert lib.kn_get_delay_frames() == 0
    assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 0
    lib.kn_rollback_shutdown()

    lib.kn_rollback_init(8, 99, 3, 99)
    assert lib.kn_get_delay_frames() == 20
    assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 0
    # kn_set_num_players must clamp negatives and > KN_MAX_PLAYERS safely.
    lib.kn_set_num_players(-10)
    assert lib.kn_post_tick() == 1
    lib.kn_set_num_players(99)
    assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 0
    lib.kn_rollback_shutdown()


@pytest.mark.parametrize("backend", [0, 1], ids=["retro", "split-rdram"])
def test_live_gameplay_hash_works_on_both_backends(lib, backend):
    lib.kn_rollback_shutdown()
    lib.kn_set_state_backend(backend)
    lib.kn_rollback_init(8, 1, 0, 2)
    lib.kn_test_set_live(1, 0)
    h1 = lib.kn_live_gameplay_hash()
    assert h1 != 0
    lib.kn_rollback_shutdown()


def test_delta_restore_ignores_abandoned_future_ring_slots(lib):
    # M15: With delta_restore + delta_validate enabled in split-rdram mode,
    # preempting an active replay back to an earlier frame must ignore ring slots
    # from the abandoned future timeline (f > rb.frame) and produce 0 mismatches.
    lib.kn_rollback_shutdown()
    lib.kn_set_state_backend(1)
    lib.kn_set_delta_restore(1)
    lib.kn_set_delta_validate(1)
    lib.kn_rollback_init(12, 1, 0, 3)
    lib.kn_set_true_rollback(1)
    lib.kn_test_set_live(1, 0)
    try:
        for frame in range(10):
            if frame <= 3:
                lib.kn_feed_input(1, frame, 0, 0, 0, 0, 0)
            if frame <= 1:
                lib.kn_feed_input(2, frame, 0, 0, 0, 0, 0)
            assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 0
            lib.kn_test_set_live(1, frame + 1)
            assert lib.kn_post_tick() == frame + 1
        # Roll back from 10 -> 5 (frames 6..9 remain in ring as abandoned future slots).
        assert lib.kn_feed_input(1, 4, 1, 0, 0, 0, 0) == 1
        for expected in (5, 6):
            assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 2
            assert lib.kn_get_frame() == expected
            lib.kn_test_set_live(1, expected + 1)
            assert lib.kn_post_tick() == expected + 1
        # Now at rb.frame == 7, preempt back to 6 while abandoned slots 8..9 are still in ring.
        assert lib.kn_feed_input(2, 5, 2, 0, 0, 0, 0) == 1
        for expected in (6, 7, 8, 9):
            assert lib.kn_pre_tick(0, 0, 0, 0, 0, -1) == 2
            assert lib.kn_get_frame() == expected
            lib.kn_test_set_live(1, expected + 1)
            assert lib.kn_post_tick() == expected + 1
        assert lib.kn_get_failed_rollbacks() == 0
        import ctypes

        out = (ctypes.c_uint32 * 24)()
        assert lib.kn_get_delta_stats(out, 24) == 24
        assert out[22] == 0  # delta_validation_failures == 0
    finally:
        lib.kn_set_delta_validate(0)
        lib.kn_set_delta_restore(0)
        lib.kn_rollback_shutdown()
