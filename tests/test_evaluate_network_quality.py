import importlib.util
import json
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "evaluate_network_quality.py"
SPEC = importlib.util.spec_from_file_location("evaluate_network_quality", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
quality = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(quality)


def observation():
    return {
        "rtt": {"samples": 20, "p50Ms": 30.0, "p95Ms": 34.0},
        "arrivalGaps": {"lockstep": {"samples": 90, "p95Ms": 20.0, "maxMs": 42.0}},
        "normalStepP95Ms": 4.0,
        "timingCoverage": True,
        "autoDelayFrames": 1,
    }


def test_statistical_browser_cases_export_only_required_aggregate_fields():
    sample = observation() | {"room": "local-test", "durationMs": 1000}
    sample["rtt"]["rawRtt"] = [10, 20]
    sample["arrivalGaps"]["lockstep"]["source"] = "local-channel"
    sample["fastFrameGaps"] = {
        "observedFrames": 60,
        "missingFrames": 0,
        "longestGapFrames": 0,
        "frameTags": [4],
    }
    exported = quality.browser_observation(sample)
    assert exported == {
        "timingCoverage": True,
        "normalStepP95Ms": 4.0,
        "durationMs": 1000,
        "rtt": {"samples": 20, "p50Ms": 30.0, "p95Ms": 34.0},
        "arrivalGaps": {
            "lockstep": {"samples": 90, "p95Ms": 20.0, "maxMs": 42.0},
            "rollback-input": None,
        },
        "fastFrameGaps": {
            "observedFrames": 60,
            "missingFrames": 0,
            "longestGapFrames": 0,
        },
    }


def test_missing_or_pressure_sensitive_observations_abstain():
    missing = observation()
    missing["timingCoverage"] = False
    assert quality.classify("statistical", {}, missing) is None
    pressured = observation()
    pressured["normalStepP95Ms"] = 25.0
    assert quality.classify("statistical", {}, pressured) is None
    assert quality.classify("delay_label", {}, pressured)[0] == 1.0


def test_receiver_feature_schema_preserves_missingness_and_device_guard():
    sample = observation()
    baseline = quality.observation_features(sample)
    assert quality.observation_features(sample, True) == (
        *baseline[:-1],
        -1,
        -1,
        baseline[-1],
    )
    sample["fastFrameGaps"] = {
        "observedFrames": 90,
        "missingFrames": 10,
        "longestGapFrames": 4,
    }
    assert quality.observation_features(sample, True) == (
        *baseline[:-1],
        0.8,
        0.5,
        baseline[-1],
    )
    sample["normalStepP95Ms"] = 25.0
    assert quality.classify("statistical", {}, sample, True) is None


def test_hysteresis_clears_the_display_on_an_unlabeled_missing_observation(monkeypatch):
    scores = iter((quality.softened(1, 1), None, quality.softened(2, 1)))
    monkeypatch.setattr(quality, "classify", lambda *_: next(scores))
    session = {
        "family": "delivery-gap",
        "deviceControl": False,
        "windows": [
            {"grade": grade, "observation": observation()}
            for grade in ("Good", None, "Good")
        ],
    }
    report = quality.evaluate("statistical", {}, [session])
    assert report["hysteresisAccuracy"] == 0.5
    assert report["stableTruthTransitions"].get("windows", 0) == 0


def test_slow_complete_cadence_abstains_but_confirmed_frame_gaps_are_scored():
    sample = observation()
    sample["durationMs"] = 1000
    sample["fastFrameGaps"] = {
        "observedFrames": 42,
        "missingFrames": 0,
        "longestGapFrames": 0,
    }
    assert quality.classify("statistical", {}, sample, True) is not None
    model = {"minFps": 45}
    assert quality.classify("statistical_cadence", model, sample, True) is None
    sample["fastFrameGaps"]["missingFrames"] = 2
    sample["fastFrameGaps"]["longestGapFrames"] = 1
    assert quality.classify("statistical_cadence", model, sample, True) is not None


@pytest.mark.parametrize("gap_ms, grade", [(1500, "Poor"), (5000, "Unstable")])
def test_deadline_candidate_reserves_unstable_for_gaps_at_the_stall_timeout(
    gap_ms, grade
):
    sample = observation()
    sample["arrivalGaps"]["lockstep"]["maxMs"] = gap_ms
    cadence = {"minFps": 48}
    deadline = cadence | {"stallTimeoutSeconds": quality.INPUT_STALL_TIMEOUT_SECONDS}
    probabilities = quality.classify("statistical_deadline", deadline, sample, True)
    assert quality.CLASSES[probabilities.index(max(probabilities))] == grade
    assert quality.classify("statistical_cadence", cadence, sample, True)[4] == 0.70


@pytest.mark.parametrize(
    "forward_fps,step_ms,gap_ms,grade",
    [
        (48, 4, 300, "Fair"),
        (18, 4, 1500, "Poor"),
        (None, 4, 300, "Poor"),
        (48, 18, 300, "Poor"),
        (48, 4, 5200, "Unstable"),
    ],
)
def test_pacing_candidate_requires_observed_progress_and_available_device_capacity(
    forward_fps, step_ms, gap_ms, grade
):
    sample = observation() | {"forwardFps": forward_fps, "normalStepP95Ms": step_ms}
    sample["arrivalGaps"]["lockstep"]["maxMs"] = gap_ms
    candidate = {
        "minFps": 48,
        "stallTimeoutSeconds": quality.INPUT_STALL_TIMEOUT_SECONDS,
        "minFairProgressFps": quality.MIN_FAIR_PROGRESS_FPS,
        "frameBudgetMs": quality.FRAME_BUDGET_MS,
    }
    probabilities = quality.classify("statistical_pacing", candidate, sample, True)
    assert quality.CLASSES[probabilities.index(max(probabilities))] == grade


@pytest.mark.parametrize(
    "depth,expected", [(0, "Excellent"), (3, "Good"), (5, "Fair"), (None, "Good")]
)
def test_replay_candidate_uses_earlier_ordinary_depth_when_fast_delivery_is_observed(
    depth, expected
):
    sample = observation() | {"forwardFps": 59.5, "replayDepthP95": depth}
    sample["rtt"]["p50Ms"] = 160
    sample["rtt"]["p95Ms"] = 180
    sample["arrivalGaps"]["rollback-input"] = {"samples": 500, "p95Ms": 25, "maxMs": 50}
    model = {
        "minFps": 48,
        "stallTimeoutSeconds": quality.INPUT_STALL_TIMEOUT_SECONDS,
        "minFairProgressFps": quality.MIN_FAIR_PROGRESS_FPS,
        "frameBudgetMs": quality.FRAME_BUDGET_MS,
    }
    probabilities = quality.classify("statistical_replay", model, sample, True)
    assert quality.CLASSES[probabilities.index(max(probabilities))] == expected


def test_pacing_checks_fast_delivery_before_calling_an_ordered_gap_unstable():
    sample = observation() | {
        "durationMs": 10000,
        "forwardFps": 60,
        "fastFrameGaps": {
            "observedFrames": 598,
            "missingFrames": 2,
            "longestGapFrames": 1,
            "maxAdvanceGapMs": 32,
        },
    }
    sample["arrivalGaps"]["lockstep"]["maxMs"] = 5625
    sample["arrivalGaps"]["rollback-input"] = {"samples": 600, "p95Ms": 23}
    model = {
        "minFps": 48,
        "stallTimeoutSeconds": quality.INPUT_STALL_TIMEOUT_SECONDS,
        "minFairProgressFps": quality.MIN_FAIR_PROGRESS_FPS,
        "frameBudgetMs": quality.FRAME_BUDGET_MS,
    }
    assert quality.classify("statistical_deadline", model, sample, True)[4] == 0.70
    assert quality.classify("statistical_pacing", model, sample, True)[0] == 0.62
    for control in (
        {"forwardFps": 30},
        {"normalStepP95Ms": 20},
        {"fastFrameGaps": None},
        {
            "fastFrameGaps": {
                "observedFrames": 200,
                "missingFrames": 2,
                "longestGapFrames": 2,
                "maxAdvanceGapMs": 32,
            }
        },
        {
            "fastFrameGaps": {
                "observedFrames": 592,
                "missingFrames": 8,
                "longestGapFrames": 8,
                "maxAdvanceGapMs": 32,
            }
        },
        {
            "fastFrameGaps": {
                "observedFrames": 540,
                "missingFrames": 0,
                "longestGapFrames": 0,
                "maxAdvanceGapMs": 1000,
            }
        },
        {
            "fastFrameGaps": {
                "observedFrames": 540,
                "missingFrames": 0,
                "longestGapFrames": 0,
            }
        },
    ):
        assert (
            quality.classify("statistical_pacing", model, sample | control, True)[4]
            == 0.70
        )


def test_the_same_training_set_reproduces_integer_artifact():
    rows = [
        (quality.observation_features(observation()), i)
        for i in range(len(quality.CLASSES))
    ]
    one = quality.fit_dense(rows, quality.TRAINING["hiddenUnits"])
    two = quality.fit_dense(rows, quality.TRAINING["hiddenUnits"])
    assert one == two
    assert all(
        isinstance(value, int)
        for layer in one.values()
        for row in layer
        for value in row
    )


def test_mixed_training_updates_integer_artifact_reproducibly():
    features = quality.observation_features(observation())
    rows = [(features, 0), (features, 1)]
    measured = [(features, 3)]
    for units in (0, quality.TRAINING["hiddenUnits"]):
        original = quality.fit_dense(rows, units)
        mixed = quality.fit_dense(rows, units, native_rows=measured)
        assert mixed != original
        assert mixed == quality.fit_dense(rows, units, native_rows=measured)


@pytest.mark.parametrize("share, expected", [(50, 4), (75, 6), (100, 8)])
def test_native_share_changes_the_mix_at_fixed_update_budget(share, expected):
    synthetic = [((), i) for i in range(5)]
    measured = [((1,), i) for i in range(4)]
    batches = list(
        quality.dense_training_batches(synthetic, measured, quality.Random(1), share)
    )
    for batch, _ in batches[quality.TRAINING["epochs"] :]:
        assert len(batch) == 8
        assert set(measured).issubset(batch)
        assert sum(row in measured for row in batch) == expected


def test_live_evaluation_excludes_integrity_failures(tmp_path):
    path = tmp_path / "matrix.json"
    window = {
        "observation": observation(),
        "grade": "Excellent",
        "outcome": {"forwardFps": 60},
    }
    passing = {
        "exit": 0,
        "profile": "wan",
        "hashes": {
            "battleCoverage": 1,
            "gameplayMismatches": 0,
            "gameStateMismatches": 0,
        },
        "metrics": {
            "schemaVersion": 4,
            "guestCpuRate": 1,
            "qualityWindows": {"host": window},
        },
    }
    path.write_text(
        json.dumps(
            {
                "version": 2,
                "quality_windows": True,
                "trials": [
                    passing,
                    {**passing, "engine_error": "serving another engine"},
                    {**passing, "harness_error": "changed the harness"},
                    {**passing, "fixture_error": "changed the ROM"},
                    {
                        **passing,
                        "hashes": {**passing["hashes"], "gameStateMismatches": 1},
                    },
                ],
            }
        )
    )
    assert list(quality.live_sessions(path)) == [
        {"family": "wan", "deviceControl": False, "windows": [window]}
    ]


@pytest.mark.parametrize("holdout_seed", [1, 2])
@pytest.mark.parametrize("fine_tune", [False, True])
def test_native_training_keeps_battle_seeds_out_of_the_holdout(
    tmp_path, monkeypatch, holdout_seed, fine_tune
):
    dataset = tmp_path / "simulated.json"
    fit = tmp_path / "fit.json"
    holdout = tmp_path / "holdout.json"
    output = tmp_path / "result"
    window = {
        "observation": observation(),
        "grade": "Excellent",
        "outcome": {"forwardFps": 60},
    }
    dataset.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": [
                    {
                        "partition": partition,
                        "family": partition,
                        "deviceControl": False,
                        "windows": [window],
                    }
                    for partition in ("development", "test")
                ],
            }
        )
    )
    for path, seed in ((fit, 1), (holdout, holdout_seed)):
        path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "quality_windows": True,
                    "native_renderer": True,
                    "packet_relay": True,
                    "harness_commit": "source",
                    "harness_changes_sha256": "source-diff",
                    "served_engine": {"version": "engine"},
                    "fixtures": {"rom_sha256": "rom"},
                    "browser_builds": {"host": "chrome", "guest": "chrome"},
                    "battle_seconds": 20,
                    "trials": [
                        {
                            "exit": 0,
                            "profile": "lan",
                            "seed": seed,
                            "hashes": {
                                "battleCoverage": 1,
                                "gameplayMismatches": 0,
                                "gameStateMismatches": 0,
                            },
                            "metrics": {
                                "schemaVersion": 4,
                                "guestCpuRate": 1,
                                "qualityWindows": {"host": window},
                            },
                        }
                    ],
                }
            )
        )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "evaluate_network_quality",
            str(dataset),
            "--train-native-matrix",
            str(fit),
            "--matrix",
            str(holdout),
            "--out",
            str(output),
        ]
        + (["--fine-tune-native"] if fine_tune else []),
    )
    if holdout_seed == 1:
        with pytest.raises(SystemExit, match="2"):
            quality.main()
        assert not output.exists()
    else:
        quality.main()
        report = json.loads((output / "report.json").read_text())
        assert report["trainingClassSupport"] == {"Excellent": 1}
        assert report["trainingSeeds"] == [1]
        assert report["holdoutSeeds"] == [2]
        artifact = json.loads((output / "models.json").read_text())
        if fine_tune:
            assert (
                artifact["nativeFineTune"]
                == report["nativeFineTune"]
                == {
                    **quality.NATIVE_FINE_TUNING,
                    "models": ["linear_int", "neural_int"],
                    "nativeSharePercent": 50,
                    "nativeRowsPerEpoch": 1,
                    "syntheticRowsPerEpoch": 1,
                }
            )
        else:
            assert "nativeFineTune" not in artifact
