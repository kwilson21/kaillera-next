import importlib.util
import json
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


@pytest.fixture(scope="module")
def delay_benchmark_tool():
    script = CORE.parents[1] / "tools" / "benchmark_native_delay.py"
    spec = importlib.util.spec_from_file_location("benchmark_native_delay", script)
    assert spec is not None and spec.loader is not None
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    return tool


def test_delay_benchmark_checks_its_first_late_input_after_warmup(native_library, delay_benchmark_tool):
    engine = NativeReplay(native_library)
    own = [NEUTRAL] * 18
    remote = [PRESSED] * 10 + [NEUTRAL] * 8
    for delay, replays in ((5, 2), (7, 0)):
        reference, on_time = delay_benchmark_tool.replay(engine, own, remote, list(range(18)), delay, 25)
        counts, corrected = delay_benchmark_tool.replay(engine, own, remote, list(range(6, 24)), delay, 25)
        assert corrected == on_time
        assert counts.failed == reference.failed == 0
        assert counts.replay_steps == replays


def test_delay_benchmark_rejects_coverage_rounded_to_one(tmp_path, native_library, delay_benchmark_tool):
    file = tmp_path / "summary.json"
    file.write_text(
        json.dumps(
            {
                "hashCompare": {
                    "battleFramesCompared": 2999,
                    "battleSpan": 3000,
                    "battleCoverage": 1,
                    "gameplayMismatches": 0,
                    "gameStateMismatches": 0,
                    "fullStateMismatches": 0,
                }
            }
        )
    )
    with pytest.raises(ValueError, match="full hash coverage"):
        delay_benchmark_tool.benchmark(NativeReplay(native_library), [file])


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


def test_fitted_policy_reduces_native_rewinds_on_unseen_players(native_library, tmp_path):
    from db_test_support import run_async
    from src import db
    from src.api.payloads import TrainingTimingEvent
    from src.training_dataset import TrainingDataset
    from src.training_evaluate import evaluate_manifest
    from src.training_manifest import Manifest, ManifestMatch
    from src.training_native import matches_live_baseline
    from test_training_dataset import Fixture

    native = NativeReplay(native_library)
    native.set_policy(None)
    native.start(22, 2, 0, 100, True)
    engine = TrainingReplayEngine(maxFrames=22, trueRollback=True)
    events = []
    try:
        for frame in range(100, 350):
            tag = frame - 3
            native.feed(1, tag, PRESSED if tag % 2 else NEUTRAL)
            events.append(TrainingTimingEvent(kind="feed", slot=1, frame=frame, tag=tag))
            while native.pending():
                replayed = native.replay()
                if replayed < 0:
                    break
                events.append(TrainingTimingEvent(kind="replay", slot=None, frame=frame, tag=replayed, frameAdv=-1))
            native.forward(frame, NEUTRAL)
            events.append(
                TrainingTimingEvent(
                    kind="advance",
                    slot=None,
                    frame=frame,
                    tag=frame - 2,
                    frameAdv=-1,
                    rollbacks=native.rollback_count(),
                )
            )
    finally:
        native.close()

    async def scenario():
        await db.init_db(str(tmp_path / "policy.db"))
        try:
            data = Fixture(tmp_path)
            dataset = TrainingDataset(data.store, verify_window=lambda window: matches_live_baseline(native, window))
            matches = []
            for partition in range(2):
                host = await data.grant(f"{partition * 2 + 1:064x}")
                guest = await data.grant(f"{partition * 2 + 2:064x}")
                for index, game in enumerate(("ssb64", "smash-remix")):
                    match = f"{partition * 2 + index + 1:032x}"
                    await data.owner("2", 0, host, 95, 349, NEUTRAL, match=match, game=game)
                    await data.put(
                        "3",
                        "owner",
                        1,
                        [(1, guest)],
                        95,
                        349,
                        frames=[PRESSED if tag % 2 else NEUTRAL for tag in range(95, 350)],
                        match=match,
                        game=game,
                    )
                    await data.put(
                        "4",
                        "timing",
                        0,
                        [(0, host), (1, guest)],
                        100,
                        349,
                        match=match,
                        game=game,
                        events=events,
                        engine=engine,
                    )
                    checked = await dataset.match(match)
                    assert checked is not None
                    matches.append(ManifestMatch.from_match(checked))
            manifest = Manifest(tuple(matches[:2]), tuple(matches[2:]))
            report = await evaluate_manifest(dataset, native, manifest)
            assert report["qualified_offline"]
            assert report["candidate_rollbacks"] * 2 <= report["baseline_rollbacks"] + 4
            policy = bytes.fromhex(report["policy"]["table_hex"])
            assert len(policy) == 750
            assert any(policy)
            with pytest.raises(ValueError, match="separate matches and contributors"):
                await evaluate_manifest(dataset, native, Manifest((matches[0],), (matches[1],)))
        finally:
            await db.close_db()

    run_async(scenario())
