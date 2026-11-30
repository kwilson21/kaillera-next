import importlib.util
import io
import json
import subprocess
import sys
from contextlib import nullcontext
from hashlib import sha256
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "benchmark_network.py"
SPEC = importlib.util.spec_from_file_location("benchmark_network", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
benchmark = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(benchmark)


@pytest.mark.skipif(benchmark.fcntl is None, reason="POSIX flock required")
def test_benchmark_reservation_covers_other_worktrees_of_the_clone(tmp_path):
    checkout = tmp_path / "primary"
    checkout.mkdir()

    def git(*args):
        subprocess.run(["git", *args], cwd=checkout, check=True, capture_output=True)

    git("init", "--quiet")
    git(
        "-c",
        "user.name=Lab",
        "-c",
        "user.email=lab@localhost",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "fixture",
    )
    worktree = tmp_path / "second"
    git("worktree", "add", "--quiet", "--detach", str(worktree))
    lock_path = checkout / ".git" / "kaillera-network-benchmark.lock"
    fcntl = benchmark.fcntl

    with (
        benchmark.benchmark_slot(checkout, exclusive=False),
        benchmark.benchmark_slot(worktree, exclusive=False),
        lock_path.open("a") as contender,
        pytest.raises(BlockingIOError),
    ):
        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)
    with (
        benchmark.benchmark_slot(worktree, exclusive=True),
        lock_path.open("a") as contender,
        pytest.raises(BlockingIOError),
    ):
        fcntl.flock(contender, fcntl.LOCK_SH | fcntl.LOCK_NB)
    with lock_path.open("a") as contender:
        fcntl.flock(contender, fcntl.LOCK_EX | fcntl.LOCK_NB)


@pytest.fixture
def served_files(monkeypatch):
    archive = b"rollback archive"
    archive_hash = sha256(archive).hexdigest()[:16]
    worker_hash = "0123456789abcdef"
    worker = {name: name.encode() for name in benchmark.CORE_MEMBERS}
    files = {path: path.encode() for path in benchmark.ENGINE_SCRIPTS}
    files.update(
        {
            f"/api/core-worker/{worker_hash}/{name}": data
            for name, data in worker.items()
        }
    )
    files[f"/api/core-archive/{archive_hash}"] = archive
    files["/api/version"] = json.dumps({"version": "other-checkout"}).encode()
    files["/api/core-info"] = json.dumps(
        {
            "available": True,
            "hash": archive_hash,
            "workerHash": worker_hash,
            "workerFiles": {
                name: sha256(data).hexdigest()[:16] for name, data in worker.items()
            },
        }
    ).encode()
    monkeypatch.setattr(
        benchmark, "urlopen", lambda url, timeout: io.BytesIO(files[urlsplit(url).path])
    )
    return files


def test_missing_tick_worker_requires_a_historical_checkout_and_no_served_reference(served_files, monkeypatch, tmp_path):
    worker = "/static/rollback-tick-worker.js"
    original = benchmark.urlopen

    def endpoint(url, timeout):
        if urlsplit(url).path == worker:
            raise HTTPError(url, 404, "missing", {}, None)
        return original(url, timeout)

    monkeypatch.setattr(benchmark, "urlopen", endpoint)
    monkeypatch.setenv("KN_BENCH_ENGINE_ROOT", str(tmp_path))
    assert benchmark.served_engine("http://localhost")["absentScripts"] == [worker]
    served_files["/static/netplay-rollback.js"] += b"new Worker('/static/rollback-tick-worker.js')"
    with pytest.raises(HTTPError):
        benchmark.served_engine("http://localhost")
    served_files["/static/netplay-rollback.js"] = b"old scheduler"
    local = tmp_path / "web/static/rollback-tick-worker.js"
    local.parent.mkdir(parents=True)
    local.touch()
    with pytest.raises(HTTPError):
        benchmark.served_engine("http://localhost")


def test_served_engine_rejects_bytes_that_disagree_with_the_core_address(served_files):
    archive_path = next(
        path for path in served_files if path.startswith("/api/core-archive/")
    )
    served_files[archive_path] += b"changed"
    with pytest.raises(ValueError, match="does not match its content address"):
        benchmark.served_engine("http://localhost:27888")


def test_execution_timing_requires_a_served_scheduler_hook(served_files):
    url = "http://localhost"
    script = "/static/netplay-rollback.js"
    assert (
        benchmark.served_engine(url)["sha256"][script]
        == sha256(served_files[script]).hexdigest()
    )

    with pytest.raises(ValueError, match="execution timing hooks"):
        benchmark.served_engine(url, require_execution_timing=True)

    served_files[script] = b"const probe = window.__knBenchmarkExecution;"
    assert benchmark.served_engine(
        url, require_execution_timing=True
    ) == benchmark.served_engine(url)


