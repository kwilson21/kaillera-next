"""Fit and score small network classifiers against held-out link families."""

from __future__ import annotations

import argparse
import bisect
import json
import math
import statistics
import time
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
from random import Random

CLASSES = ("Excellent", "Good", "Fair", "Poor", "Unstable")
FEATURES = (
    "rttMedian",
    "rttTail",
    "orderedGap",
    "orderedLongestGap",
    "fastGap",
    "normalStep",
)
FEATURES_WITH_FAST_GAPS = (
    *FEATURES[:-1],
    "fastFrameMissingShare",
    "fastFrameLongestGap",
    FEATURES[-1],
)
WIDTH = len(CLASSES)
SCALE = 1024
# Rollback's MAX_STALL_MS + RESEND_TIMEOUT_MS, modeled in specs/tick_deadlines.qnt.
INPUT_STALL_TIMEOUT_SECONDS = 5
# The pacing criterion in tests/network-quality-windows.mjs uses these limits.
MIN_FAIR_PROGRESS_FPS = 30
FRAME_BUDGET_MS = 1000 / 60
VISIBLE_REPLAY_LIMIT = 7
STATISTICAL_CADENCE_MODELS = (
    "statistical_cadence",
    "statistical_deadline",
    "statistical_pacing",
    "statistical_replay",
)
TRAINING = {
    "seed": 12971,
    "epochs": 28,
    "quantizationScale": SCALE,
    "hiddenUnits": 8,
    "treeDepth": 3,
}
NATIVE_FINE_TUNING = {"version": 1, "epochs": 12, "learningRate": 0.012}
DEFAULT_NATIVE_SHARE = 50


def observation_features(observation, fast_frame_gaps=False):
    if not observation or not observation["timingCoverage"]:
        return None
    rtt = observation.get("rtt")
    ordered = observation["arrivalGaps"].get("lockstep")
    fast = observation["arrivalGaps"].get("rollback-input")
    step = observation.get("normalStepP95Ms")
    if (
        not rtt
        or not ordered
        or rtt["samples"] < 8
        or ordered["samples"] < 12
        or step is None
    ):
        return None
    values = (
        rtt["p50Ms"] / 200,
        (rtt["p95Ms"] - rtt["p50Ms"]) / 100,
        ordered["p95Ms"] / 100,
        ordered["maxMs"] / 1000,
        fast["p95Ms"] / 100 if fast and fast["samples"] >= 12 else -1,
        step / 30,
    )
    if not all(map(math.isfinite, values)):
        return None
    if fast_frame_gaps:
        gaps = observation.get("fastFrameGaps") or {}
        seen, missing, longest = (
            gaps.get(name)
            for name in ("observedFrames", "missingFrames", "longestGapFrames")
        )
        if (
            all(type(value) is int for value in (seen, missing, longest))
            and seen >= 12
            and 0 <= longest <= missing
            and seen + missing <= 1200
        ):
            extra = (8 * missing / (seen + missing), longest / 8)
        else:
            extra = (-1, -1)
        values = (*values[:-1], *extra, values[-1])
    return tuple(max(-1, min(8, value)) for value in values)


def distribution(counts):
    total = sum(counts) + WIDTH
    return [(count + 1) / total for count in counts]


def softened(index, confidence):
    return [
        confidence if i == index else (1 - confidence) / (WIDTH - 1)
        for i in range(WIDTH)
    ]


def heuristic(features, stall_timeout_seconds=None, *, fast_covers_ordered_gap=False):
    rtt, tail, gap, longest, fast = features[:5]
    if not fast_covers_ordered_gap:
        if longest >= 2.0 or (fast < 0 and longest > 1.1):
            grade = (
                4
                if stall_timeout_seconds is None or longest >= stall_timeout_seconds
                else 3
            )
            return softened(grade, 0.70)
        if longest >= 0.23 and (fast < 0 or fast > 0.65):
            return softened(3, 0.62)
    network_gap = (
        fast if fast_covers_ordered_gap else (min(gap, fast) if fast >= 0 else gap)
    )
    arrival_ms = 100 * rtt + 30 * tail + max(0, 100 * network_gap - 1000 / 60) / 4
    likely_depth = math.ceil(arrival_ms * 60 / 1000) - 4
    bucket = bisect.bisect_left((1, 4, VISIBLE_REPLAY_LIMIT), likely_depth)
    return softened(bucket, 0.62)


