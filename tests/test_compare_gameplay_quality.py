import copy
import json
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "compare_gameplay_quality.py"
sys.path.insert(0, str(SCRIPT.parent))
import compare_gameplay_quality as quality  # noqa: E402


def matrix():
    sample = {
        "version": 1,
        "durationMs": 10000,
        "score": 98,
        "forwardTps": 60,
        "applicationRttMs": 35,
        "forwardGapP95Ms": 20,
        "inputStallShare": 0.002,
        "replayStepsPerForwardTick": 0.02,
        "meanNormalStepMs": 4,
    }
    peer = {
        "gameplayQuality": sample,
        "windowMs": 10000,
        "failedRollbacks": 0,
        "resyncs": 0,
    }
    return {
        "version": 2,
        "quality_rig": "lab",
        "harness_commit": "h",
        "harness_changes_sha256": "changes",
        "browser_builds": {"host": "158", "guest": "158"},
        "fixtures": {"rom_sha256": "fixture"},
        "trial_sources": {"source": "digest"},
        "served_engine": {"version": "v1", "sha256": {"engine": "digest"}},
        "battle_seconds": 10,
        "quality_windows": False,
        "native_renderer": True,
        "packet_relay": False,
        "presentation_timing": False,
        "input_timing": False,
        "profiles": {"lan": {}},
        "configs": {"dual-4": {}},
        "seeds": [1, 2, 3],
        "trials": [
            {
                "profile": "lan",
                "config": "dual-4",
                "seed": seed,
                "exit": 0,
                "hashes": {
                    "battleFramesCompared": 550,
                    "battleCoverage": 1,
                    "gameplayMismatches": 0,
                    "gameStateMismatches": 0,
                },
                "metrics": {role: copy.deepcopy(peer) for role in ("host", "guest")},
            }
            for seed in (1, 2, 3)
        ],
    }


@pytest.mark.parametrize("key", list(quality.BOUNDS))
def test_release_detects_each_component_with_a_majority_on_one_peer(key):
    a, b = matrix(), matrix()
    for i in range(2):
        q = b["trials"][i]["metrics"]["guest"]["gameplayQuality"]
        direction, floor, fraction = quality.BOUNDS[key]
        q[key] += direction * max(floor, fraction * q[key]) * 1.1
        report = quality.compare(a, b)
        assert report["status"] == ("pass" if i == 0 else "regression")
        assert report["groups"][1]["components"][key]["affectedSeeds"] == i + 1


def test_missing_or_inequivalent_workload_never_passes():
    a = matrix()
    for change in (
        lambda m: m.update(quality_rig="other"),
        lambda m: m.update(mixed_battle=True),
        lambda m: m.update(trial_sources={"a": "different"}),
        lambda m: m["trials"].pop(),
        lambda m: m["trials"][0]["hashes"].update(battleCoverage=0.79),
        lambda m: m["trials"][0]["metrics"]["guest"]["gameplayQuality"].update(
            score=None
        ),
        lambda m: m["trials"][0]["metrics"]["host"].update(windowMs=15000),
    ):
        b = copy.deepcopy(a)
        change(b)
        with pytest.raises(ValueError):
            quality.compare(a, b)


@pytest.mark.parametrize(
    "flag",
    [
        "arrival_deadlines",
        "execution_timing",
        "composited_frames",
        "neural_prediction",
        "startup_fixture",
        "exclusive",
    ],
)
def test_optional_settings_are_part_of_workload_identity(flag):
    a, b = matrix(), matrix()
    b[flag] = False
    assert quality.compare(a, b)["status"] == "pass"
    for invalid in (True, None, 0):
        b[flag] = invalid
        with pytest.raises(ValueError, match=flag):
            quality.compare(a, b)
    a[flag] = b[flag] = True
    if flag == "execution_timing":
        with pytest.raises(ValueError, match="Incomplete host execution timing"):
            quality.compare(a, b)
    else:
        assert quality.compare(a, b)["status"] == "pass"


def test_failed_trial_identifies_workload_before_missing_browser_identity():
    a, b = matrix(), matrix()
    b.pop("browser_builds")
    b["trials"][1].update(exit=2, engine_error="incomplete core")
    with pytest.raises(
        ValueError,
        match=r"Candidate trial lan/dual-4/seed 2 failed .*exit 2, engine_error",
    ):
        quality.compare(a, b)


def test_paired_arrivals_require_identical_eligible_receiver_receipts():
    a = matrix()
    a["paired_arrivals"] = "replay"
    for trial in a["trials"]:
        trial["metrics"]["pairedArrivals"] = {"eligible": True, "mode": "replay", "receiptSha256": "a" * 64,
            "sourceSha256": "b" * 64, "start": {"host": [512, 1, 2], "guest": [512, 1, 2]}, "slack": 2}
    b = copy.deepcopy(a)
    assert quality.compare(a, b)["status"] == "pass"
    b["trials"][0]["metrics"]["pairedArrivals"]["receiptSha256"] = "c" * 64
    with pytest.raises(ValueError, match="arrival receipts"):
        quality.compare(a, b)


def test_mixed_controls_require_complete_matching_samples_on_each_role():
    a = matrix()
    a["mixed_battle"] = True
    for trial in a["trials"]:
        trial["metrics"]["mixedBattle"] = {
            role: {"frames": 600, "observed": 600, "sha256": value * 64}
            for role, value in (("host", "a"), ("guest", "b"))
        }
    b = copy.deepcopy(a)
    assert quality.compare(a, b)["status"] == "pass"
    b["trials"][0]["metrics"]["mixedBattle"]["guest"]["sha256"] = "c" * 64
    with pytest.raises(ValueError, match="samples differ"):
        quality.compare(a, b)
    a["trials"][0]["metrics"]["mixedBattle"]["guest"]["observed"] = 599
    with pytest.raises(ValueError, match="Incomplete"):
        quality.compare(a, copy.deepcopy(a))


