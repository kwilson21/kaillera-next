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

    candidate["served_engine"] = None
    (tmp_path / "39.json").write_text(json.dumps(candidate))
    partial = evaluate(cases, tmp_path)
    assert partial["cases"][-1]["reason"] == "Missing served release identity"


@pytest.mark.parametrize(
    ("baseline_gap", "candidate_gap", "changed_seeds", "component", "outcome"),
    [
        (400, 2000, 3, "forwardGapP95Ms", "inconclusive"),
        (400, 2000, 3, None, "inconclusive"),
        (400, 2000, 3, "forwardTps", "detected"),
        (16, 400, 2, "forwardGapP95Ms", "detected"),
        (400, 2000, 1, None, "quiet"),
    ],
)
def test_labeled_release_panel_resolves_overflow_only_when_bounds_decide(
    tmp_path, baseline_gap, candidate_gap, changed_seeds, component, outcome
):
    from evaluate_gameplay_quality import evaluate

    baseline, candidate = matrix(), matrix()
    candidate["served_engine"]["sha256"] = {"engine": "different"}
    for before, after in zip(baseline["trials"][:changed_seeds], candidate["trials"][:changed_seeds], strict=True):
        before["metrics"]["guest"]["gameplayQuality"]["forwardGapP95Ms"] = baseline_gap
        sample = after["metrics"]["guest"]["gameplayQuality"]
        sample["forwardGapP95Ms"] = candidate_gap
        if component == "forwardTps":
            sample["forwardTps"] = 50

    (tmp_path / "baseline.json").write_text(json.dumps(baseline))
    (tmp_path / "candidate.json").write_text(json.dumps(candidate))
    target = {"profile": "lan", "config": "dual-4", "role": "guest", "component": component}
    case = {
        "id": "overflow",
        "baseline": "baseline.json",
        "candidate": "candidate.json",
        "expected": [target] if component else [],
    }
    assert evaluate([case], tmp_path)["cases"][0]["outcome"] == outcome


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("failed_run", [None, "first", "repeat"])
def test_labeled_release_panel_rejects_repeated_pairs_even_after_failed_trials(
    tmp_path, reverse, failed_run
):
    from evaluate_gameplay_quality import evaluate

    first, second = matrix(), matrix()
    second["served_engine"]["sha256"] = {"engine": "different"}
    replay = copy.deepcopy(second)
    if failed_run == "first":
        second["trials"][0]["exit"] = 1
    elif failed_run == "repeat":
        replay["trials"][0]["exit"] = 1
    for name, release in (("a", first), ("b", second), ("repeat", replay)):
        (tmp_path / f"{name}.json").write_text(json.dumps(release))
    baseline, candidate = ("repeat.json", "a.json") if reverse else ("a.json", "repeat.json")
    cases = [
        {"id": "first", "baseline": "a.json", "candidate": "b.json", "expected": []},
        {"id": "repeat", "baseline": baseline, "candidate": candidate, "expected": []},
    ]

    with pytest.raises(ValueError, match="already been scored"):
        evaluate(cases, tmp_path)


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


def mesh_matrix(players):
    m = matrix()
    scripts = {"/static/dist/kn-core.js": "a" * 64, "/static/netplay-rollback.js": "b" * 64}
    m["served_engine"]["sha256"] = scripts
    m.update(
        players=players,
        shared_uplink_kbps=256,
        profiles={"wan": {"LAT": "50", "JITTER": "20"}},
        configs={"auto": {}},
        packet_relay=True,
        exclusive=True,
    )
    roles = quality.mesh_roles(players)
    m["browser_builds"] = {r: {"version": "158", "renderer": "Metal", "size": "640x480"} for r in roles}
    for trial in m["trials"]:
        q = trial.pop("metrics")["host"]["gameplayQuality"]
        trial.pop("hashes")
        q["forwardTicks"] = 600
        trial.update(
            profile="wan",
            config="auto",
            mesh={
                "players": players,
                "battleSeed": trial["seed"],
                "latencyMs": 50,
                "jitterMs": 20,
                "linkKbps": 0,
                "sharedUplinkKbps": 256,
                "engineDelays": [[3] for _ in roles],
                "verifiedScripts": scripts,
                "remoteSlots": [],
                "browsers": ["chromium"] * players,
                "browserVersions": ["158"] * players,
                "screenSizes": ["640x480"] * players,
                "graphicsRenderers": ["Metal"] * players,
                "stops": [[] for _ in roles],
                "phantoms": [[] for _ in roles],
                "chromiumGpuRequested": True,
                "selectedRoutes": [
                    [
                        {"slot": j, "local": "relay", "remote": "relay", "protocol": "udp"}
                        for j in range(players)
                        if j != i
                    ]
                    for i in range(players)
                ],
                "sharedUplinks": [
                    {"kbps": 256, "connections": players - 1, "unmapped": 0, "queuedPayloadBytes": 200} for _ in roles
                ],
                "pairs": [
                    {
                        "slot": j,
                        "battleFramesCompared": 600,
                        "battleSpan": 600,
                        "gameplayMismatches": 0,
                        "gameStateMismatches": 0,
                    }
                    for j in range(1, players)
                ],
                "battlePerformance": [
                    {
                        "slot": j,
                        "frames": 600,
                        "seconds": 10,
                        "gameplayQuality": copy.deepcopy(q),
                        "qualityRecovery": {"resyncs": 0, "failedRollbacks": 0},
                    }
                    for j in range(players)
                ],
            },
        )
    return m


