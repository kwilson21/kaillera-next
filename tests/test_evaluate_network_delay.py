import importlib.util
from pathlib import Path

import pytest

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
                "battleFramesCompared": 600,
                "battleSpan": 600,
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
    shadow["metrics"]["delayRecommendation"]["proposedFrames"] = 5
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


def trial(mode, proposal=4):
    delay = 6 if mode == "shadow" else proposal
    peers = {
        role: {
            "delayFrames": delay,
            "resyncs": 0,
            "failedRollbacks": 0,
            "gameFps": 60,
            "profile": {"replaySteps": 5, "stallTicks": 0, "ticks": 600},
            "windowMs": 10000,
        }
        for role in ("host", "guest")
    }
    return {
        "config": "selector-shadow" if mode == "shadow" else "selector-lab",
        "profile": "wide-jitter",
        "seed": 6872,
        "exit": 0,
        "hashes": {
            "battleCoverage": 1,
            "battleFramesCompared": 600,
            "battleSpan": 600,
            "gameplayMismatches": 0,
            "gameStateMismatches": 0,
        },
        "metrics": {
            **peers,
            "delayRecommendation": {
                "mode": mode,
                "autoFrames": 6,
                "proposedFrames": proposal,
                "appliedFrames": delay,
            },
            "inputTiming": {
                "host": {
                    "samples": 5,
                    "unmatched": 0,
                    "p50Ms": 100 if mode == "shadow" else 67,
                    "p95Ms": 105 if mode == "shadow" else 72,
                },
                "guest": {
                    "samples": 6,
                    "unmatched": 0,
                    "p50Ms": 101 if mode == "shadow" else 68,
                    "p95Ms": 107 if mode == "shadow" else 75,
                },
            },
            "presentationTiming": {
                "host": {
                    "status": "measuring",
                    "samples": 200,
                    "missedCallbacks": 4 if mode == "shadow" else 8,
                    "burstCallbacks": 2 if mode == "shadow" else 3,
                    "p95GapMs": 20 if mode == "shadow" else 23,
                },
                "guest": {
                    "status": "measuring",
                    "samples": 200,
                    "missedCallbacks": 0,
                    "burstCallbacks": 0,
                    "p95GapMs": 19,
                },
            },
        },
    }


def compare(*trials):
    result = delay_eval.paired_live_trials(
        {
            "version": 2,
            "input_timing": True,
            "presentation_timing": True,
            "trials": trials,
        }
    )
    (pair,) = result["pairs"]
    return pair


def test_paired_delay_report_keeps_fixed_startup_separate_from_live_selection():
    shadow, applied = trial("shadow"), trial("apply")
    shadow["metrics"]["delayRecommendation"]["fixtureUsed"] = True
    matrix = {"version": 2, "startup_fixture": True, "trials": [shadow, applied]}
    assert delay_eval.paired_live_trials(matrix)["counts"] == {"unverified": 1}

    applied["metrics"]["delayRecommendation"]["fixtureUsed"] = True
    report = delay_eval.paired_live_trials(matrix)
    assert report["startupFixture"] is True
    assert report["counts"] == {"measured-reduction": 1}

    matrix["startup_fixture"] = False
    assert delay_eval.paired_live_trials(matrix)["counts"] == {"unverified": 1}


def test_all_lab_margins_require_both_peers_and_report_missing_callback_counts():
    shadow, applied = trial("shadow"), trial("apply")
    host = applied["metrics"]["presentationTiming"]["host"]
    host.update(p95GapMs=22, missedCallbacks=4, burstCallbacks=2)
    assert compare(shadow, applied)["labMargins"] == {
        "passed": True,
        "exceeded": [],
        "missing": [],
    }

    del host["burstCallbacks"]
    applied["metrics"]["inputTiming"]["guest"].update(p50Ms=77, p95Ms=80)
    assert compare(shadow, applied)["labMargins"] == {
        "passed": False,
        "exceeded": ["guest.medianInputTime"],
        "missing": ["host.missedCallbackShare"],
    }


def test_fixed_delay_pair_requires_both_peers_to_arm_the_declared_delay_and_transport():
    reference, candidate = trial("shadow"), trial("apply")
    for run, delay in ((reference, 4), (candidate, 2)):
        run["config"] = f"dual-{delay}"
        metrics = run["metrics"]
        metrics.update(
            delayRecommendation=None,
            requestedDelayFrames=delay,
            requestedTransport="dual",
        )
        for side in ("host", "guest"):
            metrics[side].update(delayFrames=delay, transport="dual")
    names = ("dual-4", "dual-2")
    matrix = {
        "version": 2,
        "input_timing": True,
        "presentation_timing": True,
        "configs": {
            name: {"BENCH_FRAME_DELAY": name[-1], "BENCH_TRANSPORT": "dual"}
            for name in names
        },
        "trials": [reference, candidate],
    }
    report = delay_eval.paired_live_trials(matrix, names)
    assert report["fixedDelayPair"] == {"reference": "dual-4", "candidate": "dual-2"}
    (pair,) = report["pairs"]
    assert pair["reference"]["appliedFrames"] == 4
    assert pair["candidate"]["appliedFrames"] == 2
    assert pair["savedFrames"] == 2
    assert pair["labMargins"] == {
        "passed": False,
        "exceeded": ["host.captureP95Gap", "host.missedCallbackShare"],
        "missing": [],
    }

    candidate["metrics"]["guest"]["transport"] = "reliable"
    assert delay_eval.paired_live_trials(matrix, names)["counts"] == {"unverified": 1}
    matrix["configs"]["dual-2"]["BENCH_TRANSPORT"] = "reliable"
    with pytest.raises(ValueError, match="same transport"):
        delay_eval.paired_live_trials(matrix, names)


