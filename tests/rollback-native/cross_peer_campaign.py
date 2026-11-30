"""Seed and reduce a synthetic cold-core cross-peer resync scenario.

Each replay starts with fresh core instances and VM state. A search can reuse
the compiled module across trials. The fixture checks native state and sidecar
codecs without network handlers or emulated gameplay.
"""

import argparse
import json
import subprocess
from pathlib import Path

from recovery_scenarios import minimize

ROOT = Path(__file__).resolve().parents[2]
PROBE = ROOT / "tests/rollback-native/cross-peer-probe.mjs"


def run(revision, seed, actions=None, *, directed=False):
    command = ["node", str(PROBE), revision, str(seed)]
    if actions is not None or directed:
        command.extend([json.dumps(actions) if actions is not None else "", "directed" if directed else "uniform"])
    return json.loads(subprocess.check_output(command, cwd=ROOT, text=True, timeout=30))


def search_probes(revision, seeds, *, directed=False, stop_after_failure=True):
    command = ["node", str(PROBE), revision, "--batch", json.dumps(seeds), "directed" if directed else "uniform"]
    if stop_after_failure:
        command.append("--first-failure")
    return json.loads(subprocess.check_output(command, cwd=ROOT, text=True, timeout=30))


def campaign(revision, seed, *, trials=1, directed=False):
    reports = search_probes(revision, list(range(seed, seed + trials)), directed=directed)
    report = reports[-1]
    if trials > 1:
        report["executed_trials"] = len(reports)
    seed = report["seed"]
    if report["failure"]:

        def replay(_lib, actions):
            result = run(revision, seed, actions)
            return result["failure"], result["index"], set()

        report["reduced"] = minimize(None, report["actions"], report["failure"], runner=replay)
        if run(revision, seed, report["reduced"])["failure"] != report["failure"]:
            raise RuntimeError("reduced cross-peer scenario did not replay")
    else:
        report["reduced"] = None
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="git revision, or HEAD for the checked-out files")
    parser.add_argument("--seed", type=int, default=31001)
    parser.add_argument("--trials", type=int, choices=range(1, 9), default=1, help="consecutive seeds in one search")
    parser.add_argument("--contract-directed", action="store_true", help="prioritize transferring changed peer state")
    parser.add_argument("--replay", help="JSON array of actions to replay instead of generating")
    args = parser.parse_args()
    report = (
        run(args.revision, args.seed, json.loads(args.replay))
        if args.replay
        else campaign(args.revision, args.seed, trials=args.trials, directed=args.contract_directed)
    )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