def test_execution_timing_rejects_old_served_build_before_launch(
    served_files, monkeypatch, tmp_path, capsys
):
    out = tmp_path / "matrix"
    rom = tmp_path / "test.z64"
    rom.write_bytes(b"local fixture")
    monkeypatch.setenv("KN_ROM", str(rom))
    monkeypatch.setenv("KN_URL", "http://localhost")
    monkeypatch.setattr(
        benchmark, "benchmark_slot", lambda checkout, *, exclusive: nullcontext()
    )
    monkeypatch.setattr(
        benchmark,
        "run_trial",
        lambda *a, **kw: pytest.fail("launched an unsupported trial"),
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            str(SCRIPT),
            "--out",
            str(out),
            "--profile",
            "lan",
            "--config",
            "dual-4",
            "--seed",
            "1",
            "--execution-timing",
        ],
    )

    with pytest.raises(SystemExit) as error:
        benchmark.main()
    assert error.value.code == 2
    assert "execution timing hooks" in capsys.readouterr().err
    assert not out.exists()


@pytest.mark.parametrize("changed", ["engine", "rom", "browser", "renderer", "relay"])
def test_matrix_records_identity_and_stops_after_a_change(
    served_files, monkeypatch, tmp_path, changed
):
    # These synthetic trials never use the physical benchmark rig.
    monkeypatch.setattr(benchmark, "fcntl", None)
    out = tmp_path / "matrix"
    rom = tmp_path / "test.z64"
    rom.write_bytes(b"local fixture")
    monkeypatch.setenv("KN_ROM", str(rom))
    monkeypatch.delenv("CHROMIUM_PATH", raising=False)
    monkeypatch.setenv("KN_URL", "http://localhost:27888")
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "benchmark_network",
            "--out",
            str(out),
            "--profile",
            "wan",
            "--config",
            "delay-4",
            "--seed",
            "1",
            "--seed",
            "2",
            *{"renderer": ["--native-renderer"], "relay": ["--packet-relay"]}.get(
                changed, []
            ),
        ],
    )
    monkeypatch.setattr(
        benchmark,
        "harness_identity",
        lambda output: {
            "harness_commit": "harness-checkout",
            "harness_changes_sha256": "a",
        },
    )

    trial_count = 0

    def run_trial(*args):
        nonlocal trial_count
        trial_count += 1
        version = "1"
        if changed == "engine":
            served_files["/static/netplay-rollback.js"] += b"changed"
        elif changed == "rom":
            rom.write_bytes(b"changed")
        elif changed == "browser" and trial_count == 2:
            version = "2"
        metrics = {"browserBuilds": {"host": version, "guest": version}}
        if changed == "renderer":
            metrics["chromiumRenderer"] = "native" if trial_count == 1 else "software"
        if changed == "relay" and trial_count == 1:
            metrics["packetRelayPaths"] = [
                {"localType": "relay", "remoteType": "relay"}
            ] * 2
        return {"exit": 0, "metrics": metrics}

    monkeypatch.setattr(benchmark, "run_trial", run_trial)
    assert benchmark.main() == 1
    report = json.loads((out / "matrix.json").read_text())
    assert report["harness_commit"] == "harness-checkout"
    assert report["served_engine"]["version"] == "other-checkout"
    assert report["fixtures"]["rom_sha256"] == sha256(b"local fixture").hexdigest()
    assert report["browser_builds"] == {"host": "1", "guest": "1"}
    last = report["trials"][-1]
    if changed == "engine":
        assert last["engine_error"] == "The Rollback server changed during the matrix"
    elif changed == "rom":
        assert (
            last["fixture_error"]
            == "The test ROM or Chromium executable changed during the matrix"
        )
    elif changed == "browser":
        assert trial_count == 2
        assert (
            last["fixture_error"]
            == "The launched browser build changed during the matrix"
        )
    elif changed == "renderer":
        assert trial_count == 2
        assert report["native_renderer"] is True
        assert (
            last["fixture_error"] == "The trial did not use native Chromium rendering"
        )
    else:
        assert trial_count == 2
        assert report["packet_relay"] is True
        assert (
            last["fixture_error"]
            == "The trial did not use the two required relay paths"
        )


def test_compositor_scratch_limit_reaches_browser_harness(monkeypatch, tmp_path):
    monkeypatch.setenv("KN_COMPOSITOR_SCRATCH_MIB", "256")

    def check_limit(command, *, env, **options):
        assert env["KN_COMPOSITOR_SCRATCH_MIB"] == "256"
        return benchmark.subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(benchmark.subprocess, "run", check_limit)
    trial = benchmark.run_trial(tmp_path, "wan", "dual-4", 1, 16, quality_windows=False, composited_frames=True)
    assert trial["exit"] == 0


