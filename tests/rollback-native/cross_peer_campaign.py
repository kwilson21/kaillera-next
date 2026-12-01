"""Seed and reduce a synthetic cold-core cross-peer resync scenario.

Each replay starts with fresh core instances and VM state. The seed search
and reducer share compilation. The fixture checks native state and sidecar
codecs without network handlers or emulated gameplay.
"""

import argparse
import json
import subprocess
from contextlib import contextmanager
from pathlib import Path
from select import select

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


@contextmanager
def replay_session(revision):
    command = ["node", str(PROBE), revision, "--session"]
    with subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:

        def request(seed, actions=None, *, directed=False):
            proc.stdin.write(json.dumps([seed, actions, "directed" if directed else "uniform"]) + "\n")
            proc.stdin.flush()
            if not select([proc.stdout], [], [], 30)[0]:
                raise subprocess.TimeoutExpired(command, 30)
            reply = proc.stdout.readline()
            if not reply:
                raise RuntimeError("cross-peer probe ended before replying")
            parsed = json.loads(reply)
            return parsed["result"], parsed["cpuSeconds"]

        try:
            yield request
            proc.stdin.close()
            if proc.wait(timeout=30):
                raise subprocess.CalledProcessError(proc.returncode, command)
        except BaseException:
            proc.kill()
            raise


def campaign(revision, seed, *, trials=1, directed=False):
    if not 1 <= trials <= 8:
        raise ValueError("cross-peer search requires one to eight trials")
    with replay_session(revision) as request:
        for trial_seed in range(seed, seed + trials):
            report, _ = request(trial_seed, directed=directed)
            if report["failure"]:
                break
        if trials > 1:
            report["executed_trials"] = trial_seed - seed + 1
        report["reduced"] = None
        if report["failure"]:

            def replay(_lib, actions):
                result, _ = request(trial_seed, actions)
                return result["failure"], result["index"], set()

            report["reduced"] = minimize(None, report["actions"], report["failure"], runner=replay)
            if request(trial_seed, report["reduced"])[0]["failure"] != report["failure"]:
                raise RuntimeError("reduced cross-peer scenario did not replay")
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
