"""Seed and reduce a synthetic cold-core cross-peer resync scenario.

This adapter runs each replay in a fresh Node process. It checks native state
and sidecar codecs, not the network handlers or emulated gameplay. Its process
startup cost must be included in any future campaign CPU comparison.
"""

import argparse
import json
import subprocess
from pathlib import Path

from recovery_scenarios import minimize

ROOT = Path(__file__).resolve().parents[2]
PROBE = ROOT / "tests/rollback-native/cross-peer-probe.mjs"


def run(revision, seed, actions=None):
    command = ["node", str(PROBE), revision, str(seed)]
    if actions is not None:
        command.append(json.dumps(actions))
    return json.loads(subprocess.check_output(command, cwd=ROOT, text=True))


def campaign(revision, seed):
    report = run(revision, seed)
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
    parser.add_argument("--replay", help="JSON array of actions to replay instead of generating")
    args = parser.parse_args()
    report = run(args.revision, args.seed, json.loads(args.replay)) if args.replay else campaign(args.revision, args.seed)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
