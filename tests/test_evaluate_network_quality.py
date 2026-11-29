import importlib.util
import json
from pathlib import Path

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


def test_missing_or_pressure_sensitive_observations_abstain():
    missing = observation()
    missing["timingCoverage"] = False
    assert quality.classify("statistical", {}, missing) is None
    pressured = observation()
    pressured["normalStepP95Ms"] = 25.0
    assert quality.classify("statistical", {}, pressured) is None
    assert quality.classify("delay_label", {}, pressured)[0] == 1.0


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
