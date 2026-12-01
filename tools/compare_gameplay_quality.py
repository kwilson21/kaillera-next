"""Compare two release builds measured by benchmark_network.py on the same rigs and seeds."""

from __future__ import annotations

import argparse
import json
import math
import re
from itertools import product
from pathlib import Path
from statistics import median

from benchmark_network import mesh_metrics, mesh_roles
from evaluate_network_delay import LAB_MARGINS, timing_samples

# (direction of worse, absolute change, fractional change). The aggregate score
# is descriptive; gains on one component must never cancel losses on another.
BOUNDS = {
    "forwardTps": (-1, 3, 0.05),
    "applicationRttMs": (1, 1000 / 60, 0.20),
    "forwardGapP95Ms": (1, 500 / 60, 0.20),
    "inputStallShare": (1, 0.01, 0.25),
    "replayStepsPerForwardTick": (1, 0.05, 0.25),
    "meanNormalStepMs": (1, 1, 0.20),
}
# Lab probes record authored button presses through their local native forward write.
INPUT_LATENCY_BOUNDS = {
    "sampledToAppliedP50Ms": (1, LAB_MARGINS["minMedianInputGainMs"], 0)
}


def p95_interval(value):
    # GQI v1 records the maximum gap when the percentile lands in its overflow bin.
    if value > 255:
        return (256.0, float(value))
    return (float(value), float(value))