def test_paired_reduction_reports_both_peers_input_and_presentation_changes():
    applied = trial("apply")
    applied["metrics"]["inputTiming"]["guest"]["censored"] = 1
    pair = compare(trial("shadow"), applied)
    assert pair["status"] == "measured-reduction"
    assert pair["savedFrames"] == 2
    assert pair["apply"]["inputTiming"]["guest"]["censored"] == 1
    assert pair["inputTimingGainMs"] == {
        "host": {"p50Ms": 33, "p95Ms": 33},
        "guest": {"p50Ms": 33, "p95Ms": 32},
    }
    assert pair["labMargins"] == {
        "passed": False,
        "exceeded": ["host.captureP95Gap", "host.missedCallbackShare"],
        "missing": [],
    }
    assert pair["presentationTimingChange"]["host"] == {
        "p95GapMs": 3,
        "missedCallbacks": 4,
        "missedCallbackShare": pytest.approx(8 / 211 - 4 / 206),
    }
    assert pair["presentationTimingChange"]["guest"] == {
        "p95GapMs": 0,
        "missedCallbacks": 0,
        "missedCallbackShare": 0,
    }


def test_rendered_change_accounts_for_uncaptured_one_sided_corrections():
    def capture(eligible, observed, changed):
        groups = {
            "unchanged": (100 - eligible, 100 - eligible, 0),
            "host": (eligible, observed, changed),
            "guest": (0, 0, 0),
            "both": (0, 0, 0),
            "unverified": (5, 2, 2),
        }
        counts = ("eligibleFrames", "frames", "framesWithFourChangedCells")
        return {
            "cropSize": [64, 48],
            "channelDifferenceThreshold": 16,
            "overlapFrames": 105,
            "sameFramePairs": 102 - eligible + observed,
            "peers": {
                role: {"geometryChanged": False, "timelineChanged": False}
                for role in ("host", "guest")
            },
            "fighterState": {
                key: dict(zip(counts, values, strict=True))
                for key, values in groups.items()
            },
        }

    reference, candidate = trial("shadow"), trial("apply")
    reference["metrics"]["compositedFrames"] = capture(6, 4, 2)
    after = capture(3, 3, 1)
    candidate["metrics"]["compositedFrames"] = after
    matrix = {"version": 2, "composited_frames": True, "trials": [reference, candidate]}
    (pair,) = delay_eval.paired_live_trials(matrix)["pairs"]
    assert pair["shadow"]["renderedCorrections"]["oneSidedDifferentShare"] == {
        "lower": 0.02,
        "upper": 0.04,
    }
    assert pair["renderedCorrectionShareChange"] == pytest.approx(
        {"lower": -0.03, "upper": -0.01}
    )

    after["peers"]["guest"]["timelineChanged"] = True
    (pair,) = delay_eval.paired_live_trials(matrix)["pairs"]
    assert pair["apply"]["renderedCorrections"] is None
    assert pair["renderedCorrectionShareChange"] is None
    assert pair["status"] == "measured-reduction"


def test_matching_ordinary_delay_cannot_hide_different_proposals():
    pair = compare(trial("shadow", proposal=6), trial("apply"))
    assert pair["status"] == "different-proposal"
    assert "savedFrames" not in pair
    assert "inputTimingGainMs" not in pair


@pytest.mark.parametrize(
    "missing", ["coverage", "inputTiming", "presentationTiming", "unmatched"]
)
def test_incomplete_pairs_cannot_support_a_reduction(missing):
    applied = trial("apply")
    if missing == "coverage":
        applied["hashes"].update(battleFramesCompared=2999, battleSpan=3000)
    elif missing == "unmatched":
        applied["metrics"]["inputTiming"]["guest"]["unmatched"] = 1
    else:
        del applied["metrics"][missing]["guest"]
    assert compare(trial("shadow"), applied)["status"] == "unverified"


def test_old_capture_totals_report_counts_without_estimating_a_share():
    applied = trial("apply")
    del applied["metrics"]["presentationTiming"]["host"]["burstCallbacks"]
    pair = compare(trial("shadow"), applied)
    assert pair["presentationTimingChange"]["host"] == {
        "p95GapMs": 3,
        "missedCallbacks": 4,
        "missedCallbackShare": None,
    }
