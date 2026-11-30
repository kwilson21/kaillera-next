"""Score GQI release comparisons against independently assigned local cohort labels."""

import argparse
import json
from pathlib import Path

from benchmark_network import mesh_roles
from compare_gameplay_quality import BOUNDS, INPUT_LATENCY_BOUNDS, compare, release_identities


def evaluate(cases, directory):
    if not isinstance(cases, list) or not cases:
        raise ValueError("The manifest needs a nonempty list of cohorts")
    ids = set()
    releases = set()
    results = []
    for case in cases:
        label = case["id"]
        if not isinstance(label, str) or not label.strip() or label in ids:
            raise ValueError("Each independently labeled cohort needs a distinct ID")
        ids.add(label)
        expected = case["expected"]
        if not isinstance(expected, list):
            raise ValueError(f"{label}: expected must contain component observations, or [] for a neutral release")
        targets = set()
        for target in expected:
            key = (target["profile"], target["config"], target["role"], target["component"])
            if key[2] not in (*mesh_roles(2), *mesh_roles(4)) or key[3] not in (BOUNDS.keys() | INPUT_LATENCY_BOUNDS.keys()):
                raise ValueError(f"{label}: unknown peer or GQI component")
            targets.add(key)
        row = {"id": label, "label": "positive" if targets else "neutral"}
        results.append(row)
        try:
            baseline, candidate = [json.loads((directory / case[k]).read_text()) for k in ("baseline", "candidate")]
            release_pair = tuple(
                sorted(
                    json.dumps(release["sha256"], sort_keys=True)
                    for release in release_identities(baseline, candidate)
                )
            )
        except (ValueError, OSError, TypeError, KeyError) as error:
            row.update(outcome="inconclusive", reason=str(error))
            continue
        if release_pair in releases:
            raise ValueError(f"{label}: this served release pair has already been scored")
        releases.add(release_pair)
        try:
            comparison = compare(baseline, candidate)
        except (ValueError, OSError, TypeError, KeyError) as error:
            row.update(outcome="inconclusive", reason=str(error))
            continue
        observed = set()
        alerts = set()
        ambiguous = set()
        for group in comparison["groups"]:
            for component, result in group["components"].items():
                key = (group["profile"], group["config"], group["role"], component)
                observed.add(key)
                if result["regression"]:
                    alerts.add(key)
                if result.get("ambiguous"):
                    ambiguous.add(key)
        row["alerts"] = sorted(alerts)
        row["ambiguous"] = sorted(ambiguous)
        if targets - observed:
            raise ValueError(f"{label}: expected observation absent from the measured workload")
        if targets:
            if targets & alerts:
                row["outcome"] = "detected"
            elif targets & ambiguous:
                row["outcome"] = "inconclusive"
            else:
                row["outcome"] = "missed"
        else:
            if alerts:
                row["outcome"] = "false_alert"
            elif ambiguous:
                row["outcome"] = "inconclusive"
            else:
                row["outcome"] = "quiet"

    positive = sum(r["label"] == "positive" for r in results)
    neutral = len(results) - positive
    detected = sum(r["outcome"] == "detected" for r in results)
    false_alerts = sum(r["outcome"] == "false_alert" for r in results)
    abstentions = sum(r["outcome"] == "inconclusive" for r in results)
    status = "inconclusive"
    if positive >= 20 and neutral >= 20 and not abstentions:
        status = "pass" if 100 * detected >= 95 * positive and 100 * false_alerts <= 5 * neutral else "fail"
    return {
        "gqiVersion": 1,
        "status": status,
        "positive": positive,
        "detected": detected,
        "neutral": neutral,
        "falseAlerts": false_alerts,
        "inconclusive": abstentions,
        "cases": results,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "manifest", type=Path, help="JSON cohort list; benchmark matrix paths are relative to this file"
    )
    args = parser.parse_args()
    try:
        report = evaluate(json.loads(args.manifest.read_text()), args.manifest.parent)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(2, f"Invalid labeled panel: {error}\n")
    print(json.dumps(report, indent=2))
    return {"pass": 0, "fail": 1, "inconclusive": 2}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
