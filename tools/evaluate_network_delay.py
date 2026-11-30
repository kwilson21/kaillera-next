"""Compare startup delay choices in simulated deadlines or paired browser trials."""

from __future__ import annotations

import argparse
import bisect
import json
import math
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
from random import Random
from statistics import mean

REGRESSION_EPOCHS = 22
REGRESSION_SEED = 30271
MAX_PAIRED_FPS_DROP = 2
LAB_MARGINS = {
    "minMedianInputGainMs": 25,
    "maxFpsDrop": MAX_PAIRED_FPS_DROP,
    "maxCaptureP95GapIncreaseMs": 2,
    "maxMissedCallbackShareIncrease": 0.005,
    "maxStallShareIncrease": 0.01,
    "maxReplayStepsPerSecondIncrease": 8,
}


def safe_reduction(window, frames, replay_fraction=1.0):
    delay = window["delay"]
    reference = str(delay["recommendation"]["autoFrames"])
    outcomes = delay["counterfactuals"]
    original, candidate = outcomes[reference], outcomes[str(frames)]
    return (
        (not candidate["timeout"] or original["timeout"])
        and candidate["lateBeyondVisibleLimit"] <= original["lateBeyondVisibleLimit"]
        and (candidate["replaySteps"] - original["replaySteps"]) * replay_fraction
        <= window["outcome"]["ticks"] / 4
    )


def observation(window):
    proposal = window["delay"]["recommendation"]
    link = proposal["links"][0]
    return proposal["autoFrames"], link["medianMs"], link["spreadMs"]


def key(features):
    auto, median, spread = features
    return (
        auto,
        bisect.bisect_right((100, 160, 200), median),
        bisect.bisect_right((16, 32, 64), spread),
    )


def vector(features):
    auto, median, spread = features
    return (1, auto / 10, median / 200, spread / 100)


