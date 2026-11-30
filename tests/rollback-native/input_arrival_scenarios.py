"""Probe confirmed remote inputs when a replay overlaps reuse of the input ring."""

from __future__ import annotations

import argparse
import ctypes
import json
import random
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path

MAX_FRAMES, DELAY_FRAMES = 12, 2
LOCAL, REMOTE = 0, 1
BACKENDS = {"retro": 0, "split-rdram": 1}
RING = 256


def start(lib, backend: str) -> None:
    lib.kn_set_state_backend(BACKENDS[backend])
    lib.kn_set_delta_save_sparse(0)
    lib.kn_set_delta_restore(0)
    lib.kn_rollback_init(MAX_FRAMES, DELAY_FRAMES, LOCAL, 2)
    lib.kn_set_true_rollback(1)
    lib.kn_test_set_live(1, 0)


def remote_input(lib, frame: int) -> int:
    """The remote buttons the forward path hands the page for `frame`."""
    out = [ctypes.c_int() for _ in range(5)]
    ok = lib.kn_get_input(REMOTE, frame, *[ctypes.byref(o) for o in out])
    return out[0].value if ok else 0


def tick(lib, ran: dict[int, tuple[str, int]]) -> int:
    """One frame: kn_pre_tick, the core runs it, kn_post_tick. Records the
    remote buttons each emulated frame ran with, the last run winning."""
    rc = lib.kn_pre_tick(0, 0, 0, 0, 0, -1)
    frame = lib.kn_get_frame()
    if rc == 2:
        ran[frame] = ("replay", lib.kn_test_controller_buttons(REMOTE))
    else:
        apply = frame - DELAY_FRAMES
        ran[frame] = ("forward", remote_input(lib, apply) if apply >= 0 else 0)
    lib.kn_test_set_live(1, frame + 1)
    lib.kn_post_tick()
    return rc


@dataclass(frozen=True)
class ArrivalWindow:
    # Frame tags in the first turn of the ring with no confirmed remote input.
    missing: tuple[int, ...]
    late: int
    hold: int
    input_seed: int


def play(lib, case, choose=None):
    rng = random.Random(case.input_seed)
    # Uniform and guided runs share every authored input for this trial.
    buttons = [1 << rng.randrange(8) for _ in range(RING + 96)]
    received = {}
    if not (4 <= case.hold <= 6 and RING <= case.late < len(buttons) - case.hold) or any(
        not 0 <= tag < RING for tag in case.missing
    ):
        raise ValueError("arrival schedule contains an out-of-window frame")
    predicted = []
    ran = {}
    failure = None
    start(lib, "retro")
    try:
        for frame, value in enumerate(buttons):
            if frame == RING and choose:
                case = replace(case, late=choose(predicted))
            if frame not in case.missing and frame != case.late:
                lib.kn_feed_input(REMOTE, frame, value, 0, 0, 0, 0)
                received[frame] = value
            if frame == case.late + case.hold:
                lib.kn_feed_input(REMOTE, case.late, buttons[case.late], 0, 0, 0, 0)
                received[case.late] = buttons[case.late]
            before = lib.kn_get_prediction_count()
            for _ in range(MAX_FRAMES + 1):
                kind = tick(lib, ran)
                if kind == 0:
                    break
                if kind != 2:
                    return case, "unexpected-arrival-tick"
                cursor = lib.kn_get_frame() - 1
                tag = cursor - DELAY_FRAMES
                if tag in received and ran[cursor][1] != received[tag]:
                    failure = "confirmed-input-changed-during-replay"
            else:
                return case, "arrival-replay-did-not-finish"
            if lib.kn_get_frame() != frame + 1 or lib.kn_get_failed_rollbacks():
                return case, "arrival-window-progress"
            if frame < RING and lib.kn_get_prediction_count() > before:
                predicted.append(frame - DELAY_FRAMES)
        return case, failure
    finally:
        lib.kn_rollback_shutdown()