def finite(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def trials(report, arm):
    expected = set(product(report["profiles"], report["configs"], report["seeds"]))
    result = {(r["profile"], r["config"], r["seed"]): r for r in report["trials"]}
    for (profile, config, seed), trial in result.items():
        failures = [
            key
            for key in ("engine_error", "harness_error", "fixture_error")
            if trial.get(key)
        ]
        if trial["exit"] != 0 or failures:
            reason = ", ".join([f"exit {trial['exit']}", *failures])
            raise ValueError(
                f"{arm} trial {profile}/{config}/seed {seed} failed ({reason})"
            )
    if set(result) != expected or len(result) != len(report["trials"]) or not result:
        raise ValueError("Incomplete or duplicate matrix trials")
    if report.get("players", 2) > 2:
        for key, trial in result.items():
            metrics = mesh_metrics(report, trial)
            if metrics["browserBuilds"] != report.get("browser_builds"):
                raise ValueError("The measured mesh browsers differ from the matrix")
            result[key] = {**trial, "metrics": metrics}
    return result


def checked_peer(trial, role, measure_input, players):
    hashes = trial.get("hashes") or {}
    if players == 2 and not (
        hashes["battleFramesCompared"] > 0
        and hashes["battleCoverage"] >= 0.8
        and hashes["gameplayMismatches"] == hashes["gameStateMismatches"] == 0
    ):
        raise ValueError("Finalized hash gate failed")
    peer = trial["metrics"][role]
    if peer["failedRollbacks"] != 0 or peer["resyncs"] != 0:
        raise ValueError("Match recovery or rollback failure")
    q = peer.get("gameplayQuality") or {}
    if (
        q.get("version") != 1
        or not all(finite(q.get(k)) for k in (*BOUNDS, "score", "durationMs"))
        or not finite(peer.get("windowMs"))
        or abs(q["durationMs"] - peer["windowMs"]) > 50
    ):
        raise ValueError("Incomplete GQI v1 battle window")
    if measure_input:
        timing = timing_samples(trial["metrics"], "inputTiming")
        if timing is None:
            raise ValueError("Incomplete sampled-to-applied input timing")
        return {**q, "sampledToAppliedP50Ms": timing[role]["p50Ms"]}
    return q


def execution_measures(trial, role):
    peers = trial["metrics"].get("executionTiming")
    timing = peers.get(role) if isinstance(peers, dict) else None
    if not isinstance(timing, dict):
        raise ValueError(f"Incomplete {role} execution timing for seed {trial['seed']}")
    frames = timing.get("normalFrames")
    missed = timing.get("missedFrameDeadlines")
    replays = timing.get("replayTicks")
    cpu = timing.get("replayThreadCpuMs")
    gap = timing.get("forwardGapP99Ms")
    if (
        type(frames) is not int
        or frames < 2
        or frames != trial["metrics"][role]["gameplayQuality"].get("forwardTicks")
        or type(missed) is not int
        or not 0 <= missed <= frames
        or type(replays) is not int
        or replays < 0
        or not finite(cpu)
        or (replays == 0 and cpu != 0)
        or not finite(gap)
    ):
        raise ValueError(f"Incomplete {role} execution timing for seed {trial['seed']}")
    return {
        "forwardGapP99Ms": gap,
        "replayCpuMsPerForwardFrame": cpu / frames,
        "missedDeadlineShare": missed / frames,
    }


def release_identities(before, after):
    release_ids = [report["served_engine"] for report in (before, after)]
    if any(
        not isinstance(release, dict) or not release.get("version") or not release.get("sha256")
        for release in release_ids
    ):
        raise ValueError("Missing served release identity")
    return release_ids


def compare(before, after):
    players = before.get("players", 2)
    roles = mesh_roles(players)
    if mesh_roles(after.get("players", 2)) != roles:
        raise ValueError("The player counts differ")
    cap = before.get("shared_uplink_kbps", 0)
    if cap != after.get("shared_uplink_kbps", 0) or type(cap) is not int or cap < 0 or (cap and players == 2):
        raise ValueError("The shared uplink settings differ or are invalid")
    baseline, candidate = trials(before, "Baseline"), trials(after, "Candidate")
    identity = (
        "version",
        "quality_rig",
        "harness_commit",
        "harness_changes_sha256",
        "browser_builds",
        "fixtures",
        "trial_sources",
        "battle_seconds",
        "quality_windows",
        "native_renderer",
        "packet_relay",
        "presentation_timing",
        "input_timing",
        "profiles",
        "configs",
        "seeds",
    )
    if (
        not before.get("quality_rig")
        or not before.get("browser_builds")
        or not before.get("fixtures", {}).get("rom_sha256")
    ):
        raise ValueError("Missing rig, browser or ROM identity")
    if any(
        k not in before or k not in after or before[k] != after[k] for k in identity
    ):
        raise ValueError("The device, harness, fixtures or requested workloads differ")
    # Older matrix harnesses did not enable these optional trial settings.
    for flag in (
        "startup_fixture",
        "exclusive",
        "arrival_deadlines",
        "execution_timing",
        "composited_frames",
        "neural_prediction",
        "mixed_battle",
    ):
        a, b = before.get(flag, False), after.get(flag, False)
        if not isinstance(a, bool) or not isinstance(b, bool) or a != b:
            raise ValueError(f"The requested {flag} workloads differ")
    if players > 2:
        for key, ref in baseline.items():
            if any(ref["metrics"][k] != candidate[key]["metrics"][k] for k in ("delayFrames", "relayProtocols")):
                raise ValueError(f"Mesh native delay or relay transport differs for seed {key[2]}")
    if before.get("paired_arrivals") or after.get("paired_arrivals"):
        for key, ref in baseline.items():
            a = ref["metrics"].get("pairedArrivals") or {}
            b = candidate[key]["metrics"].get("pairedArrivals") or {}
            if (not a.get("eligible") or not b.get("eligible") or not a.get("receiptSha256")
                or any(a.get(field) != b.get(field) for field in ("mode", "slack", "sourceSha256", "receiptSha256", "start"))):
                raise ValueError("The paired arrival receipts or start states differ")
    if len(set(before["seeds"])) < 3:
        raise ValueError(
            "At least three distinct paired seeds are required per workload"
        )
    if before.get("mixed_battle"):
        for key, ref in baseline.items():
            recorded = ref["metrics"].get("mixedBattle")
            if not recorded or recorded != candidate[key]["metrics"].get("mixedBattle"):
                raise ValueError("Mixed battle input samples differ")
            for role in ("host", "guest"):
                tape = recorded.get(role) or {}
                if (
                    tape.get("frames") != 600
                    or tape.get("observed") != 600
                    or not re.fullmatch(r"[0-9a-f]{64}", tape.get("sha256") or "")
                ):
                    raise ValueError("Incomplete mixed battle input samples")
    release_ids = release_identities(before, after)
    measure_input = before["input_timing"]
    if not isinstance(measure_input, bool):
        raise ValueError("Invalid input timing setting")
    bounds = BOUNDS | INPUT_LATENCY_BOUNDS if measure_input else BOUNDS
    groups = []
    for profile, config in product(before["profiles"], before["configs"]):
        keys = [(profile, config, seed) for seed in sorted(set(before["seeds"]))]
        for role in roles:
            pairs = [
                (
                    checked_peer(baseline[k], role, measure_input, players),
                    checked_peer(candidate[k], role, measure_input, players),
                )
                for k in keys
            ]
            components = {}
            for key, (direction, floor, fraction) in bounds.items():
                affected = possible = 0
                for a, b in pairs:
                    before_value, after_value = a[key], b[key]
                    if key == "forwardGapP95Ms":
                        before_min, before_max = p95_interval(before_value)
                        after_min, after_max = p95_interval(after_value)
                        affected += after_min - before_max >= max(floor, fraction * before_max)
                        possible += after_max - before_min >= max(floor, fraction * before_min)
                    else:
                        affected += direction * (after_value - before_value) >= max(floor, fraction * before_value)
                regression = 2 * affected > len(pairs)
                components[key] = {
                    "baseline": median(a[key] for a, _ in pairs),
                    "candidate": median(b[key] for _, b in pairs),
                    "affectedSeeds": affected,
                    "regression": regression,
                }
                if key == "forwardGapP95Ms" and possible != affected:
                    components[key].update(
                        possibleSeeds=possible,
                        ambiguous=not regression and 2 * possible > len(pairs),
                    )
            group = {
                "profile": profile,
                "config": config,
                "role": role,
                "seeds": len(pairs),
                "baselineGqi": median(a["score"] for a, _ in pairs),
                "candidateGqi": median(b["score"] for _, b in pairs),
                "components": components,
            }
            if before.get("execution_timing"):
                observed = [
                    (
                        execution_measures(baseline[k], role),
                        execution_measures(candidate[k], role),
                    )
                    for k in keys
                ]
                group["executionTiming"] = {
                    name: {
                        "baseline": median(a[name] for a, _ in observed),
                        "candidate": median(b[name] for _, b in observed),
                        "pairedDelta": median(b[name] - a[name] for a, b in observed),
                    }
                    for name in observed[0][0]
                }
            groups.append(group)
    alarm = any(
        c["regression"] for group in groups for c in group["components"].values()
    )
    ambiguous = any(
        c.get("ambiguous") for group in groups for c in group["components"].values()
    )
    return {
        "gqiVersion": 1,
        "status": "regression" if alarm else ("inconclusive" if ambiguous else "pass"),
        "releases": release_ids,
        "groups": groups,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    args = parser.parse_args()
    try:
        report = compare(
            *(json.loads(p.read_text()) for p in (args.baseline, args.candidate))
        )
    except (KeyError, TypeError, ValueError, OSError) as error:
        print(
            json.dumps(
                {"gqiVersion": 1, "status": "inconclusive", "reason": str(error)}
            )
        )
        return 2
    print(json.dumps(report, indent=2))
    return {"pass": 0, "regression": 1, "inconclusive": 2}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