def test_harness_identity_covers_indirect_and_untracked_sources(monkeypatch, tmp_path):
    monkeypatch.setattr(benchmark, "ROOT", tmp_path)
    tests = tmp_path / "tests"
    tests.mkdir()
    untracked = tests / "new-helper.mjs"
    untracked.write_bytes(b"original")
    git_data = {
        "rev-parse": b"fixed-head",
        "diff": b"",
        "ls-files": b"tests/new-helper.mjs\0",
    }
    monkeypatch.setattr(
        benchmark.subprocess, "check_output", lambda args, cwd: git_data[args[1]]
    )
    original = benchmark.harness_identity(tmp_path / "out")
    git_data["diff"] = b"diff --git a/tests/hash-lag.mjs b/tests/hash-lag.mjs"
    changed = benchmark.harness_identity(tmp_path / "out")
    assert changed != original
    assert changed["harness_commit"] == original["harness_commit"]
    untracked.write_bytes(b"changed")
    assert benchmark.harness_identity(tmp_path / "out") != changed


def test_blackout_shift_requires_quality_windows(monkeypatch, tmp_path, capsys):
    out = tmp_path / "matrix"
    monkeypatch.setenv("KN_ROM", "unused.z64")
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "benchmark_network",
            "--out",
            str(out),
            "--profile",
            "blackout-shift",
            "--config",
            "dual-4",
            "--seed",
            "1",
        ],
    )
    with pytest.raises(SystemExit) as error:
        benchmark.main()
    assert error.value.code == 2
    assert (
        "fault-after-observation profiles require --quality-windows"
        in capsys.readouterr().err
    )
    assert not out.exists()


@pytest.mark.parametrize(
    "arrival,execution", [(True, False), (False, True), (True, True)]
)
def test_optional_arrival_and_execution_probes_reach_the_trial(
    monkeypatch, tmp_path, arrival, execution
):
    from types import SimpleNamespace

    def run(command, *, env, **unused):
        assert (env.get("BENCH_ARRIVAL_DEADLINES") == "1") is arrival
        assert (env.get("BENCH_EXECUTION_TIMING") == "1") is execution
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(benchmark.subprocess, "run", run)
    benchmark.run_trial(
        tmp_path,
        "lan",
        "dual-4",
        11,
        10,
        False,
        execution_timing=execution,
        arrival_deadlines=arrival,
    )


@pytest.mark.parametrize("config,expected_delay,execution", [("auto", None, False), ("delay-4", "4", True)])
def test_mesh_trial_uses_the_seeded_mesh_harness(monkeypatch, tmp_path, config, expected_delay, execution):
    from types import SimpleNamespace

    def run(command, *, env, **unused):
        assert command == ["node", "tests/rb-mesh.mjs"]
        assert env.get("BENCH_FRAME_DELAY") == expected_delay
        assert (env["PLAYERS"], env["BATTLE_SEED"], env["SHARED_UPLINK_KBPS"]) == ("4", "5", "256")
        assert (env["BENCH_GAMEPLAY_QUALITY"], env["BENCH_PACKET_RELAY"], env["CHROMIUM_GPU"]) == ("1", "1", "1")
        assert (env.get("BENCH_EXECUTION_TIMING") == "1") is execution
        if execution:
            (Path(env["OUT"]) / "summary.json").write_text(json.dumps({"executionTiming": {"p1": {"normalFrames": 600}}}))
        return SimpleNamespace(returncode=3)

    monkeypatch.setattr(benchmark.subprocess, "run", run)
    trial = benchmark.run_trial(
        tmp_path,
        "wan",
        config,
        5,
        16,
        False,
        native_renderer=True,
        packet_relay=True,
        execution_timing=execution,
        players=4,
        shared_uplink_kbps=256,
    )
    assert trial["exit"] == 3
    if execution:
        assert trial["mesh"]["executionTiming"] == {"p1": {"normalFrames": 600}}


def test_mesh_execution_timing_cli_requires_exclusive_access(monkeypatch, tmp_path):
    args = [
        str(SCRIPT), "--out", str(tmp_path / "matrix"), "--players", "3",
        "--profile", "wan", "--config", "delay-4", "--seed", "11",
        "--quality-rig", "mesh", "--native-renderer", "--packet-relay", "--execution-timing",
    ]
    monkeypatch.setenv("KN_ROM", "local")
    monkeypatch.setattr(sys, "argv", args)
    with pytest.raises(SystemExit) as error:
        benchmark.main()
    assert error.value.code == 2

    def slot(checkout, *, exclusive):
        assert exclusive
        return nullcontext()

    monkeypatch.setattr(benchmark, "benchmark_slot", slot)
    monkeypatch.setattr(benchmark, "run_matrix", lambda args, parser: (args.players, args.execution_timing))
    monkeypatch.setattr(sys, "argv", [*args, "--exclusive"])
    assert benchmark.main() == (3, True)