def key_for_lookup(features):
    rtt, _, gap, longest, fast = features[:5]
    frame_gap_bucket = (
        (
            bisect.bisect_right((0, 0.08, 0.32), features[5]),
            bisect.bisect_right((0, 0.25, 0.5), features[6]),
        )
        if len(features) == len(FEATURES_WITH_FAST_GAPS)
        else ()
    )
    return ":".join(
        map(
            str,
            (
                bisect.bisect_right((0.48, 0.95, 1.45, 1.9), rtt),
                bisect.bisect_right(
                    (0.22, 0.55, 1.2), min(gap, fast) if fast >= 0 else gap
                ),
                bisect.bisect_right((0.10, 0.24, 0.9, 2.0), longest),
                int(fast < 0),
                *frame_gap_bucket,
            ),
        )
    )


def fit_lookup(rows):
    table = defaultdict(lambda: [0] * WIDTH)
    for x, y in rows:
        table[key_for_lookup(x)][y] += 1
    return {
        key: distribution(counts) for key, counts in table.items() if sum(counts) >= 8
    }


def gini_cost(counts):
    total = sum(counts)
    return total - sum(count * count for count in counts) / total


def histogram(rows):
    counts = Counter(y for _, y in rows)
    return [counts[index] for index in range(WIDTH)]


