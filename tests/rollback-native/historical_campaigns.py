"""Compare native schedulers on the same historical engines, repairs and seeds."""

import ctypes
import hashlib
import random
import statistics
import subprocess
import time
from pathlib import Path

from input_arrival_scenarios import ArrivalWindow, arrival_campaign, play
from recovery_scenarios import Action, campaign, run_schedule
from stick_scenarios import replay_stick, stick_campaign

# The two recovery violations share both the protocol and the scheduler.
HISTORY = (
    ("recovery", "cf6126d2", "fc0b93d6", "stale-saved-timeline"),
    ("recovery", "b85bd25f", "1aaad8b6", "forward-before-live-frontier"),
    ("arrivals", "e7c4940a", "df846826", "confirmed-input-changed-during-replay"),
    ("sticks", "51ff2077", "9f63ab69", "authoritative-stick"),
)
BUDGET_MS = (10, 25, 50, 100, 250)


def prepare_history(directory):
    """Build all arms with the same fixture and optimization, from the stated revisions."""
    directory.mkdir(parents=True, exist_ok=True)
    script = Path(__file__).with_name("build_native.sh")
    revisions = [rev for _, before, fixed, _ in HISTORY for rev in (before, fixed)]
    for rev in [*revisions, "current"]:
        subprocess.run([script, "--revision", rev, directory / f"{rev}-O2.so"], check=True)


def _search(lib, family, seed, directed, *, first_only=True):
    if family == "recovery":
        return campaign(lib, seed, 8, directed=directed, first_only=first_only)
    if family == "arrivals":
        return arrival_campaign(lib, seed, 4, directed, first_only=first_only)
    return stick_campaign(lib, seed, 4, directed, first_only=first_only)


def _replay(lib, family, finding):
    if family == "recovery":
        return run_schedule(lib, [Action(*a) for a in finding["actions"]])[0]
    if family == "arrivals":
        return play(lib, ArrivalWindow(**finding["window"]))[1]
    return replay_stick(lib, finding["stick"])


def attribute_incidental_failure(libraries, family, signature, witness):
    for other_family, affected, repaired, invariant in HISTORY:
        if (other_family, invariant) != (family, signature):
            continue
        revisions = (affected, repaired, "current")
        controls = {revision: _replay(libraries[revision], family, witness) for revision in revisions}
        matched = list(controls.values()) == [signature, None, None]
        return {"repair": repaired, "controls": controls, "matched": matched}
    return {"repair": None, "controls": {}, "matched": False}


def summarize(rows):
    seeds = sorted({r["seed"] for r in rows})
    repairs = {r["repair"] for r in rows}
    costs = {}
    for r in rows:
        seed = r["seed"]
        costs[seed] = max(costs.get(seed, 0.0), r["campaign_clock_seconds"])
    hits = [r for r in rows if r["confirmed_seconds"] is not None]
    total = sum(costs.values())
    horizons = {}
    for ms in BUDGET_MS:
        events = [r for r in hits if r["confirmed_seconds"] * 1000 <= ms]
        horizons[ms] = {
            "mean_distinct_repairs_per_campaign": len(events) / len(seeds),
            "repairs_across_all_seeds": sorted({r["repair"] for r in events}),
            "mean_censored_confirmation_ms_by_repair": {
                repair: (
                    sum(r["confirmed_seconds"] * 1000 for r in events if r["repair"] == repair)
                    + ms * (len(seeds) - sum(r["repair"] == repair for r in events))
                )
                / len(seeds)
                for repair in sorted(repairs)
            },
        }
    offsets = {}
    offset = 0.0
    for seed in seeds:
        offsets[seed] = offset
        offset += costs[seed]
    first = {}
    for r in hits:
        first.setdefault(r["repair"], offsets[r["seed"]] + r["confirmed_seconds"])
    return {
        "distinct_repairs": sorted(first),
        "first_confirmation_seconds_by_repair": first,
        "seed_reproductions": len(hits),
        "cpu_hours": total / 3600,
        "seed_reproductions_per_cpu_hour": len(hits) * 3600 / total,
        "mean_censored_first_invariant_seconds": statistics.mean(r["censored_seconds"] for r in rows),
        "budgets_ms": horizons,
    }


def compare_history(directory: Path, current_path: Path, first_seed: int, campaigns: int, reverse: bool):
    paths = {rev: directory / f"{rev}-O2.so" for _, old, fixed, _ in HISTORY for rev in (old, fixed)}
    paths["current"] = current_path
    identities = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in paths.items()}
    libraries = {key: ctypes.CDLL(str(path.resolve())) for key, path in paths.items()}
    current = libraries["current"]
    rows = []
    for seed in range(first_seed, first_seed + campaigns):
        order = list(HISTORY)
        random.Random(seed + 99991).shuffle(order)
        clocks = {False: 0.0, True: 0.0}
        for index, (family, old, fix, expected) in enumerate(order):
            for directed in (True, False) if (index + seed + reverse) % 2 else (False, True):
                start = time.process_time()
                before = _search(libraries[old], family, seed, directed)
                signature, witness = next(iter(before["findings"].items()), (None, None))
                controls = [_replay(lib, family, witness) for lib in (libraries[fix], current)] if witness else []
                confirmed = signature == expected and controls == [None, None]
                observed_at = clocks[directed] + time.process_time() - start if confirmed else None
                # An incidental first failure on an old repaired build must not hide later target failures.
                fixed = _search(libraries[fix], family, seed, directed, first_only=False)
                present = _search(current, family, seed, directed)
                incidental = [(finding, trace) for finding, trace in fixed["findings"].items() if finding != expected]
                if controls and controls[0] is not None and controls[0] != expected:
                    incidental.append((controls[0], witness))
                fixed_attribution = [
                    {
                        "signature": finding,
                        "witness": trace,
                        **attribute_incidental_failure(libraries, family, finding, trace),
                    }
                    for finding, trace in incidental
                ]
                clocks[directed] += time.process_time() - start
                rows.append(
                    {
                        "seed": seed,
                        "repair": fix,
                        "method": "contract" if directed else "uniform",
                        "family": family,
                        "signature": signature,
                        "witness": witness,
                        "witness_controls": controls,
                        "fixed_findings": sorted(fixed["findings"]),
                        "fixed_attribution": fixed_attribution,
                        "current_findings": sorted(present["findings"]),
                        "fixed_target": expected in fixed["findings"] or bool(controls and controls[0] == expected),
                        "current_witness_failure": bool(controls and controls[1] is not None),
                        "affected_cpu_seconds": before["cpu_seconds"],
                        "fixed_cpu_seconds": fixed["cpu_seconds"],
                        "current_cpu_seconds": present["cpu_seconds"],
                        "campaign_clock_seconds": clocks[directed],
                        "confirmed_seconds": observed_at,
                        "censored_seconds": witness["cpu_seconds_to_discovery"] if confirmed else before["cpu_seconds"],
                    }
                )
    invalid = sorted(
        {
            row["seed"]
            for row in rows
            if row["fixed_target"]
            or row["current_findings"]
            or row["current_witness_failure"]
            or any(not item["matched"] for item in row["fixed_attribution"])
        }
    )
    return {
        "libraries_sha256": identities,
        "rows": rows,
        "invalid_seeds": invalid,
        "summary": {}
        if invalid
        else {method: summarize([r for r in rows if r["method"] == method]) for method in ("uniform", "contract")},
    }
