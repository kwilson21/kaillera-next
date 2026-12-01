"""Exercise the cold native cross-peer campaign against the checked-out core."""

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_current_cross_peer_controls():
    for transport in (0, 1):
        actions = [["guest-hle", 179], ["transfer", transport]]
        result = subprocess.run(
            ["node", "tests/rollback-native/cross-peer-probe.mjs", "HEAD", "31001", json.dumps(actions)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=20,
            check=True,
        )
        assert json.loads(result.stdout)["failure"] is None


def test_batched_probes_match_independent_processes():
    command = ["node", "tests/rollback-native/cross-peer-probe.mjs", "HEAD"]

    def probe(*args):
        return json.loads(subprocess.check_output([*command, *args], cwd=ROOT, text=True, timeout=20))

    seeds = [33501, 33508, 33501]
    for policy in ("uniform", "directed"):
        expected = [probe(str(seed), "", policy) for seed in seeds]
        assert probe("--batch", json.dumps(seeds), policy) == expected


def test_replay_session_matches_independent_processes():
    command = ["node", "tests/rollback-native/cross-peer-probe.mjs", "HEAD"]
    generated = [33701, None, "directed"]
    witness = [33708, [["host-word", 1], ["transfer", 0]], "uniform"]
    requests = [generated, witness, generated]
    expected = [
        json.loads(
            subprocess.check_output(
                [*command, str(seed), json.dumps(actions) if actions else "", policy], cwd=ROOT, text=True, timeout=20
            )
        )
        for seed, actions, policy in requests
    ]
    output = subprocess.check_output(
        [*command, "--session"], cwd=ROOT, input="\n".join(map(json.dumps, requests)) + "\n", text=True, timeout=20
    )
    replies = [json.loads(line) for line in output.splitlines()]
    assert [reply["result"] for reply in replies] == expected
    cpu = [reply["cpuSeconds"] for reply in replies]
    assert cpu == sorted(cpu) and cpu[0] > 0
