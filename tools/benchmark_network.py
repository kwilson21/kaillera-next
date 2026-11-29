"""Run the local Rollback network experiment matrix sequentially."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from hashlib import sha256
from itertools import product
from pathlib import Path
from random import Random

ROOT = Path(__file__).resolve().parents[1]
PROFILES = {
    "lan": {"LAT": "5", "JITTER": "2"},
    "wan": {"LAT": "50", "JITTER": "20"},
    "high-latency": {"LAT": "95", "JITTER": "35"},
    "tail-jitter": {"LAT": "30", "JITTER": "90"},
    "isolated-loss": {"LAT": "50", "JITTER": "20", "BENCH_FAST_LOSS_RATE": "0.10"},
    "burst-loss": {
        "LAT": "50",
        "JITTER": "20",
        "BENCH_FAST_LOSS_RATE": "0.05",
        "BENCH_FAST_BURST_LENGTH": "4",
    },
    "ordered-hold": {
        "LAT": "50",
        "JITTER": "20",
        "BENCH_ORDERED_HOLD_EVERY": "30",
        "BENCH_ORDERED_HOLD_MS": "100",
    },
    "starvation": {
        "LAT": "35",
        "JITTER": "15",
        "BENCH_FAST_LOSS_RATE": "1",
        "BENCH_ORDERED_HOLD_EVERY": "45",
        "BENCH_ORDERED_HOLD_MS": "260",
    },
    "long-blackout": {
        "LAT": "35",
        "JITTER": "15",
        "BENCH_FAST_LOSS_RATE": "1",
        "BENCH_ORDERED_HOLD_EVERY": "50",
        "BENCH_ORDERED_HOLD_MS": "1500",
    },
    "timeout-blackout": {
        "LAT": "35",
        "JITTER": "15",
        "BENCH_FAST_LOSS_RATE": "1",
        "BENCH_ORDERED_HOLD_EVERY": "60",
        "BENCH_ORDERED_HOLD_MS": "5600",
    },
    "guest-cpu": {"LAT": "5", "JITTER": "2", "BENCH_GUEST_CPU_RATE": "4"},
}
TRIAL_SOURCES = (
    "tools/benchmark_network.py",
    "tests/rb-two-player.mjs",
    "tests/rb-page-network.mjs",
    "tests/link-schedule.mjs",
    "tests/network-quality-windows.mjs",
)
CONFIGS = {
    "auto": {},
    "delay-2": {"BENCH_FRAME_DELAY": "2"},
    "delay-4": {"BENCH_FRAME_DELAY": "4"},
    "delay-6": {"BENCH_FRAME_DELAY": "6"},
    "dual-4": {"BENCH_FRAME_DELAY": "4", "BENCH_TRANSPORT": "dual"},
    "reliable-4": {"BENCH_FRAME_DELAY": "4", "BENCH_TRANSPORT": "reliable"},
}


def run_trial(
    root: Path,
    profile: str,
    config: str,
    seed: int,
    battle_seconds: int,
    quality_windows: bool,
) -> dict:
    directory = root / f"{profile}-{config}-{seed}"
    directory.mkdir()
    # Forward browser and machine settings while keeping fault knobs under
    # the matrix's control. The harness rejects external server URLs.
    env = {
        key: os.environ[key]
        for key in (
            "PATH",
            "HOME",
            "TMPDIR",
            "KN_URL",
            "KN_ROM",
            "CHROMIUM_PATH",
            "PLAYWRIGHT_BROWSERS_PATH",
        )
        if key in os.environ
    }
    env.update(
        NETWORK_BASELINE="1",
        NETWORK_QUALITY_WINDOWS="1" if quality_windows else "0",
        NETWORK_SEED=str(seed),
        BATTLE_SEED=str(seed),
        BATTLE_SECONDS=str(battle_seconds),
        MENU_SECONDS="90",
        KN_QUERY="&knperf=light&tickProfile=1",
        OUT=str(directory),
    )
    env.update(PROFILES[profile])
    env.update(CONFIGS[config])
    with (directory / "run.log").open("w") as log:
        proc = subprocess.run(
            ["node", "tests/rb-two-player.mjs"],
            cwd=ROOT,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            check=False,
        )
    trial = {
        "profile": profile,
        "config": config,
        "seed": seed,
        "exit": proc.returncode,
    }
    summary_path = directory / "summary.json"
    if summary_path.is_file():
        summary = json.loads(summary_path.read_text())
        trial["metrics"] = summary.get("networkBaseline")
        hash_stats = summary.get("hashCompare", {})
        trial["hashes"] = {
            key: hash_stats.get(key)
            for key in (
                "battleFramesCompared",
                "battleCoverage",
                "gameplayMismatches",
                "gameStateMismatches",
            )
        }
    return trial


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--profile", choices=PROFILES, action="append", required=True)
    parser.add_argument("--config", choices=CONFIGS, action="append", required=True)
    parser.add_argument("--seed", type=int, action="append", required=True)
    parser.add_argument("--seconds", type=int, default=16)
    parser.add_argument("--order-seed", type=int, default=0)
    parser.add_argument("--quality-windows", action="store_true")
    args = parser.parse_args()
    if not os.environ.get("KN_ROM"):
        parser.error("set KN_ROM to the local test ROM")
    if args.seconds <= 0 or any(not 0 <= seed <= 0xFFFFFFFF for seed in args.seed):
        parser.error("use a positive duration and unsigned 32-bit seeds")

    if args.quality_windows and (args.seconds < 10 or args.config != ["dual-4"]):
        parser.error(
            "quality windows use the dual-4 reference configuration and at least ten battle seconds"
        )

    output = args.out.resolve()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    commit = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
    ).strip()
    report = {
        "version": 1,
        "commit": commit,
        "trial_sources": {
            name: sha256((ROOT / name).read_bytes()).hexdigest()
            for name in TRIAL_SOURCES
        },
        "battle_seconds": args.seconds,
        "quality_windows": args.quality_windows,
        "order_seed": args.order_seed,
        "profiles": {name: PROFILES[name] for name in args.profile},
        "configs": {name: CONFIGS[name] for name in args.config},
        "trials": [],
    }
    trials = list(
        product(
            dict.fromkeys(args.profile),
            dict.fromkeys(args.config),
            dict.fromkeys(args.seed),
        )
    )
    Random(args.order_seed).shuffle(trials)
    for profile, config, seed in trials:
        trial = run_trial(
            output, profile, config, seed, args.seconds, args.quality_windows
        )
        report["trials"].append(trial)
        (output / "matrix.json").write_text(json.dumps(report, indent=2) + "\n")
        print(f"{profile} {config} {seed} -> {trial['exit']}", flush=True)
    return int(any(trial["exit"] != 0 for trial in report["trials"]))


if __name__ == "__main__":
    raise SystemExit(main())
