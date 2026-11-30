"""The remote stick actually emulated for a settled tag equals its authored value."""

import ctypes

import pytest
from input_arrival_scenarios import DELAY_FRAMES, MAX_FRAMES, REMOTE, start


def replay_axis(lib, axis, held, authored, late_tag=8):
    """Observe both the page's forward getter and the emulator's replay write."""
    start(lib, "retro")
    received = (ctypes.c_int32 * 20).in_dll(lib, "kn_test_controller")
    applied = {}
    try:
        for live in range(late_tag + 7):
            value = [0] * 5
            value[axis] = held
            if live != late_tag:
                lib.kn_feed_input(REMOTE, live, *value)
            if live == late_tag + DELAY_FRAMES + 2:
                value[axis] = authored
                lib.kn_feed_input(REMOTE, late_tag, *value)
            for _ in range(MAX_FRAMES + 1):
                kind = lib.kn_pre_tick(0, 0, 0, 0, 0, -1)
                lib.kn_rollback_did_restore()
                frame = lib.kn_get_frame()
                tag = frame - DELAY_FRAMES
                if kind == 2:
                    applied[tag] = received[5 * REMOTE + axis]
                elif kind == 0 and tag >= 0:
                    out = [ctypes.c_int() for _ in range(5)]
                    assert lib.kn_get_input(REMOTE, tag, *map(ctypes.byref, out))
                    applied[tag] = out[axis].value
                else:
                    assert kind == 0
                lib.kn_test_set_live(1, frame + 1)
                lib.kn_post_tick()
                if kind == 0:
                    break
            else:
                raise AssertionError("Replay failed to reach the live frontier")
        return applied[late_tag]
    finally:
        lib.kn_rollback_shutdown()


@pytest.mark.parametrize("axis,held,authored", [(1, 36, 37), (2, -36, -37), (3, 0, 1), (4, 0, -1)])
def test_settled_remote_stick_matches_authoritative_input(lib, axis, held, authored):
    assert replay_axis(lib, axis, held, authored) == authored
