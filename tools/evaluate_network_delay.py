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


def timing_samples(metrics, kind):
    timing = metrics.get(kind) or {}
    samples = {}
    for role in ("host", "guest"):
        sample = timing.get(role) or {}
        count = sample.get("samples")
        if kind == "inputTiming":
            p50, p95 = sample.get("p50Ms"), sample.get("p95Ms")
            unmatched = sample.get("unmatched")
            censored = sample.get("censored", 0)
            if (
                type(count) is not int
                or count < 5
                or type(unmatched) is not int
                or unmatched != 0
                or type(censored) is not int
                or censored < 0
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
            if "censored" in sample:
                samples[role]["censored"] = censored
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


def rendered_sample(metrics):
    capture = metrics.get("compositedFrames") or {}
    if (
        capture.get("cropSize") != [64, 48]
        or capture.get("channelDifferenceThreshold") != 16
    ):
        return None
    peers = capture.get("peers") or {}
    for role in ("host", "guest"):
        peer = peers.get(role) or {}
        if (
            peer.get("geometryChanged") is not False
            or peer.get("timelineChanged") is not False
        ):
            return None

    groups = {}
    for label in ("unchanged", "host", "guest", "both", "unverified"):
        data = (capture.get("fighterState") or {}).get(label) or {}
        counts = tuple(
            data.get(key)
            for key in ("eligibleFrames", "frames", "framesWithFourChangedCells")
        )
        if not all(type(value) is int for value in counts):
            return None
        eligible, paired, changed = counts
        if not 0 <= changed <= paired <= eligible:
            return None
        groups[label] = counts
    overlap, paired, _ = map(sum, zip(*groups.values(), strict=True))
    verified = overlap - groups["unverified"][0]
    if (
        verified <= 0
        or paired <= groups["unverified"][1]
        or overlap != capture.get("overlapFrames")
        or paired != capture.get("sameFramePairs")
    ):
        return None

    eligible, observed, changed = map(
        sum, zip(groups["host"], groups["guest"], strict=True)
    )
    # Uncaptured one-sided corrections may differ in the compositor too.
    return {
        "verifiedFrames": verified,
        "pairedVerifiedFrames": paired - groups["unverified"][1],
        "unverifiedFrames": groups["unverified"][0],
        "oneSidedEligibleFrames": eligible,
        "oneSidedPairedFrames": observed,
        "oneSidedDifferentFrames": changed,
        "bothCorrectedFrames": groups["both"][0],
        "unchangedPairedFrames": groups["unchanged"][1],
        "unchangedDifferentFrames": groups["unchanged"][2],
        "oneSidedDifferentShare": {
            "lower": changed / verified,
            "upper": (changed + eligible - observed) / verified,
        },
    }


def selector_choice(metrics, mode, startup_fixture):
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
    return {"autoFrames": auto, "proposedFrames": proposed, "appliedFrames": applied}


def live_delay_sample(
    trial, mode, requested_timing, startup_fixture, fixed=None, *, rendered=False
):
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
    transport = None
    if fixed is None:
        choice = selector_choice(metrics, mode, startup_fixture)
        if choice is None:
            return None
    else:
        applied, transport = fixed
        if (
            metrics.get("delayRecommendation") is not None
            or type(metrics.get("requestedDelayFrames")) is not int
            or metrics["requestedDelayFrames"] != applied
            or metrics.get("requestedTransport") != transport
        ):
            return None
        choice = {"appliedFrames": applied, "transport": transport}
    peers = [metrics.get(role) or {} for role in ("host", "guest")]
    if any(
        peer.get("delayFrames") != choice["appliedFrames"]
        or (transport is not None and peer.get("transport") != transport)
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
        **choice,
        worstFps=fps,
        replayStepsPerSecond=replay,
        worstStallShare=stall,
    )
    for kind in requested_timing:
        if (samples := timing_samples(metrics, kind)) is None:
            return None
        result[kind] = samples
    if rendered:
        result["renderedCorrections"] = rendered_sample(metrics)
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


def fixed_settings(matrix, names):
    arms = []
    for name in names:
        options = matrix["configs"][name]
        if not isinstance(options, dict) or set(options) != {
            "BENCH_FRAME_DELAY",
            "BENCH_TRANSPORT",
        }:
            raise ValueError("a fixed arm must request only input delay and transport")
        frames = options["BENCH_FRAME_DELAY"]
        transport = options["BENCH_TRANSPORT"]
        if (
            not isinstance(frames, str)
            or not frames.isascii()
            or not frames.isdecimal()
            or int(frames) <= 0
            or transport not in ("dual", "reliable")
        ):
            raise ValueError("invalid fixed delay or transport")
        arms.append((int(frames), transport))
    if arms[0][0] <= arms[1][0] or arms[0][1] != arms[1][1]:
        raise ValueError(
            "both arms need the same transport and a smaller candidate delay"
        )
    return arms


def paired_live_trials(matrix, fixed_pair=None):
    if matrix.get("version") != 2 or matrix.get("quality_windows"):
        raise ValueError("use a version 2 startup-selector matrix")
    startup_fixture = matrix.get("startup_fixture", False)
    if type(startup_fixture) is not bool:
        raise ValueError("invalid startup fixture declaration")
    if fixed_pair is not None and startup_fixture:
        raise ValueError(
            "fixed delay comparisons cannot use a selector startup fixture"
        )
    names = fixed_pair or ("selector-shadow", "selector-lab")
    fixed = fixed_settings(matrix, names) if fixed_pair else (None, None)
    labels = ("reference", "candidate") if fixed_pair else ("shadow", "apply")
    pairs = defaultdict(dict)
    for trial in matrix["trials"]:
        config = trial["config"]
        if config not in names:
            continue
        pair = pairs[(trial["profile"], trial["seed"])]
        if config in pair:
            raise ValueError("duplicate delay trial for the same profile and seed")
        pair[config] = trial
    if not pairs:
        raise ValueError("the matrix has no requested delay trials")

    requested_timing = [
        key
        for flag, key in (
            ("input_timing", "inputTiming"),
            ("presentation_timing", "presentationTiming"),
        )
        if matrix.get(flag) is True
    ]
    rendered = matrix.get("composited_frames") is True
    rows = []
    for (profile, seed), pair in sorted(pairs.items()):
        reference = live_delay_sample(
            pair.get(names[0]),
            "shadow",
            requested_timing,
            startup_fixture,
            fixed[0],
            rendered=rendered,
        )
        candidate = live_delay_sample(
            pair.get(names[1]),
            "apply",
            requested_timing,
            startup_fixture,
            fixed[1],
            rendered=rendered,
        )
        row = {
            "profile": profile,
            "seed": seed,
            labels[0]: reference,
            labels[1]: candidate,
        }
        if reference is None or candidate is None:
            row["status"] = "unverified"
        elif fixed_pair is None and reference["autoFrames"] != candidate["autoFrames"]:
            row["status"] = "different-auto-delay"
        elif (
            fixed_pair is None
            and reference["proposedFrames"] != candidate["proposedFrames"]
        ):
            row["status"] = "different-proposal"
        else:
            gain = reference["appliedFrames"] - candidate["appliedFrames"]
            fps_change = candidate["worstFps"] - reference["worstFps"]
            row.update(
                **paired_timing_changes(reference, candidate, requested_timing),
                savedFrames=gain,
                worstFpsChange=fps_change,
                replayRateChange=candidate["replayStepsPerSecond"]
                - reference["replayStepsPerSecond"],
                stallShareChange=candidate["worstStallShare"]
                - reference["worstStallShare"],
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
            if rendered:
                before, after = (
                    reference["renderedCorrections"],
                    candidate["renderedCorrections"],
                )
                row["renderedCorrectionShareChange"] = None
                if before is not None and after is not None:
                    a, b = (
                        before["oneSidedDifferentShare"],
                        after["oneSidedDifferentShare"],
                    )
                    row["renderedCorrectionShareChange"] = {
                        "lower": b["lower"] - a["upper"],
                        "upper": b["upper"] - a["lower"],
                    }
        rows.append(row)
    return {
        **(
            {"fixedDelayPair": dict(zip(labels, names, strict=True))}
            if fixed_pair
            else {}
        ),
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
    pairs = parser.add_mutually_exclusive_group()
    pairs.add_argument("--paired-matrix", action="store_true")
    pairs.add_argument(
        "--fixed-delay-pair", nargs=2, metavar=("REFERENCE", "CANDIDATE")
    )
    args = parser.parse_args()
    source = args.dataset.read_bytes()
    dataset = json.loads(source)
    if args.paired_matrix or args.fixed_delay_pair:
        try:
            comparison = paired_live_trials(dataset, args.fixed_delay_pair)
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
    args.out.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