def fit_tree(rows, depth):
    leaf = {"probabilities": distribution(histogram(rows))}
    if not depth or len(rows) < 24:
        return leaf
    best_cost = gini_cost(histogram(rows))
    best = None
    for column in range(len(rows[0][0])):
        ordered = sorted(x[column] for x, _ in rows)
        for boundary in sorted({ordered[len(ordered) * i // 8] for i in range(1, 8)}):
            left = [row for row in rows if row[0][column] < boundary]
            right = [row for row in rows if row[0][column] >= boundary]
            if min(len(left), len(right)) < 12:
                continue
            cost = gini_cost(histogram(left)) + gini_cost(histogram(right))
            if cost < best_cost:
                best_cost, best = cost, (column, boundary, left, right)
    if best is None:
        return leaf
    column, boundary, left, right = best
    return {
        "column": column,
        "boundary": boundary,
        "left": fit_tree(left, depth - 1),
        "right": fit_tree(right, depth - 1),
    }


def softmax(values):
    maximum = max(values)
    scaled = [math.exp(value - maximum) for value in values]
    total = sum(scaled)
    return [value / total for value in scaled]


def dot(a, b):
    return sum(x * y for x, y in zip(a, b, strict=True))


def native_fine_tune_counts(synthetic_count, native_count, native_share):
    total_updates = native_count + min(synthetic_count, native_count)
    native_updates = max(native_count, (total_updates * native_share + 50) // 100)
    return native_updates, total_updates - native_updates


def dense_training_batches(rows, native_rows, rng, native_share=DEFAULT_NATIVE_SHARE):
    batch = list(rows)
    for epoch in range(TRAINING["epochs"]):
        rng.shuffle(batch)
        yield batch, 0.033 / (1 + epoch / 9)
    if not native_rows:
        return
    native_count, synthetic_count = native_fine_tune_counts(
        len(rows), len(native_rows), native_share
    )
    for _ in range(NATIVE_FINE_TUNING["epochs"]):
        # Repeat measured windows when needed to keep the update budget fixed.
        repeated = rng.choices(native_rows, k=native_count - len(native_rows))
        synthetic = rng.sample(rows, synthetic_count)
        batch = [*native_rows, *repeated, *synthetic]
        rng.shuffle(batch)
        yield batch, NATIVE_FINE_TUNING["learningRate"]


def fit_dense(
    rows,
    hidden_units,
    feature_count=None,
    *,
    native_rows=(),
    native_share=DEFAULT_NATIVE_SHARE,
):
    if feature_count is None:
        feature_count = len(FEATURES)
    rng = Random(TRAINING["seed"])
    hidden = [
        [rng.uniform(-0.15, 0.15) for _ in range(feature_count + 1)]
        for _ in range(hidden_units)
    ]
    outputs = [
        [rng.uniform(-0.15, 0.15) for _ in range((hidden_units or feature_count) + 1)]
        for _ in range(WIDTH)
    ]
    for batch, rate in dense_training_batches(rows, native_rows, rng, native_share):
        for x, label in batch:
            x = (*x, 1)
            z = [max(0, dot(weights, x)) for weights in hidden]
            inputs = (*z, 1) if hidden else x
            probs = softmax([dot(weights, inputs) for weights in outputs])
            errors = [value - (i == label) for i, value in enumerate(probs)]
            for j, weights in enumerate(hidden):
                if z[j] > 0:
                    grad = sum(
                        err * row[j] for err, row in zip(errors, outputs, strict=True)
                    )
                    for i, value in enumerate(x):
                        weights[i] -= rate * grad * value
            for j, weights in enumerate(outputs):
                for i, value in enumerate(inputs):
                    weights[i] -= rate * errors[j] * value
    return {
        "hidden": [[round(value * SCALE) for value in row] for row in hidden],
        "outputs": [[round(value * SCALE) for value in row] for row in outputs],
    }


def quantized_input(features):
    return tuple(round(value * SCALE) for value in features)


def dense_scores(model, values):
    inputs = (*values, SCALE)
    if model["hidden"]:
        inputs = tuple(max(0, dot(row, inputs) // SCALE) for row in model["hidden"]) + (
            SCALE,
        )
    return [dot(row, inputs) for row in model["outputs"]]


def classify(name, model, observation, fast_frame_gaps=False):
    if name == "delay_label":
        delay = observation.get("autoDelayFrames")
        if delay is None:
            return None
        return softened(bisect.bisect_left((2, 4, 6), delay), 1.0)
    x = observation_features(observation, fast_frame_gaps)
    # Device pressure is an attribution gap, so keep it eligible for a wider
    # diagnostic without assigning a connection-quality grade.
    if x is None or x[-1] >= 0.8:
        return None
    fast_cadence = None
    if name in STATISTICAL_CADENCE_MODELS and fast_frame_gaps and x[-3] >= 0:
        duration = observation.get("durationMs") or 0
        if duration > 0:
            fast_cadence = (
                1000 * observation["fastFrameGaps"]["observedFrames"] / duration
            )
            if x[-3] == 0 and fast_cadence < model["minFps"]:
                return None
    if name == "statistical" or name in STATISTICAL_CADENCE_MODELS:
        forward_fps = observation.get("forwardFps")
        fast_advance_gap = (observation.get("fastFrameGaps") or {}).get(
            "maxAdvanceGapMs"
        )
        fast_covers_ordered_gap = (
            name in ("statistical_pacing", "statistical_replay")
            and x[3] >= 2
            and x[4] >= 0
            and fast_cadence is not None
            and fast_cadence >= model["minFps"]
            and observation["fastFrameGaps"]["longestGapFrames"] <= VISIBLE_REPLAY_LIMIT
            and type(fast_advance_gap) in (int, float)
            and 0 <= fast_advance_gap <= VISIBLE_REPLAY_LIMIT * FRAME_BUDGET_MS
            and forward_fps is not None
            and math.isfinite(forward_fps)
            and forward_fps >= model["minFps"]
            and observation["normalStepP95Ms"] < model["frameBudgetMs"]
        )
        probabilities = heuristic(
            x,
            model.get("stallTimeoutSeconds"),
            fast_covers_ordered_gap=fast_covers_ordered_gap,
        )
        if (
            name in ("statistical_pacing", "statistical_replay")
            and probabilities[3] > 0.5
            and x[4] < 0
            and forward_fps is not None
            and math.isfinite(forward_fps)
            and forward_fps >= model["minFairProgressFps"]
            and observation["normalStepP95Ms"] < model["frameBudgetMs"]
        ):
            return softened(2, 0.62)
        earlier_depth = observation.get("replayDepthP95")
        if (
            name == "statistical_replay"
            and max(probabilities[:3]) > 0.5
            and x[4] >= 0
            and type(earlier_depth) is int
            and 0 <= earlier_depth <= 7
            and forward_fps is not None
            and math.isfinite(forward_fps)
            and forward_fps >= model["minFairProgressFps"]
            and observation["normalStepP95Ms"] < model["frameBudgetMs"]
        ):
            return softened(bisect.bisect_left((1, 4), earlier_depth), 0.62)
        return probabilities
    if name == "lookup":
        return model.get(key_for_lookup(x)) or heuristic(x)
    if name == "tree":
        while "probabilities" not in model:
            model = model["left" if x[model["column"]] < model["boundary"] else "right"]
        return model["probabilities"]
    scores = dense_scores(model, quantized_input(x))
    return softmax([score / (SCALE * SCALE) for score in scores])


def evaluate(name, model, sessions, fast_frame_gaps=False):
    confusion = [[0] * (WIDTH + 1) for _ in CLASSES]
    device = Counter()
    eligible = Counter()
    transitions = Counter()
    displayed_correct = 0
    times = []
    brier = []
    bins = defaultdict(list)
    for session in sessions:
        previous = None
        previous_truth = None
        shown = None
        pending = None
        family = session["family"]
        for window in session["windows"]:
            start = time.perf_counter_ns()
            probabilities = classify(
                name, model, window["observation"], fast_frame_gaps
            )
            times.append(time.perf_counter_ns() - start)
            guess = probabilities.index(max(probabilities)) if probabilities else None
            if guess is None or shown is None or guess == shown or pending == guess:
                new_shown, pending = guess, None
            else:
                new_shown, pending = shown, guess
            if window["grade"] is None:
                if session["deviceControl"]:
                    device["total"] += 1
                    device["unknown"] += guess is None
                previous, shown, previous_truth = guess, new_shown, None
                continue
            truth = CLASSES.index(window["grade"])
            eligible["total"] += 1
            eligible[f"{family}:total"] += 1
            eligible["scored"] += guess is not None
            eligible[f"{family}:correct"] += guess == truth
            confusion[truth][guess if guess is not None else WIDTH] += 1
            if probabilities is not None:
                confidence = probabilities[guess]
                bins[min(9, int(confidence * 10))].append((confidence, guess == truth))
                brier.append(
                    sum((p - (i == truth)) ** 2 for i, p in enumerate(probabilities))
                )
            if previous_truth == truth and previous is not None and guess is not None:
                transitions["windows"] += 1
                transitions["raw"] += guess != previous
                transitions["hysteresis"] += new_shown != shown
            displayed_correct += new_shown == truth
            previous, shown, previous_truth = guess, new_shown, truth

    correct = sum(confusion[i][i] for i in range(WIDTH))
    ece = sum(
        len(group)
        * abs(
            statistics.mean(x for x, _ in group)
            - statistics.mean(ok for _, ok in group)
        )
        for group in bins.values()
    )
    per_class = {}
    for i, key in enumerate(CLASSES):
        support = sum(confusion[i])
        predicted = sum(row[i] for row in confusion)
        per_class[key] = {
            "support": support,
            "precision": confusion[i][i] / predicted if predicted else None,
            "recall": confusion[i][i] / support if support else None,
        }
    return {
        "eligible": eligible["total"],
        "coverage": eligible["scored"] / max(1, eligible["total"]),
        "accuracy": correct / max(1, eligible["total"]),
        "hysteresisAccuracy": displayed_correct / max(1, eligible["total"]),
        "conditionalAccuracy": correct / eligible["scored"]
        if eligible["scored"]
        else None,
        "perClass": per_class,
        "confusionWithAbstentionColumn": confusion,
        "brierOnScored": statistics.mean(brier) if brier else None,
        "ece10OnScored": ece / len(brier) if brier else None,
        "deviceControls": dict(device),
        "stableTruthTransitions": dict(transitions),
        "p99PythonInferenceNs": sorted(times)[math.ceil(len(times) * 0.99) - 1],
        "serializedArtifactBytes": len(json.dumps(model, separators=(",", ":"))),
        "byFamily": {
            family: {
                "total": eligible[f"{family}:total"],
                "correct": eligible[f"{family}:correct"],
            }
            for family in sorted({session["family"] for session in sessions})
        },
    }


def live_sessions(path):
    data = path.read_bytes()
    matrix = json.loads(data)
    if matrix["version"] != 2 or not matrix.get("quality_windows"):
        raise ValueError(f"{path.name} is not a quality-window matrix")
    for trial in matrix["trials"]:
        hashes = trial.get("hashes", {})
        metrics = trial.get("metrics") or {}
        if (
            trial["exit"] != 0
            or trial.get("engine_error")
            or trial.get("harness_error")
            or trial.get("fixture_error")
            or (hashes.get("battleCoverage") or 0) < 0.8
            or hashes.get("gameplayMismatches") != 0
            or hashes.get("gameStateMismatches") != 0
            or metrics.get("schemaVersion") != 4
        ):
            continue
        for window in metrics["qualityWindows"].values():
            if window and window.get("outcome", {}).get("forwardFps") is not None:
                yield {
                    "family": trial["profile"],
                    "deviceControl": metrics["guestCpuRate"] > 1,
                    "windows": [window],
                }


def native_matrix_group(paths):
    """Check comparable native lab fixtures and return their battle seeds."""
    identity = None
    seeds = set()
    for path in paths:
        matrix = json.loads(path.read_bytes())
        if not all(
            matrix.get(flag) is True
            for flag in ("quality_windows", "native_renderer", "packet_relay")
        ):
            raise ValueError(
                f"{path.name} needs a native-renderer relay quality matrix"
            )
        current = tuple(
            matrix.get(key)
            for key in (
                "harness_commit",
                "harness_changes_sha256",
                "served_engine",
                "fixtures",
                "browser_builds",
                "battle_seconds",
            )
        )
        if any(value is None for value in current) or (
            identity is not None and current != identity
        ):
            raise ValueError(f"{path.name} does not match the native lab fixture")
        identity = current
        seeds.update(trial["seed"] for trial in matrix["trials"])
    return identity, seeds


def browser_observation(observation):
    if not observation:
        return None

    def numbers(record, fields):
        if not isinstance(record, dict):
            return None
        return {
            key: value
            for key in fields
            if type(value := record.get(key)) in (int, float) and math.isfinite(value)
        }

    arrivals = observation.get("arrivalGaps", {})
    return {
        "timingCoverage": observation.get("timingCoverage") is True,
        **numbers(observation, ("normalStepP95Ms", "durationMs", "forwardFps")),
        "rtt": numbers(observation.get("rtt"), ("samples", "p50Ms", "p95Ms")),
        "arrivalGaps": {
            "lockstep": numbers(
                arrivals.get("lockstep"), ("samples", "p95Ms", "maxMs")
            ),
            "rollback-input": numbers(
                arrivals.get("rollback-input"), ("samples", "p95Ms")
            ),
        },
        "fastFrameGaps": numbers(
            observation.get("fastFrameGaps"),
            ("observedFrames", "missingFrames", "longestGapFrames", "maxAdvanceGapMs"),
        ),
    }


def training_rows(sessions, fast_frame_gaps, *, reject_device_pressure=False):
    return [
        (values, CLASSES.index(window["grade"]))
        for session in sessions
        if not session["deviceControl"]
        for window in session["windows"]
        if window["grade"]
        and (values := observation_features(window["observation"], fast_frame_gaps))
        is not None
        and (not reject_device_pressure or values[-1] < 0.8)
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--matrix", type=Path, action="append", default=[])
    parser.add_argument("--train-native-matrix", type=Path, action="append", default=[])
    parser.add_argument(
        "--fine-tune-native",
        action="store_true",
        help="pretrain dense models on synthetic data, then fine-tune on measured and synthetic windows",
    )
    parser.add_argument(
        "--native-share",
        type=int,
        help="target percentage of measured updates during fine-tuning (50 to 100, default 50)",
    )
    parser.add_argument("--browser-cases", action="store_true")
    parser.add_argument("--fast-frame-gaps", action="store_true")
    parser.add_argument("--cadence-floor", type=float, default=45)
    args = parser.parse_args()
    if args.fine_tune_native and not args.train_native_matrix:
        parser.error("native fine-tuning requires a native training matrix")
    if args.native_share is not None and (
        not args.fine_tune_native
        or not DEFAULT_NATIVE_SHARE <= args.native_share <= 100
    ):
        parser.error(
            "--native-share requires --fine-tune-native and a value from 50 to 100"
        )
    native_share = (
        args.native_share if args.native_share is not None else DEFAULT_NATIVE_SHARE
    )
    data = args.dataset.read_bytes()
    dataset = json.loads(data)
    if dataset["version"] != 1:
        parser.error("unsupported synthetic dataset version")
    if args.fast_frame_gaps and dataset.get("featureVersion") != 2:
        parser.error(
            "generate receiver features with the simulator's --fast-frame-gaps"
        )
    if not 0 < args.cadence_floor <= 60 or (
        args.cadence_floor != 45 and not args.fast_frame_gaps
    ):
        parser.error(
            "a custom cadence floor needs receiver gaps and must be within the 60-Hz reference"
        )
    feature_version = 2 if args.fast_frame_gaps else 1
    features = FEATURES_WITH_FAST_GAPS if args.fast_frame_gaps else FEATURES
    development = [
        session
        for session in dataset["sessions"]
        if session["partition"] == "development"
    ]
    test = [
        session for session in dataset["sessions"] if session["partition"] == "test"
    ]
    development_families = {session["family"] for session in development}
    test_families = {session["family"] for session in test}
    if (
        not development_families
        or not test_families
        or development_families & test_families
    ):
        parser.error("development and test must use disjoint link families")
    fit_sessions = development
    native_rows = []
    train_matrices = {}
    if args.train_native_matrix:
        if not args.matrix:
            parser.error("native training requires a separate real holdout matrix")
        try:
            fit_identity, fit_seeds = native_matrix_group(args.train_native_matrix)
            test_identity, test_seeds = native_matrix_group(args.matrix)
        except (OSError, ValueError, KeyError) as error:
            parser.error(str(error))
        if (
            fit_identity != test_identity
            or not fit_seeds
            or not test_seeds
            or fit_seeds & test_seeds
        ):
            parser.error(
                "native training and holdout need matching fixtures and disjoint battle seeds"
            )
        native_sessions = [
            session
            for path in args.train_native_matrix
            for session in live_sessions(path)
        ]
        train_matrices = {
            "trainingMatrixSha256": [
                sha256(path.read_bytes()).hexdigest()
                for path in args.train_native_matrix
            ],
            "trainingSeeds": sorted(fit_seeds),
            "holdoutSeeds": sorted(test_seeds),
        }
        native_rows = training_rows(
            native_sessions, args.fast_frame_gaps, reject_device_pressure=True
        )
        if not native_rows:
            parser.error("no eligible native training windows")
        if not args.fine_tune_native:
            fit_sessions = native_sessions
    rows = (
        native_rows
        if native_rows and not args.fine_tune_native
        else training_rows(development, args.fast_frame_gaps)
    )
    if not rows:
        parser.error("no eligible training windows")
    fine_tuning_rows = native_rows if args.fine_tune_native else ()
    if fine_tuning_rows:
        native_count, synthetic_count = native_fine_tune_counts(
            len(rows), len(fine_tuning_rows), native_share
        )
        train_matrices["nativeFineTune"] = {
            **NATIVE_FINE_TUNING,
            "models": ["linear_int", "neural_int"],
            "nativeSharePercent": native_share,
            "nativeRowsPerEpoch": native_count,
            "syntheticRowsPerEpoch": synthetic_count,
        }
    models = {
        "delay_label": {},
        "statistical": {},
        "lookup": fit_lookup(rows),
        "tree": fit_tree(rows, TRAINING["treeDepth"]),
        "linear_int": fit_dense(
            rows,
            0,
            len(features),
            native_rows=fine_tuning_rows,
            native_share=native_share,
        ),
        "neural_int": fit_dense(
            rows,
            TRAINING["hiddenUnits"],
            len(features),
            native_rows=fine_tuning_rows,
            native_share=native_share,
        ),
    }
    if args.fast_frame_gaps:
        models["statistical_cadence"] = {"minFps": args.cadence_floor}
        models["statistical_deadline"] = {
            "minFps": args.cadence_floor,
            "stallTimeoutSeconds": INPUT_STALL_TIMEOUT_SECONDS,
        }
        models["statistical_pacing"] = {
            **models["statistical_deadline"],
            "minFairProgressFps": MIN_FAIR_PROGRESS_FPS,
            "frameBudgetMs": FRAME_BUDGET_MS,
        }
        models["statistical_replay"] = models["statistical_pacing"]
    real = [session for path in args.matrix for session in live_sessions(path)]
    if args.matrix and not real:
        parser.error("no valid multiplayer quality windows")
    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    result = {
        "version": 1,
        **train_matrices,
        "datasetSha256": sha256(data).hexdigest(),
        "training": TRAINING,
        "features": features,
        "classes": CLASSES,
        "developmentFamilies": sorted({session["family"] for session in fit_sessions}),
        "testFamilies": sorted(test_families),
        "test": {
            name: evaluate(name, model, test, args.fast_frame_gaps)
            for name, model in models.items()
        },
    }
    if args.train_native_matrix:
        result["trainingClassSupport"] = dict(
            Counter(CLASSES[label] for _, label in native_rows)
        )
    if real:
        result["realMatrixSha256"] = [
            sha256(path.read_bytes()).hexdigest() for path in args.matrix
        ]
        result["real"] = {
            name: evaluate(name, model, real, args.fast_frame_gaps)
            for name, model in models.items()
        }
    (args.out / "report.json").write_text(json.dumps(result, indent=2) + "\n")
    artifact = {
        "version": 1,
        **train_matrices,
        "featureVersion": feature_version,
        "datasetSha256": result["datasetSha256"],
        "training": TRAINING,
        "features": features,
        "classes": CLASSES,
        "models": models,
    }
    (args.out / "models.json").write_text(json.dumps(artifact) + "\n")
    if args.browser_cases:
        vectors = sorted(
            {
                quantized_input(values)
                for session in test
                for window in session["windows"]
                if (
                    values := observation_features(
                        window["observation"], args.fast_frame_gaps
                    )
                )
                is not None
                and values[-1] < 0.8
            }
        )
        cases = {
            "version": 1,
            "syntheticOnly": not (args.matrix or args.train_native_matrix),
            **({"featureVersion": feature_version} if args.fast_frame_gaps else {}),
            "datasetSha256": artifact["datasetSha256"],
            "cases": [
                {
                    "input": values,
                    "scores": {
                        name: dense_scores(models[name], values)
                        for name in ("linear_int", "neural_int")
                    },
                }
                for values in vectors
            ],
        }
        if args.fast_frame_gaps:
            statistical_cases = []
            for session in (*test, *real):
                for window in session["windows"]:
                    observation = window["observation"]
                    expected = {}
                    for policy in ("deadline", "pacing"):
                        name = f"statistical_{policy}"
                        scores = classify(name, models[name], observation, True)
                        expected[policy] = (
                            CLASSES[scores.index(max(scores))] if scores else None
                        )
                    statistical_cases.append(
                        {
                            "observation": browser_observation(observation),
                            "expected": expected,
                        }
                    )
            cases["statistical"] = {
                "version": 1,
                "minCompleteCadence": args.cadence_floor,
                "cases": statistical_cases,
            }
        (args.out / "browser-cases.json").write_text(json.dumps(cases) + "\n")


if __name__ == "__main__":
    main()
