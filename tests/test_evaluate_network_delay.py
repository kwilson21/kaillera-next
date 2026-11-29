import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "evaluate_network_delay.py"
SPEC = importlib.util.spec_from_file_location("evaluate_network_delay", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
delay_eval = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(delay_eval)


def window():
    return {
        "outcome": {"ticks": 100},
        "delay": {
            "recommendation": {
                "autoFrames": 6,
                "links": [{"medianMs": 170, "spreadMs": 50}],
            },
            "counterfactuals": {
                "6": {"timeout": False, "lateBeyondVisibleLimit": 0, "replaySteps": 0},
                "5": {"timeout": False, "lateBeyondVisibleLimit": 0, "replaySteps": 25},
                "4": {"timeout": False, "lateBeyondVisibleLimit": 1, "replaySteps": 0},
            },
        },
    }


def test_expired_input_deadlines_cannot_be_traded_for_lower_delay():
    sample = window()
    assert delay_eval.safe_reduction(sample, 6)
    assert delay_eval.safe_reduction(sample, 5)
    assert not delay_eval.safe_reduction(sample, 4)
    assert not delay_eval.safe_reduction(sample, 4, replay_fraction=0.25)
    sample["delay"]["counterfactuals"]["5"]["timeout"] = True
    assert not delay_eval.safe_reduction(sample, 5)


def test_a_device_control_cannot_count_as_a_safe_delay_win():
    sessions = [
        {"deviceControl": False, "windows": [window()]},
        {"deviceControl": True, "windows": [window()]},
    ]
    report = delay_eval.evaluate(sessions, lambda _: 5)
    assert report["windows"] == 1
    assert report["safeSavedFrames"] == 1
    assert report["deviceChanges"] == 1


def test_paired_browser_delays_require_shared_verified_starts():
    def trial(config, mode, auto, applied):
        peer = {
            "delayFrames": applied,
            "resyncs": 0,
            "failedRollbacks": 0,
            "gameFps": 60,
            "windowMs": 10000,
            "profile": {"replaySteps": 12, "stallTicks": 1, "ticks": 600},
        }
        return {
            "seed": 3,
            "profile": "tail-jitter",
            "config": config,
            "exit": 0,
            "hashes": {
                "battleCoverage": 1,
                "gameplayMismatches": 0,
                "gameStateMismatches": 0,
            },
            "metrics": {
                "delayRecommendation": {
                    "mode": mode,
                    "autoFrames": auto,
                    "proposedFrames": applied,
                    "appliedFrames": applied,
                },
                "host": dict(peer),
                "guest": dict(peer),
            },
        }

    shadow = trial("selector-shadow", "shadow", 7, 7)
    applied = trial("selector-lab", "apply", 7, 5)
    matrix = {"version": 2, "trials": [shadow, applied]}
    (row,) = delay_eval.paired_live_trials(matrix)["pairs"]
    assert row["status"] == "measured-reduction" and row["savedFrames"] == 2
    applied["metrics"]["host"]["gameFps"] = 57
    assert delay_eval.paired_live_trials(matrix)["counts"] == {
        "frame-rate-regression": 1
    }
    applied["metrics"]["delayRecommendation"]["autoFrames"] = 8
    assert delay_eval.paired_live_trials(matrix)["counts"] == {
        "different-auto-delay": 1
    }
    applied["metrics"]["guest"]["delayFrames"] = 7
    assert delay_eval.paired_live_trials(matrix)["counts"] == {"unverified": 1}
    applied["metrics"]["guest"]["delayFrames"] = 5
    applied["hashes"]["gameplayMismatches"] = 1
    assert delay_eval.paired_live_trials(matrix)["counts"] == {"unverified": 1}