def test_labeled_release_panel_counts_defects_once_and_checks_the_affected_component(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPT.parent))
    from evaluate_gameplay_quality import evaluate

    baseline = matrix()
    (tmp_path / "baseline.json").write_text(json.dumps(baseline))
    profile = next(iter(baseline["profiles"]))
    config = next(iter(baseline["configs"]))
    target = {"profile": profile, "config": config, "role": "guest", "component": "forwardTps"}
    cases = []
    for n in range(40):
        candidate = copy.deepcopy(baseline)
        candidate["served_engine"]["sha256"] = {"engine": f"release-{n}"}
        # One positive misses its labeled peer, and one neutral raises a false alert.
        role = "host" if n == 19 else "guest"
        if n <= 20:
            for trial in candidate["trials"]:
                trial["metrics"][role]["gameplayQuality"]["forwardTps"] = 50
        filename = f"{n}.json"
        (tmp_path / filename).write_text(json.dumps(candidate))
        cases.append(
            {"id": str(n), "baseline": "baseline.json", "candidate": filename, "expected": [target] if n < 20 else []}
        )

    assert evaluate(cases[:-1], tmp_path)["status"] == "inconclusive"
    report = evaluate(cases, tmp_path)
    assert (report["status"], report["detected"], report["falseAlerts"]) == ("pass", 19, 1)
    assert report["cases"][19]["outcome"] == "missed"
    second_miss = {**target, "role": "host"}
    assert evaluate([{**cases[0], "expected": [second_miss]}, *cases[1:]], tmp_path)["status"] == "fail"
    with pytest.raises(ValueError, match="already been scored"):
        evaluate([*cases, {**cases[0], "id": "new name"}], tmp_path)
    with pytest.raises(ValueError, match="distinct ID"):
        evaluate([cases[0], cases[0]], tmp_path)

    (tmp_path / "39.json").unlink()
    partial = evaluate(cases, tmp_path)
    assert (partial["status"], partial["neutral"], partial["inconclusive"]) == ("inconclusive", 20, 1)
    assert partial["cases"][-1]["outcome"] == "inconclusive"


def test_release_alert_uses_measured_local_input_delay():
    baseline = matrix()
    baseline["input_timing"] = True
    for trial in baseline["trials"]:
        trial["metrics"]["inputTiming"] = {
            role: {"samples": 5, "unmatched": 0, "p50Ms": 34, "p95Ms": 40}
            for role in ("host", "guest")
        }
    candidate = copy.deepcopy(baseline)
    for trial in candidate["trials"][:2]:
        trial["metrics"]["inputTiming"]["guest"].update(p50Ms=59, p95Ms=68)
    report = quality.compare(baseline, candidate)
    assert report["status"] == "regression"
    host, guest = report["groups"]
    assert not host["components"]["sampledToAppliedP50Ms"]["regression"]
    assert guest["components"]["sampledToAppliedP50Ms"] == {
        "regression": True,
        "baseline": 34,
        "candidate": 59,
        "affectedSeeds": 2,
    }
    assert not guest["components"]["applicationRttMs"]["regression"]
    candidate["trials"][0]["metrics"]["inputTiming"]["guest"]["unmatched"] = 1
    with pytest.raises(ValueError, match="sampled-to-applied"):
        quality.compare(baseline, candidate)
    for report in (baseline, candidate):
        report["input_timing"] = False
    assert (
        "sampledToAppliedP50Ms"
        not in quality.compare(baseline, candidate)["groups"][0]["components"]
    )


def test_paired_execution_costs_require_complete_matching_forward_windows():
    before, after = matrix(), matrix()
    for report, cpu_times in [(before, [0, 300, 600]), (after, [150, 900, 600])]:
        report["execution_timing"] = True
        for trial, cpu in zip(report["trials"], cpu_times, strict=True):
            for peer in ("host", "guest"):
                trial["metrics"][peer]["gameplayQuality"]["forwardTicks"] = 600
            guest = dict(
                normalFrames=600,
                replayTicks=0,
                replayThreadCpuMs=0,
                missedFrameDeadlines=0,
                forwardGapP99Ms=20,
            )
            trial["metrics"]["executionTiming"] = {
                "guest": guest,
                "host": dict(
                    guest, replayThreadCpuMs=cpu, replayTicks=3, missedFrameDeadlines=6
                ),
            }
    result = quality.compare(before, after)
    host, guest = result["groups"]
    assert host["executionTiming"]["replayCpuMsPerForwardFrame"] == {
        "baseline": 0.5,
        "candidate": 1.0,
        "pairedDelta": 0.25,
    }
    assert host["executionTiming"]["missedDeadlineShare"]["baseline"] == 0.01
    assert guest["executionTiming"]["replayCpuMsPerForwardFrame"]["candidate"] == 0
    assert result["status"] == "pass"
    after["trials"][1]["metrics"]["executionTiming"]["guest"]["normalFrames"] -= 1
    with pytest.raises(ValueError, match="guest execution timing for seed 2"):
        quality.compare(before, after)
    assert "executionTiming" not in quality.compare(matrix(), matrix())["groups"][0]
