from dataclasses import replace
from pathlib import Path

import pytest
from src.api.payloads import TrainingOwnerFrame, TrainingReplayEngine
from src.training_dataset import Feed, Frame, NativeStep, Window
from src.training_native import NativeReplay, ReplayMismatch, build_replay_library, verify_baseline

CORE = Path(__file__).resolve().parents[1] / "build" / "kn_rollback"
NEUTRAL = TrainingOwnerFrame(buttons=0, lx=0, ly=0, cx=0, cy=0)
PRESSED = TrainingOwnerFrame(buttons=8, lx=0, ly=0, cx=0, cy=0)


@pytest.fixture(scope="module")
def native_library(tmp_path_factory):
    path = tmp_path_factory.mktemp("native-training") / "rollback.so"
    build_replay_library(CORE, path)
    return path


def test_native_replay_counts_two_corrections_once_when_they_share_a_rewind(native_library):
    def run(interleave):
        native = NativeReplay(native_library)
        native.start(22, 2, 0, 100, True)
        try:
            for slot in (1, 2):
                native.feed(slot, 98, NEUTRAL)
            for frame in range(100, 105):
                native.forward(frame, NEUTRAL)
            native.feed(1, 101, PRESSED)
            if interleave:
                assert native.replay() == 103
            native.feed(2, 100, PRESSED)
            assert native.replay() == 102
            assert native.replay() == 103
            assert native.replay() == 104
            assert not native.pending()
            return native.counts()
        finally:
            native.close()

    together, apart = run(False), run(True)
    assert together.rollbacks == 1 and apart.rollbacks == 2
    assert together.maximum_depth == apart.maximum_depth == 3
    assert together.failed == apart.failed == 0


def test_native_rewind_correction_restores_the_same_applied_input_history(native_library):
    def run(late):
        engine = NativeReplay(native_library)
        engine.start(22, 2, 0, 100, True)
        try:
            for frame in range(100, 112):
                engine.feed(1, frame - 2, NEUTRAL)
                engine.forward(frame, NEUTRAL)
            if not late:
                engine.feed(1, 110, PRESSED)
            engine.forward(112, NEUTRAL)
            if late:
                engine.feed(1, 110, PRESSED)
                assert engine.replay() == 112
            engine.feed(1, 111, NEUTRAL)
            engine.forward(113, NEUTRAL)
            return engine.checksum(), engine.counts().rollbacks
        finally:
            engine.close()

    without, rollback_count_without = run(False)
    corrected, rollback_count_late = run(True)
    assert corrected == without
    assert (rollback_count_without, rollback_count_late) == (0, 1)


def test_trace_requires_native_replay_order_and_matching_live_counters(native_library):
    events = []
    for frame in range(100, 155):
        if frame == 139:
            actions = ()
        elif frame == 140:
            actions = (
                Feed(1, 137, PRESSED),
                NativeStep(-1, 139),
                Feed(1, 138, NEUTRAL),
                NativeStep(24, None),
            )
        else:
            actions = (Feed(1, frame - 2, NEUTRAL),)
        events.append(Frame(frame - 2, (NEUTRAL, NEUTRAL), actions, NEUTRAL, -1, int(frame >= 140)))

    window = Window(
        0,
        ((0, "a" * 32, 1), (1, "b" * 32, 1)),
        100,
        2,
        "test",
        tuple(events),
        frozenset(),
        TrainingReplayEngine(maxFrames=22, trueRollback=True),
    )
    native = NativeReplay(native_library)
    counts = verify_baseline(native, window)
    assert counts.rollbacks == 1 and counts.failed == 0
    corrupt = replace(events[40], actions=(events[40].actions[0], NativeStep(-1, 138), *events[40].actions[2:]))
    with pytest.raises(ReplayMismatch, match="replay cursor differs"):
        verify_baseline(native, replace(window, frames=(*events[:40], corrupt, *events[41:])))
    wrong_count = replace(events[40], baseline_rollbacks=2)
    with pytest.raises(ReplayMismatch, match="rollback count differs"):
        verify_baseline(native, replace(window, frames=(*events[:40], wrong_count, *events[41:])))