def fit(rows):
    votes = defaultdict(list)
    for features, reduction in rows:
        votes[key(features)].append(reduction)
    # Sparse buckets fall back to Auto. Use the lower quartile within each
    # bucket so a few easy matches cannot justify a broadly aggressive choice.
    lookup = {
        bucket: sorted(v)[len(v) // 4] for bucket, v in votes.items() if len(v) >= 10
    }

    rng = Random(REGRESSION_SEED)
    training = list(rows)
    weights = [0.0] * 4
    for epoch in range(REGRESSION_EPOCHS):
        rng.shuffle(training)
        rate = 0.02 / (1 + epoch / 8)
        for features, target in training:
            x = vector(features)
            err = (
                sum(w * feature for w, feature in zip(weights, x, strict=True)) - target
            )
            weights = [
                w - rate * (err * feature + 0.01 * w)
                for w, feature in zip(weights, x, strict=True)
            ]
    return lookup, weights


def evaluate(sessions, pick, replay_fraction=1.0):
    totals = defaultdict(int)
    for session in sessions:
        for window in session["windows"]:
            original, _, _ = observation(window)
            frames = pick(window)
            if session["deviceControl"]:
                totals["deviceWindows"] += 1
                totals["deviceChanges"] += frames != original
                continue
            totals["windows"] += 1
            totals["changed"] += frames != original
            if not safe_reduction(window, frames, replay_fraction):
                totals["budgetFailures"] += 1
                continue
            totals["safeSavedFrames"] += original - frames
    report = {
        key: totals[key]
        for key in (
            "windows",
            "changed",
            "budgetFailures",
            "deviceWindows",
            "deviceChanges",
            "safeSavedFrames",
        )
    }
    report["meanSafeSavedFrames"] = totals["safeSavedFrames"] / max(
        1, totals["windows"]
    )
    return report


def run_experiment(development, heldout, replay_fraction):
    rows = []
    for session in development:
        if session["deviceControl"]:
            continue
        for window in session["windows"]:
            features = observation(window)
            best = min(
                int(k)
                for k in window["delay"]["counterfactuals"]
                if safe_reduction(window, int(k), replay_fraction)
            )
            rows.append((features, features[0] - best))
    lookup, weights = fit(rows)

    def regression(window):
        features = observation(window)
        estimate = sum(w * x for w, x in zip(weights, vector(features), strict=True))
        return max(1, features[0] - min(2, max(0, round(estimate))))

    policies = {
        "auto": lambda window: observation(window)[0],
        "deterministic": lambda window: window["delay"]["recommendation"][
            "proposedFrames"
        ],
        "lookup": lambda window: max(
            1, observation(window)[0] - lookup.get(key(observation(window)), 0)
        ),
        "regression": regression,
    }
    return {
        "replayFraction": replay_fraction,
        "developmentWindows": len(rows),
        "developmentSavings": sum(reduction > 0 for _, reduction in rows),
        "meanDevelopmentReduction": mean(y for _, y in rows),
        "regression": {
            "epochs": REGRESSION_EPOCHS,
            "seed": REGRESSION_SEED,
            "weights": weights,
        },
        "lookup": [{"key": k, "reduction": v} for k, v in sorted(lookup.items())],
        "results": {
            name: evaluate(heldout, pick, replay_fraction)
            for name, pick in policies.items()
        },
    }


def startup_probe_report(heldout):
    # The five windows of a match share its startup observation.
    pairs = [
        session["windows"][0]["delay"]["startupProbes"]
        for session in heldout
        if not session["deviceControl"]
    ]
    policies = {}
    for name in ("auto", "deterministic", "p90", "p95"):

        def pick(window):
            return window["delay"]["startupProbes"][0][name]

        policies[name] = {
            "differentDelays": sum(a[name] != b[name] for a, b in pairs),
            "sameReducedDelay": sum(
                a[name] == b[name] and a[name] < min(a["auto"], b["auto"])
                for a, b in pairs
            ),
            "fullReplayBound": evaluate(heldout, pick, 1.0),
            "quarterReplaySensitivity": evaluate(heldout, pick, 0.25),
        }
    return {"version": 1, "pairedStarts": len(pairs), "policies": policies}


def timing_samples(metrics, kind):
    timing = metrics.get(kind) or {}
    samples = {}
    for role in ("host", "guest"):
        sample = timing.get(role) or {}
        count = sample.get("samples")
        if kind == "inputTiming":
            p50, p95 = sample.get("p50Ms"), sample.get("p95Ms")
            unmatched = sample.get("unmatched")
            if (
                type(count) is not int
                or count < 5
                or type(unmatched) is not int
                or unmatched != 0
                or not nonnegative(p50)
                or not nonnegative(p95)
                or p50 > p95
            ):
                return None
            samples[role] = {
                "samples": count,
                "unmatched": unmatched,
                "p50Ms": p50,
                "p95Ms": p95,
            }
        else:
            missed = sample.get("missedCallbacks")
            burst = sample.get("burstCallbacks")
            p95 = sample.get("p95GapMs")
            if (
                sample.get("status") != "measuring"
                or type(count) is not int
                or count < 120
                or type(missed) is not int
                or missed < 0
                or (
                    burst is not None
                    and (type(burst) is not int or not 0 <= burst <= missed)
                )
                or not nonnegative(p95)
            ):
                return None
            samples[role] = {
                "samples": count,
                "missedCallbacks": missed,
                "burstCallbacks": burst,
                "missedCallbackShare": missed / (count + burst + missed)
                if burst is not None
                else None,
                "p95GapMs": p95,
            }
    return samples


def nonnegative(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def live_delay_sample(trial, mode, requested_timing, startup_fixture):
    if (
        not trial
        or trial["exit"] != 0
        or any(
            trial.get(key) for key in ("engine_error", "harness_error", "fixture_error")
        )
    ):
        return None
    hashes = trial.get("hashes") or {}
    compared, span = hashes.get("battleFramesCompared"), hashes.get("battleSpan")
    if (
        type(span) is not int
        or type(compared) is not int
        or span <= 0
        or compared != span
        or hashes.get("gameplayMismatches") != 0
        or hashes.get("gameStateMismatches") != 0
    ):
        return None
    metrics = trial.get("metrics") or {}
    recommendation = metrics.get("delayRecommendation") or {}
    if recommendation.get("mode") != mode:
        return None
    if startup_fixture and recommendation.get("fixtureUsed") is not True:
        return None
    if not startup_fixture and "fixtureUsed" in recommendation:
        return None
    auto = recommendation.get("autoFrames")
    applied = recommendation.get("appliedFrames")
    proposed = recommendation.get("proposedFrames")
    expected = auto if mode == "shadow" else proposed
    if (
        type(auto) is not int
        or type(applied) is not int
        or type(proposed) is not int
        or not 0 < applied <= auto
        or not 0 < proposed <= auto
        or applied != expected
    ):
        return None
    peers = [metrics.get(role) or {} for role in ("host", "guest")]
    if any(
        peer.get("delayFrames") != applied
        or peer.get("resyncs") != 0
        or peer.get("failedRollbacks") != 0
        for peer in peers
    ):
        return None
    try:
        fps = min(peer["gameFps"] for peer in peers)
        replay = sum(
            1000 * peer["profile"]["replaySteps"] / peer["windowMs"] for peer in peers
        )
        stall = max(
            peer["profile"]["stallTicks"] / peer["profile"]["ticks"] for peer in peers
        )
    except (KeyError, TypeError, ZeroDivisionError):
        return None
    if not all(
        isinstance(value, (int, float)) and math.isfinite(value) and value >= 0
        for value in (fps, replay, stall)
    ):
        return None
    result = dict(
        autoFrames=auto,
        proposedFrames=proposed,
        appliedFrames=applied,
        worstFps=fps,
        replayStepsPerSecond=replay,
        worstStallShare=stall,
    )
    for kind in requested_timing:
        if (samples := timing_samples(metrics, kind)) is None:
            return None
        result[kind] = samples
    return result


def paired_timing_changes(shadow, applied, requested):
    changes = {}
    if "inputTiming" in requested:
        changes["inputTimingGainMs"] = {
            role: {
                field: shadow["inputTiming"][role][field]
                - applied["inputTiming"][role][field]
                for field in ("p50Ms", "p95Ms")
            }
            for role in ("host", "guest")
        }
    if "presentationTiming" in requested:
        changes["presentationTimingChange"] = {}
        for role in ("host", "guest"):
            a, b = (
                shadow["presentationTiming"][role],
                applied["presentationTiming"][role],
            )
            before, after = a["missedCallbackShare"], b["missedCallbackShare"]
            changes["presentationTimingChange"][role] = {
                "p95GapMs": b["p95GapMs"] - a["p95GapMs"],
                "missedCallbacks": b["missedCallbacks"] - a["missedCallbacks"],
                "missedCallbackShare": (
                    after - before if before is not None and after is not None else None
                ),
            }
    return changes


def check_lab_margins(row):
    checks = {
        "fps": row["worstFpsChange"] >= -LAB_MARGINS["maxFpsDrop"],
        "stallShare": row["stallShareChange"] <= LAB_MARGINS["maxStallShareIncrease"],
        "replayStepsPerSecond": row["replayRateChange"]
        <= LAB_MARGINS["maxReplayStepsPerSecondIncrease"],
    }
    for role in ("host", "guest"):
        input_gain = row["inputTimingGainMs"][role]["p50Ms"]
        presentation = row["presentationTimingChange"][role]
        missed_share = presentation["missedCallbackShare"]
        checks[f"{role}.medianInputTime"] = (
            input_gain >= LAB_MARGINS["minMedianInputGainMs"]
        )
        checks[f"{role}.captureP95Gap"] = (
            presentation["p95GapMs"] <= LAB_MARGINS["maxCaptureP95GapIncreaseMs"]
        )
        checks[f"{role}.missedCallbackShare"] = (
            None
            if missed_share is None
            else missed_share <= LAB_MARGINS["maxMissedCallbackShareIncrease"]
        )
    return {
        "passed": all(checks.values()),
        "exceeded": [measure for measure, passed in checks.items() if passed is False],
        "missing": [measure for measure, passed in checks.items() if passed is None],
    }


def paired_live_trials(matrix):
    if matrix.get("version") != 2 or matrix.get("quality_windows"):
        raise ValueError("use a version 2 startup-selector matrix")
    startup_fixture = matrix.get("startup_fixture", False)
    if type(startup_fixture) is not bool:
        raise ValueError("invalid startup fixture declaration")
    pairs = defaultdict(dict)
    for trial in matrix["trials"]:
        config = trial["config"]
        if config not in ("selector-shadow", "selector-lab"):
            continue
        pair = pairs[(trial["profile"], trial["seed"])]
        if config in pair:
            raise ValueError("duplicate selector trial for the same profile and seed")
        pair[config] = trial
    if not pairs:
        raise ValueError("the matrix has no selector trials")

    requested_timing = [
        key
        for flag, key in (
            ("input_timing", "inputTiming"),
            ("presentation_timing", "presentationTiming"),
        )
        if matrix.get(flag) is True
    ]
    rows = []
    for (profile, seed), pair in sorted(pairs.items()):
        shadow = live_delay_sample(
            pair.get("selector-shadow"), "shadow", requested_timing, startup_fixture
        )
        applied = live_delay_sample(
            pair.get("selector-lab"), "apply", requested_timing, startup_fixture
        )
        row = {"profile": profile, "seed": seed, "shadow": shadow, "apply": applied}
        if shadow is None or applied is None:
            row["status"] = "unverified"
        elif shadow["autoFrames"] != applied["autoFrames"]:
            row["status"] = "different-auto-delay"
        elif shadow["proposedFrames"] != applied["proposedFrames"]:
            row["status"] = "different-proposal"
        else:
            gain = shadow["appliedFrames"] - applied["appliedFrames"]
            fps_change = applied["worstFps"] - shadow["worstFps"]
            row.update(
                **paired_timing_changes(shadow, applied, requested_timing),
                savedFrames=gain,
                worstFpsChange=fps_change,
                replayRateChange=applied["replayStepsPerSecond"]
                - shadow["replayStepsPerSecond"],
                stallShareChange=applied["worstStallShare"] - shadow["worstStallShare"],
                status="fallback"
                if gain == 0
                else (
                    "frame-rate-regression"
                    if fps_change < -MAX_PAIRED_FPS_DROP
                    else "measured-reduction"
                ),
            )
            if gain > 0 and len(requested_timing) == 2:
                row["labMargins"] = check_lab_margins(row)
        rows.append(row)
    return {
        "startupFixture": startup_fixture,
        "maxPairedFpsDrop": MAX_PAIRED_FPS_DROP,
        "labMarginLimits": LAB_MARGINS,
        "counts": dict(Counter(row["status"] for row in rows)),
        "pairs": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--paired-matrix", action="store_true")
    args = parser.parse_args()
    source = args.dataset.read_bytes()
    dataset = json.loads(source)
    if args.paired_matrix:
        try:
            comparison = paired_live_trials(dataset)
        except (ValueError, KeyError) as error:
            parser.error(str(error))
        report = {
            "version": 1,
            "matrixSha256": sha256(source).hexdigest(),
            **comparison,
        }
        args.out.write_text(json.dumps(report, indent=2) + "\n")
        return
    if dataset["version"] != 2:
        parser.error("use the simulated delay-counterfactual dataset")
    development = [s for s in dataset["sessions"] if s["partition"] == "development"]
    heldout = [s for s in dataset["sessions"] if s["partition"] == "test"]
    if (
        not development
        or not heldout
        or {s["family"] for s in development} & {s["family"] for s in heldout}
    ):
        parser.error("development and test require disjoint link families")
    report = {
        "version": 2,
        "datasetSha256": sha256(source).hexdigest(),
        "testFamilies": sorted({session["family"] for session in heldout}),
        "experiments": [
            run_experiment(development, heldout, fraction) for fraction in (1.0, 0.25)
        ],
    }
    if dataset.get("startupProbeVersion") == 1:
        report["startupProbes"] = startup_probe_report(heldout)
    args.out.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
