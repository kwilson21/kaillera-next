"""Compare narrow delay reductions in simulated input deadlines."""

from __future__ import annotations

import argparse
import bisect
import json
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from random import Random
from statistics import mean

REGRESSION_EPOCHS = 22
REGRESSION_SEED = 30271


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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source = args.dataset.read_bytes()
    dataset = json.loads(source)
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