@pytest.mark.parametrize("players", [3, 4])
def test_mesh_comparison_detects_a_regression_on_the_last_guest(players):
    a = mesh_matrix(players)
    b = copy.deepcopy(a)
    for trial in b["trials"][:2]:
        trial["mesh"]["battlePerformance"][-1]["gameplayQuality"]["meanNormalStepMs"] += 3
    comparison = quality.compare(a, b)
    assert comparison["status"] == "regression"
    assert [g["role"] for g in comparison["groups"] if g["components"]["meanNormalStepMs"]["regression"]] == [
        f"guest-{players - 1}"
    ]


@pytest.mark.parametrize("players", [3, 4])
def test_mesh_comparison_pairs_execution_costs_without_changing_alerts(players):
    baseline = mesh_matrix(players)
    baseline["execution_timing"] = True
    for trial in baseline["trials"]:
        trial["mesh"]["executionTiming"] = {
            f"p{slot + 1}": {
                "normalFrames": 600,
                "replayTicks": 3,
                "replayThreadCpuMs": 300,
                "missedFrameDeadlines": 6,
                "forwardGapP99Ms": 20,
            }
            for slot in range(players)
        }
    candidate = copy.deepcopy(baseline)
    last = f"p{players}"
    for trial in candidate["trials"]:
        trial["mesh"]["executionTiming"][last].update(replayThreadCpuMs=900, missedFrameDeadlines=18)
    result = quality.compare(baseline, candidate)
    assert result["status"] == "pass"
    host, *_, guest = result["groups"]
    assert host["executionTiming"]["replayCpuMsPerForwardFrame"]["pairedDelta"] == 0
    assert guest["role"] == f"guest-{players - 1}"
    assert guest["executionTiming"]["replayCpuMsPerForwardFrame"] == {
        "baseline": 0.5,
        "candidate": 1.5,
        "pairedDelta": 1.0,
    }
    candidate["trials"][1]["mesh"]["executionTiming"][last]["normalFrames"] -= 1
    with pytest.raises(ValueError, match=f"guest-{players - 1} execution timing for seed 2"):
        quality.compare(baseline, candidate)
    del candidate["trials"][1]["mesh"]["executionTiming"][last]
    with pytest.raises(ValueError, match="execution timing"):
        quality.compare(baseline, candidate)


@pytest.mark.parametrize(
    "damage",
    [
        lambda m: m["pairs"][0].update(battleFramesCompared=599),
        lambda m: m["selectedRoutes"][2][0].update(slot=1),
        lambda m: m["sharedUplinks"][1].update(unmapped=1),
        lambda m: m["battlePerformance"][2]["qualityRecovery"].update(resyncs=1),
        lambda m: m["phantoms"][0].append({"slot": 2}),
        lambda m: m["screenSizes"].pop(),
        lambda m: m["browserVersions"].__setitem__(1, "other"),
        lambda m: m["battlePerformance"][1].update(seconds=3),
        lambda m: m.update(verifiedScripts={}),
        lambda m: m.update(engineDelays=[[4], [4], [4]]),
        lambda m: m["selectedRoutes"][2][0].update(protocol="tcp"),
    ],
)
def test_invalid_mesh_evidence_makes_the_whole_comparison_ineligible(damage):
    a = mesh_matrix(3)
    b = copy.deepcopy(a)
    damage(b["trials"][1]["mesh"])
    with pytest.raises(ValueError):
        quality.compare(a, b)


@pytest.mark.parametrize("uncertain_seeds,exit_code", [(1, 0), (2, 2)])
def test_overflow_only_abstains_when_it_could_change_the_majority(
    uncertain_seeds, exit_code, tmp_path, monkeypatch
):
    baseline = matrix()
    candidate = copy.deepcopy(baseline)
    for arm in (baseline, candidate):
        for trial in arm["trials"][:uncertain_seeds]:
            quality_sample = trial["metrics"]["host"]["gameplayQuality"]
            quality_sample["forwardGapP95Ms"] = 400 if arm is baseline else 2000

    for name, report in (("baseline", baseline), ("candidate", candidate)):
        (tmp_path / name).write_text(json.dumps(report))
    monkeypatch.setattr(
        sys, "argv", ["compare_gameplay_quality", str(tmp_path / "baseline"), str(tmp_path / "candidate")]
    )
    assert quality.main() == exit_code


def test_mesh_fixed_delay_rejects_matching_but_unrequested_native_delay():
    baseline = mesh_matrix(3)
    baseline["configs"] = {"delay-4": {"BENCH_FRAME_DELAY": "4"}}
    for trial in baseline["trials"]:
        trial["config"] = "delay-4"
        trial["mesh"]["engineDelays"] = [[4], [4], [4]]

    assert quality.compare(baseline, copy.deepcopy(baseline))["status"] == "pass"
    for trial in baseline["trials"]:
        trial["mesh"]["engineDelays"] = [[3], [3], [3]]
    with pytest.raises(ValueError, match="requested fixed delay"):
        quality.compare(baseline, copy.deepcopy(baseline))
