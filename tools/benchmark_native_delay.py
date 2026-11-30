"""Compare fixed delays in the native replay engine using synthetic input and lab RTT summaries."""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path
from random import Random
from tempfile import TemporaryDirectory

from src.api.payloads import TrainingOwnerFrame
from src.training_native import Counts, NativeReplay, ReplayMismatch, build_replay_library

CORE = Path(__file__).resolve().parents[1] / "build" / "kn_rollback"
NEUTRAL = TrainingOwnerFrame(buttons=0, lx=0, ly=0, cx=0, cy=0)
FRAME_RATE = 60
FRAMES = 1560
DELAYS = (5, 7)
ROLLBACK_FRAMES = 22
WARMUP = ROLLBACK_FRAMES
SEEDS = tuple(range(6890, 6898))


def inputs(seed: int) -> list[TrainingOwnerFrame]:
    random = Random(seed)
    frames = []
    while len(frames) < FRAMES:
        value = TrainingOwnerFrame(
            buttons=random.choice((0, 0, 8, 128, 256)),
            lx=random.choice((-60, 0, 60)),
            ly=0,
            cx=0,
            cy=0,
        )
        frames.extend([value] * random.randint(8, 47))
    return frames[:FRAMES]


def arrivals(rtt: dict, seed: int) -> list[int]:
    median, tail = rtt["p50Ms"], rtt["p95Ms"]
    if not (rtt["samples"] >= 20 and 0 < median <= tail < math.inf):
        raise ValueError("Need at least 20 samples and valid lab RTT quantiles")
    random = Random(seed)
    # Only RTT is observed. Model symmetric paths and independent one-way ages.
    center = math.log(median / 2)
    spread = math.log(tail / median) / 1.6448536269514722
    return [tag + math.ceil(random.lognormvariate(center, spread) * FRAME_RATE / 1000) for tag in range(FRAMES)]


def replay(
    native: NativeReplay,
    own: list[TrainingOwnerFrame],
    remote: list[TrainingOwnerFrame],
    delivery: list[int],
    delay: int,
    end: int,
) -> tuple[Counts, int]:
    authored_frames = len(own)
    events = sorted(zip(delivery, range(authored_frames), remote, strict=True))
    next_event = 0
    native.set_policy(None)
    native.start(ROLLBACK_FRAMES, delay, 0, 0, True)
    try:
        for frame in range(WARMUP):
            native.feed(1, frame, NEUTRAL)
            native.forward(frame, NEUTRAL)
        for frame in range(end):
            while next_event < len(events) and events[next_event][0] == frame:
                _, tag, value = events[next_event]
                native.feed(1, WARMUP + tag, value)
                next_event += 1
            if frame >= authored_frames:
                native.feed(1, WARMUP + frame, NEUTRAL)
            for _ in range(ROLLBACK_FRAMES * 2):
                if not native.pending() or native.replay() < 0:
                    break
            native.forward(WARMUP + frame, own[frame] if frame < authored_frames else NEUTRAL)
        if native.pending() or next_event != len(events):
            raise ReplayMismatch("Trial ended with unprocessed input or replay")
        return native.counts(), native.checksum()
    finally:
        native.close()


def benchmark(native: NativeReplay, summaries: list[Path]) -> list[dict]:
    profiles = []
    for path in summaries:
        data = path.read_bytes()
        summary = json.loads(data)
        hashes = summary["hashCompare"]
        if not (
            hashes["battleFramesCompared"] > 0
            and hashes["battleCoverage"] == 1
            and all(hashes[key] == 0 for key in ("gameplayMismatches", "gameStateMismatches", "fullStateMismatches"))
        ):
            raise ValueError(f"{path.name} needs a measured battle with full hash coverage and no mismatches")
        baseline = summary["networkBaseline"]
        trials = []
        quantiles = {
            peer: {key: baseline[peer]["rttStart"][key] for key in ("samples", "p50Ms", "p95Ms")}
            for peer in ("host", "guest")
        }
        for seed in SEEDS:
            own, remote = inputs(seed), inputs(seed ^ 0x1620)
            for index, (peer, rtt) in enumerate(quantiles.items()):
                delivery = arrivals(rtt, seed ^ (0x2213 + index))
                end = max(FRAMES + max(DELAYS), 1 + max(delivery))
                arms = {}
                for delay in DELAYS:
                    reference, on_time = replay(native, own, remote, list(range(FRAMES)), delay, end)
                    if reference.failed or reference.rollbacks:
                        raise ReplayMismatch("On-time reference unexpectedly rolled back")
                    counts, corrected = replay(native, own, remote, delivery, delay, end)
                    arms[delay] = {
                        **asdict(counts),
                        "matchesOnTime": corrected == on_time,
                        "passed": corrected == on_time and counts.failed == 0,
                    }
                trials.append({"seed": seed, "receiver": peer, "arms": arms})
        profiles.append({"summarySha256": sha256(data).hexdigest(), "rtt": quantiles, "trials": trials})
    return profiles


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("summaries", nargs="+", type=Path, help="local two-player network baseline summaries")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="kn-native-delay-") as directory:
        library = Path(directory) / "rollback.so"
        build_replay_library(CORE, library)
        result = benchmark(NativeReplay(library), args.summaries)
    report = {
        "version": 1,
        "sourceSha256": {path.name: sha256(path.read_bytes()).hexdigest() for path in sorted(CORE.glob("kn_*.?"))},
        "framesPerSecond": FRAME_RATE,
        "authoredFrames": FRAMES,
        "warmupFrames": WARMUP,
        "rollbackFrames": ROLLBACK_FRAMES,
        "delayFrames": DELAYS,
        "profiles": result,
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    main()
