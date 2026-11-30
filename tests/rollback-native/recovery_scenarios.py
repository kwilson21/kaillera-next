"""Seeded multiplayer input and host-resync schedules for the native Rollback lab.

Run after build_native.sh with --seed and --trials. A failing report includes
the exact reduced schedule for --replay. The controller data is synthetic.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import random
import time
from pathlib import Path
from typing import NamedTuple

from input_arrival_scenarios import ArrivalWindow, arrival_campaign, play


# One step is a single emulated frame, including frames emulated during replay.
# Input offsets are measured behind the furthest live frame in this timeline.
class Action(NamedTuple):
    kind: str
    offset: int = 0
    slot: int = 1


def run_schedule(lib, actions):
    for action in actions:
        if action.kind not in {"input", "tick", "resync"} or not 0 <= action.offset <= 6 or action.slot not in {1, 2}:
            raise ValueError(f"invalid scenario action {action!r}")
    snapshot_for_frame = lib["kn_get_state_for_frame"]
    snapshot_for_frame.restype = ctypes.POINTER(ctypes.c_int32)
    lib.kn_get_rdram_ptr.restype = ctypes.c_void_p
    lib.kn_set_state_backend(0)
    lib.kn_set_delta_restore(0)
    lib.kn_set_delta_save_sparse(0)
    lib.kn_rollback_init(8, 1, 0, 3)
    lib.kn_set_true_rollback(1)
    lib.kn_set_rdram_preserve(ctypes.c_void_p(lib.kn_get_rdram_ptr()))
    lib.kn_test_set_live(1, 0)

    frontier = epoch_start = 0
    origin = 1
    for slot in (1, 2):
        lib.kn_feed_input(slot, 0, 0, 0, 0, 0, 0)
    seen = {(1, 0), (2, 0)}
    coverage = set()
    try:
        for index, action in enumerate(actions):
            frame = lib.kn_get_frame()
            pending = lib.kn_peek_pending_rollback() >= 0
            state = "pending" if pending else "replay" if frame < frontier else "live"
            if action.kind == "input":
                tag = frontier - action.offset
                key = (action.slot, tag)
                if tag < epoch_start or key in seen:
                    continue
                seen.add(key)
                buttons = 1 << ((tag + action.slot) % 4)
                rewind = lib.kn_feed_input(action.slot, tag, buttons, 0, 0, 0, 0)
                coverage.add((state, "input", "rewind" if rewind else "received"))
            elif action.kind == "resync":
                target = frame - action.offset
                if state != "live" or target < epoch_start:
                    continue
                origin += 1
                lib.kn_test_set_live(origin, target)
                lib.kn_set_frame(target)
                frontier = epoch_start = target
                coverage.add((state, "resync", min(2, action.offset)))
            elif action.kind == "tick":
                kind = lib.kn_pre_tick(0, 0, 0, 0, 0, -1)
                # The page consumes this edge to refresh its runner after a native restore.
                lib.kn_rollback_did_restore()
                cursor = lib.kn_get_frame()
                coverage.add((state, "tick", kind))
                if kind == 0 and cursor != frontier:
                    return "forward-before-live-frontier", index, coverage
                if kind not in (0, 2) or lib.kn_test_live_frame() != cursor:
                    return "unexpected-emulated-frame", index, coverage
                # fake_core's retro serializer stores [timeline, frame].
                # Every replayable state taken after resync belongs to its host.
                snapshot = snapshot_for_frame(cursor)
                if not snapshot or tuple(snapshot[:2]) != (origin, cursor):
                    return "stale-saved-timeline", index, coverage
                lib.kn_test_set_live(origin, cursor + 1)
                if lib.kn_post_tick() != cursor + 1:
                    return "post-tick-frame", index, coverage
                frontier = max(frontier, cursor + 1)
        return None, len(actions), coverage
    finally:
        lib.kn_rollback_shutdown()


def random_action(rng):
    kind = rng.choices(("tick", "input", "resync"), weights=(6, 3, 1))[0]
    if kind == "input":
        return Action(kind, rng.randint(0, 6), rng.choice((1, 2)))
    if kind == "resync":
        return Action(kind, rng.randint(0, 4))
    return Action(kind)


def random_schedule(rng):
    return [random_action(rng) for _ in range(32)]


def contract_schedule(rng, ordinal):
    if ordinal % 4 == 0:
        return random_schedule(rng)
    tick = Action("tick")
    if ordinal % 2:
        # kn_pre_tick snapshots the cursor before the live frame advances.
        # Reinstall on either side of that boundary, then step the new state.
        depth = (1, 0, 2)[((ordinal - 1) // 2) % 3]
        prefix = max(1, depth) if ordinal == 1 else rng.randint(3, 7)
        actions = [tick] * prefix + [Action("resync", depth), tick]
    else:
        # Let the first correction start replay, then supply another seat's
        # correction before the previously reached live frontier.
        depth = 3 if ordinal == 2 else rng.randint(3, 5)
        elapsed = rng.randint(1, depth - 2)
        first = rng.randint(1, 2)
        second = rng.randint(depth + 1, 6)
        # Frame zero is already confirmed for both seats. Start with the
        # first frontier where both corrections can reach a predicted input.
        prefix = second + 1 if ordinal == 2 else rng.randint(second + 2, second + 4)
        actions = [tick] * prefix
        actions += [Action("input", depth, first)] + [tick] * elapsed
        actions += [Action("input", second, 3 - first)] + [tick] * (depth + 2)
    actions.extend(random_action(rng) for _ in range(32 - len(actions)))
    return actions


def minimize(lib, actions, signature, *, first_failure=None, runner=None):
    """Remove chunks, then single actions, keeping only the same failed invariant."""
    runner = runner or run_schedule
    actions = list(actions)
    size = max(1, len(actions) // 2)
    while size:
        start = 0
        while start < len(actions):
            # Removing either of two adjacent equal chunks gives the same trace.
            # A successful removal restarts at zero with the shorter sequence.
            if start and actions[start - size : start] == actions[start : start + size]:
                start += size
                continue
            attempt = actions[:start] + actions[start + size :]
            # The oracle stops at its first violation. A literal prefix of that
            # same execution therefore has a known outcome, even when deleting
            # a repeated action makes an interior deletion look like a suffix.
            if first_failure is not None and attempt == actions[: len(attempt)]:
                matches = first_failure < len(attempt)
            else:
                failure, index, _ = runner(lib, attempt)
                matches = failure == signature
                if matches:
                    first_failure = index
            if matches:
                actions = attempt
                start = 0
            else:
                start += size
        size //= 2
    return actions


def campaign(lib, seed, trials, *, directed=False, first_only=False):
    rng = random.Random(seed)
    coverage = set()
    findings = {}
    start = time.process_time()
    ordinal = 0
    for ordinal in range(1, trials + 1):
        actions = contract_schedule(rng, ordinal) if directed else random_schedule(rng)
        signature, index, transitions = run_schedule(lib, actions)
        coverage.update(transitions)
        if signature and signature not in findings:
            found_cpu = time.process_time() - start
            reduced = minimize(lib, actions[: index + 1], signature, first_failure=index)
            findings[signature] = {
                "trial": ordinal,
                "cpu_seconds_to_discovery": found_cpu,
                "actions": reduced,
            }
            if first_only:
                if run_schedule(lib, reduced)[0] != signature:
                    raise ValueError("minimized recovery finding did not replay")
                break
    return {
        "seed": seed,
        "trials": trials,
        "executed_trials": ordinal,
        "cpu_seconds": time.process_time() - start,
        "transitions": len(coverage),
        "findings": findings,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--library",
        type=Path,
        default=Path(__file__).parent / "build/libkn_rollback_test.so",
    )
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--trials", type=int, default=64)
    parser.add_argument("--family", choices=("recovery", "arrivals", "sticks"), default="recovery")
    parser.add_argument(
        "--contract-directed",
        action="store_true",
        help="schedule around the selected native contract",
    )
    parser.add_argument(
        "--first-finding",
        action="store_true",
        help="stop after a minimized finding replays",
    )
    parser.add_argument(
        "--compare-history",
        type=Path,
        metavar="LIBRARY_DIR",
        help="compare both schedulers on the matched historical controls",
    )
    parser.add_argument(
        "--prepare-history",
        type=Path,
        metavar="LIBRARY_DIR",
        help="build the historical and current libraries for comparison",
    )
    parser.add_argument("--campaigns", type=int, default=1, help="paired seeds for --compare-history")
    parser.add_argument(
        "--reverse-order",
        action="store_true",
        help="reverse the policy order within each historical pair",
    )
    parser.add_argument(
        "--ring-reuse",
        action="store_true",
        help="target observed predicted slots in the arrivals family",
    )
    parser.add_argument(
        "--replay",
        type=Path,
        help="re-run all minimized traces in a saved campaign report",
    )
    args = parser.parse_args()
    if args.campaigns < 1:
        parser.error("--campaigns must be positive")
    if args.trials < 1:
        parser.error("--trials must be positive")
    if args.ring_reuse and args.family != "arrivals":
        parser.error("--ring-reuse requires --family arrivals")
    if args.prepare_history:
        from historical_campaigns import prepare_history

        prepare_history(args.prepare_history)
        return 0
    if args.compare_history:
        from historical_campaigns import compare_history

        report = compare_history(
            args.compare_history,
            args.compare_history / "current-O2.so",
            args.seed,
            args.campaigns,
            args.reverse_order,
        )
        print(json.dumps(report, indent=2))
        return int(
            any(
                row["fixed_target"] or row["current_findings"] or row["current_witness_failure"]
                for row in report["rows"]
            )
        )
    lib = ctypes.CDLL(str(args.library.resolve()))
    if args.replay:
        report = json.loads(args.replay.read_text())
        findings = report["findings"]
        observed = {}
        for expected, finding in findings.items():
            if report.get("family") == "sticks":
                from stick_scenarios import replay_stick

                observed[expected] = {"finding": replay_stick(lib, finding["stick"])}
                continue
            if report.get("family") == "arrivals":
                _, failed = play(lib, ArrivalWindow(**finding["window"]))
                observed[expected] = {"finding": failed}
                continue
            actions = [Action(*entry) for entry in finding["actions"]]
            failed, index, _ = run_schedule(lib, actions)
            observed[expected] = {"finding": failed, "index": index}
        print(json.dumps(observed))
        return int(any(row["finding"] for row in observed.values()))
    if args.family == "arrivals":
        report = arrival_campaign(
            lib,
            args.seed,
            args.trials,
            args.ring_reuse or args.contract_directed,
            first_only=args.first_finding,
        )
    elif args.family == "sticks":
        from stick_scenarios import stick_campaign

        report = stick_campaign(
            lib,
            args.seed,
            args.trials,
            args.contract_directed,
            first_only=args.first_finding,
        )
    else:
        report = campaign(
            lib,
            args.seed,
            args.trials,
            directed=args.contract_directed,
            first_only=args.first_finding,
        )
    print(json.dumps(report, indent=2))
    return int(bool(report["findings"]))


if __name__ == "__main__":
    raise SystemExit(main())
