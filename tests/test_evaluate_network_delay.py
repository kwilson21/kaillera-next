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
