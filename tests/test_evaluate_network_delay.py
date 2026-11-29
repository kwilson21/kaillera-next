import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1] / "tools"))
from evaluate_network_delay import paired_live_trials  # noqa: E402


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
                    "p50Ms": 100 if mode == "shadow" else 67,
                    "p95Ms": 105 if mode == "shadow" else 72,
                },
                "guest": {
                    "samples": 6,
                    "p50Ms": 101 if mode == "shadow" else 68,
                    "p95Ms": 107 if mode == "shadow" else 75,
                },
            },
            "presentationTiming": {
                "host": {
                    "status": "measuring",
                    "samples": 200,
                    "missedCallbacks": 4 if mode == "shadow" else 8,
                    "p95GapMs": 20 if mode == "shadow" else 23,
                },
                "guest": {
                    "status": "measuring",
                    "samples": 200,
                    "missedCallbacks": 0,
                    "p95GapMs": 19,
                },
            },
        },
    }


def compare(*trials):
    result = paired_live_trials(
        {
            "version": 2,
            "input_timing": True,
            "presentation_timing": True,
            "trials": trials,
        }
    )
    (pair,) = result["pairs"]
    return pair


def test_paired_reduction_reports_both_peers_input_and_presentation_changes():
    pair = compare(trial("shadow"), trial("apply"))
    assert pair["status"] == "measured-reduction"
    assert pair["savedFrames"] == 2
    assert pair["inputTimingGainMs"] == {
        "host": {"p50Ms": 33, "p95Ms": 33},
        "guest": {"p50Ms": 33, "p95Ms": 32},
    }
    assert pair["presentationTimingChange"]["host"] == {
        "p95GapMs": 3,
        "missedCallbackShare": pytest.approx(8 / 208 - 4 / 204),
    }
    assert pair["presentationTimingChange"]["guest"] == {
        "p95GapMs": 0,
        "missedCallbackShare": 0,
    }


def test_matching_ordinary_delay_cannot_hide_different_proposals():
    pair = compare(trial("shadow", proposal=6), trial("apply"))
    assert pair["status"] == "different-proposal"
    assert "savedFrames" not in pair
    assert "inputTimingGainMs" not in pair


@pytest.mark.parametrize("missing", ["coverage", "inputTiming", "presentationTiming"])
def test_incomplete_pairs_cannot_support_a_reduction(missing):
    applied = trial("apply")
    if missing == "coverage":
        applied["hashes"]["battleCoverage"] = 0.99
    else:
        del applied["metrics"][missing]["guest"]
    assert compare(trial("shadow"), applied)["status"] == "unverified"