def choose_window(rng, guided):
    window = range(RING + 8, RING + 72)
    hold = rng.randint(4, 6)
    missing = tuple(sorted(rng.sample(range(12, 72), 2)))
    case = ArrivalWindow(missing, rng.choice(window), hold, rng.getrandbits(32))
    # Keep the underlying trial stream paired when selection differs.
    selection_rng = random.Random(rng.getrandbits(32))

    def choose(predicted):
        # A delayed tag replays from tag + delay until the delivery frame.
        # Prioritize windows where this will read a different turn of a ring
        # slot that the engine actually used for an unconfirmed prediction.
        if guided:
            candidates = sorted(
                {
                    tag
                    for old in predicted
                    if old >= 0
                    for tag in range(RING + old - hold + DELAY_FRAMES + 1, RING + old)
                    if tag in window
                }
            )
            if candidates:
                return selection_rng.choice(candidates)
        return case.late

    return case, choose


def arrival_campaign(lib, seed, trials, guided, *, first_only=False):
    rng = random.Random(seed)
    findings = {}
    start_time = time.process_time()
    ordinal = 0
    for ordinal in range(1, trials + 1):
        case, choose = choose_window(rng, guided and ordinal % 4 != 0)
        resolved, failed = play(lib, case, choose)
        if failed and failed not in findings:
            discovery_time = time.process_time() - start_time
            for tag in resolved.missing:
                simpler = replace(resolved, missing=tuple(x for x in resolved.missing if x != tag))
                if play(lib, simpler)[1] == failed:
                    resolved = simpler
            findings[failed] = {
                "trial": ordinal,
                "cpu_seconds_to_discovery": discovery_time,
                "window": asdict(resolved),
            }
            if first_only:
                if play(lib, resolved)[1] != failed:
                    raise ValueError("minimized arrival finding did not replay")
                break
    return {
        "family": "arrivals",
        "seed": seed,
        "trials": trials,
        "executed_trials": ordinal,
        "selection": "ring-reuse" if guided else "uniform",
        "cpu_seconds": time.process_time() - start_time,
        "findings": findings,
    }


def compare(before, fixed, seed, trials, campaigns):
    """CPU includes reproducing and reducing the first finding in each campaign."""
    totals = {}
    for name, lib in (("before", before), ("fixed", fixed)):
        summaries = {}
        for policy in ("uniform", "ring-reuse"):
            summaries[policy] = {"reproductions": 0, "cpu_seconds": 0.0, "censored_discovery_seconds": 0.0}
        for i in range(campaigns):
            for policy in ("uniform", "ring-reuse") if i % 2 == 0 else ("ring-reuse", "uniform"):
                result = arrival_campaign(lib, seed + i, trials, policy == "ring-reuse")
                cost = result["cpu_seconds"]
                unexpected = result["findings"].keys() - {"confirmed-input-changed-during-replay"}
                if unexpected:
                    raise ValueError(f"unexpected engine failure in {name} campaign {seed + i}: {unexpected}")
                finding = result["findings"].get("confirmed-input-changed-during-replay")
                summary = summaries[policy]
                summary["reproductions"] += int(finding is not None)
                summary["cpu_seconds"] += cost
                summary["censored_discovery_seconds"] += finding["cpu_seconds_to_discovery"] if finding else cost
        totals[name] = summaries
    return {"seed": seed, "campaigns": campaigns, "trials_per_campaign": trials, "results": totals}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Compare ring-reuse scheduling on historical and fixed Rollback libraries."
    )
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--fixed", type=Path, required=True)
    parser.add_argument("--seed", type=int, required=True)
    parser.add_argument("--trials", type=int, default=4)
    parser.add_argument("--campaigns", type=int, default=32)
    args = parser.parse_args()
    if min(args.trials, args.campaigns) < 1:
        parser.error("trial and campaign counts must be positive")
    report = compare(
        ctypes.CDLL(str(args.before.resolve())),
        ctypes.CDLL(str(args.fixed.resolve())),
        args.seed,
        args.trials,
        args.campaigns,
    )
    print(json.dumps(report, indent=2))
