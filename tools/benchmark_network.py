"""Run the local Rollback network experiment matrix sequentially."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from contextlib import contextmanager
from hashlib import file_digest, sha256
from itertools import product
from pathlib import Path
from random import Random
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import urlopen

try:
    import fcntl
except ImportError:
    fcntl = None

ROOT = Path(__file__).resolve().parents[1]
PROFILES = {
    "lan": {"LAT": "5", "JITTER": "2"},
    "relay-only": {"LAT": "0", "JITTER": "0"},
    "wan": {"LAT": "50", "JITTER": "20"},
    "high-latency": {"LAT": "95", "JITTER": "35"},
    "tail-jitter": {"LAT": "30", "JITTER": "90"},
    "wide-jitter": {"LAT": "38", "JITTER": "94"},
    "unordered-jitter": {"LAT": "38", "JITTER": "94", "BENCH_REORDER_FAST": "1"},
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
    "blackout-shift": {
        "LAT": "35",
        "JITTER": "15",
        "BENCH_FAST_LOSS_RATE": "1",
        "BENCH_ORDERED_HOLD_EVERY": "50",
        "BENCH_ORDERED_HOLD_MS": "1500",
        "BENCH_FAULT_AFTER_OBSERVATION": "1",
    },
    "timeout-blackout": {
        "LAT": "35",
        "JITTER": "15",
        "BENCH_FAST_LOSS_RATE": "1",
        "BENCH_ORDERED_HOLD_EVERY": "60",
        "BENCH_ORDERED_HOLD_MS": "5600",
    },
    "guest-cpu": {"LAT": "5", "JITTER": "2", "BENCH_GUEST_CPU_RATE": "4"},
    "guest-clocks-30": {
        "LAT": "50",
        "JITTER": "20",
        "THROTTLE_GUEST": "1",
        "THROTTLE_GUEST_HZ": "30",
        "THROTTLE_GUEST_RAF": "1",
    },
}
TRIAL_SOURCES = (
    "tools/benchmark_network.py",
    "tests/rb-two-player.mjs",
    "tests/chromium-renderer.mjs",
    "tests/local-input-timing.mjs",
    "tests/execution-timing.mjs",
    "tests/input-arrival-deadlines.mjs",
    "tests/native-export-probe.mjs",
    "tests/paired-arrivals.mjs",
    "tests/directional-input-gate.mjs",
    "tests/composited-frames.mjs",
    "tests/mixed-battle-input.mjs",
    "tests/composited_frames.py",
    "tests/rb-page-network.mjs",
    "web/src/play/network-arrivals.ts",
    "tests/link-schedule.mjs",
    "tests/network-quality-windows.mjs",
    "tests/adaptive-delay-policy.mjs",
    "web/src/play/delay-recommendation.ts",
    "tests/legacy-gameplay-quality.mjs",
    "tests/quality-observer-script.mjs",
    "web/src/page/gameplay-quality.ts",
)
CONFIGS = {
    "auto": {},
    "selector-shadow": {"BENCH_DELAY_POLICY": "shadow"},
    "selector-lab": {"BENCH_DELAY_POLICY": "apply"},
    "delay-2": {"BENCH_FRAME_DELAY": "2"},
    "delay-4": {"BENCH_FRAME_DELAY": "4"},
    "delay-6": {"BENCH_FRAME_DELAY": "6"},
    "picker-1": {"BENCH_PICKER_DELAY": "1", "BENCH_TRANSPORT": "dual"},
    "dual-1": {"BENCH_FRAME_DELAY": "1", "BENCH_TRANSPORT": "dual"},
    "dual-2": {"BENCH_FRAME_DELAY": "2", "BENCH_TRANSPORT": "dual"},
    "dual-4": {"BENCH_FRAME_DELAY": "4", "BENCH_TRANSPORT": "dual"},
    "reliable-4": {"BENCH_FRAME_DELAY": "4", "BENCH_TRANSPORT": "reliable"},
}


MESH_CONFIGS = ("auto", "delay-2", "delay-4", "delay-6")


ENGINE_SCRIPTS = (
    "/static/dist/kn-core.js",
    "/static/netplay-rollback.js",
    "/static/play.js",
    "/static/core-redirector.js",
    "/static/rollback-tick-worker.js",
    "/static/rollback-shadow-worker.js",
)
CORE_MEMBERS = ("mupen64plus_next_libretro.js", "mupen64plus_next_libretro.wasm")


def served_engine(base_url: str, *, require_execution_timing: bool = False) -> dict:
    parsed = urlsplit(base_url)
    if parsed.scheme not in ("http", "https") or parsed.hostname not in (
        "localhost",
        "127.0.0.1",
        "::1",
    ):
        raise ValueError("The network matrix requires a loopback server")

    def read(path: str) -> bytes:
        with urlopen(base_url.rstrip("/") + path, timeout=10) as response:
            return response.read()

    version = json.loads(read("/api/version"))["version"]
    core = json.loads(read("/api/core-info"))
    archive, worker = core.get("hash", ""), core.get("workerHash", "")
    if not core.get("available") or not all(
        re.fullmatch(r"[0-9a-f]{16}", digest) for digest in (archive, worker)
    ):
        raise ValueError("The server did not identify a complete Rollback core")

    rollback_path = "/static/netplay-rollback.js"
    rollback = read(rollback_path)
    if require_execution_timing and b"__knBenchmarkExecution" not in rollback:
        raise ValueError(f"Served Rollback build {version} lacks the scheduler execution timing hooks")
    files = {rollback_path: sha256(rollback).hexdigest()}
    absent = []
    engine_root = Path(os.environ.get("KN_BENCH_ENGINE_ROOT") or ROOT)
    for path in ENGINE_SCRIPTS:
        if path == rollback_path:
            continue
        try:
            data = read(path)
        except HTTPError as exc:
            # The tick worker was introduced with the 30 Hz pacing fix. A 404 is
            # expected on an older checkout only when it has no such worker.
            if (
                exc.code != 404
                or path != "/static/rollback-tick-worker.js"
                or (engine_root / "web" / path.lstrip("/")).exists()
                or b"rollback-tick-worker.js" in rollback
            ):
                raise
            absent.append(path)
            continue
        files[path] = sha256(data).hexdigest()
    archive_path = f"/api/core-archive/{archive}"
    worker_paths = [f"/api/core-worker/{worker}/{name}" for name in CORE_MEMBERS]
    expected = [archive, *(core["workerFiles"][name] for name in CORE_MEMBERS)]
    for path, digest in zip([archive_path, *worker_paths], expected, strict=True):
        served = sha256(read(path)).hexdigest()
        if served[:16] != digest:
            raise ValueError(
                f"Served core does not match its content address at {path}"
            )
        files[path] = served
    return {"version": version, "sha256": files, **({"absentScripts": absent} if absent else {})}


def harness_identity(output: Path) -> dict:
    def git(*arguments: str) -> bytes:
        return subprocess.check_output(["git", *arguments], cwd=ROOT)

    commit = git("rev-parse", "HEAD").decode().strip()
    changes = sha256(git("diff", "--binary", "--no-ext-diff", "HEAD", "--"))
    # The commit plus the tracked diff covers indirect imports from anywhere
    # in the tree. Also cover added sources and fixtures in the harness roots.
    untracked = git(
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        "tests",
        "web/src",
        "tools",
        "scripts",
    )
    for name in sorted(filter(None, untracked.split(b"\0"))):
        path = ROOT / os.fsdecode(name)
        if path.is_relative_to(output):
            continue
        changes.update(b"\0" + name + b"\0" + sha256(path.read_bytes()).digest())
    return {"harness_commit": commit, "harness_changes_sha256": changes.hexdigest()}


def fixture_identity() -> dict:
    paths = {"rom_sha256": os.environ["KN_ROM"]}
    if browser := os.environ.get("CHROMIUM_PATH"):
        paths["chromium_sha256"] = browser
    result = {}
    for key, path in paths.items():
        with (ROOT / path).open("rb") as handle:
            result[key] = file_digest(handle, "sha256").hexdigest()
    return result


def mesh_roles(players):
    if type(players) is not int or players not in (2, 3, 4):
        raise ValueError("Unsupported player count")
    if players == 2:
        return ("host", "guest")
    return ("host", *(f"guest-{slot}" for slot in range(1, players)))


def mesh_observations(summary):
    # Persist the evidence for each slot without retaining controls or sync logs.
    fields = (
        "players",
        "battleSeed",
        "latencyMs",
        "jitterMs",
        "linkKbps",
        "browsers",
        "browserVersions",
        "graphicsRenderers",
        "screenSizes",
        "chromiumGpuRequested",
        "remoteSlots",
        "selectedRoutes",
        "engineDelays",
        "verifiedScripts",
        "stops",
        "phantoms",
    )
    result = {key: summary.get(key) for key in fields}
    result["sharedUplinkKbps"] = summary.get("sharedUplinkKbps", 0)
    result["sharedUplinks"] = summary.get("sharedUplinks", [])
    if "executionTiming" in summary:
        result["executionTiming"] = summary["executionTiming"]
    for group, keys in (
        ("pairs", ("slot", "battleFramesCompared", "battleSpan", "gameplayMismatches", "gameStateMismatches")),
        ("battlePerformance", ("slot", "frames", "seconds", "qualityRecovery", "gameplayQuality")),
    ):
        result[group] = [{key: row.get(key) for key in keys} for row in summary.get(group, [])]
    return result


def mesh_metrics(report, trial):
    players = report["players"]
    roles = mesh_roles(players)
    config = trial["config"]
    if (
        players == 2
        or not all(report.get(k) is True for k in ("native_renderer", "packet_relay", "exclusive"))
        or config not in MESH_CONFIGS
        or report["configs"][config] != CONFIGS[config]
    ):
        raise ValueError("Invalid mesh matrix configuration")
    mesh = trial["mesh"]
    profile = report["profiles"][trial["profile"]]
    if (
        set(profile) != {"LAT", "JITTER"}
        or mesh["players"] != players
        or mesh["battleSeed"] != trial["seed"]
        or mesh["latencyMs"] != int(profile["LAT"])
        or mesh["jitterMs"] != int(profile["JITTER"])
        or mesh["linkKbps"] != 0
        or mesh["sharedUplinkKbps"] != report["shared_uplink_kbps"]
    ):
        raise ValueError("Mesh workload differs from the requested matrix")
    scripts = mesh["verifiedScripts"]
    if not isinstance(scripts, dict) or not all(
        scripts.get(k) and scripts[k] == report["served_engine"]["sha256"].get(k)
        for k in ("/static/netplay-rollback.js", "/static/dist/kn-core.js")
    ):
        raise ValueError("Mesh browser and served engine identities differ")
    slots = set(range(players))
    pairs = mesh["pairs"]
    if (
        len(pairs) != players - 1
        or {p["slot"] for p in pairs} != slots - {0}
        or any(
            p["battleFramesCompared"] <= 0
            or p["battleFramesCompared"] != p["battleSpan"]
            or p["gameplayMismatches"] != 0
            or p["gameStateMismatches"] != 0
            for p in pairs
        )
    ):
        raise ValueError("Incomplete mesh frame agreement")
    if (
        mesh["remoteSlots"] != []
        or mesh["browsers"] != ["chromium"] * players
        or mesh["chromiumGpuRequested"] is not True
        or any(mesh[k] != [[] for _ in roles] for k in ("stops", "phantoms"))
    ):
        raise ValueError("Mesh peer stopped, disconnected or used a different browser setup")
    by_slot = mesh["battlePerformance"]
    arrays = ("selectedRoutes", "browserVersions", "graphicsRenderers", "screenSizes")
    if len(by_slot) != players or any(len(mesh[k]) != players for k in arrays):
        raise ValueError("Missing mesh peer measurements")
    cap = report["shared_uplink_kbps"]
    uplinks = mesh["sharedUplinks"]
    if len(uplinks) != (players if cap else 0):
        raise ValueError("Missing shared sender evidence")
    delays = mesh["engineDelays"]
    if (
        not delays
        or len(delays) != players
        or not delays[0]
        or any(not values or any(type(d) is not int or d < 0 or d != delays[0][0] for d in values) for values in delays)
    ):
        raise ValueError("Missing or inconsistent native mesh input delay")
    requested_delay = CONFIGS[config].get("BENCH_FRAME_DELAY")
    if requested_delay is not None and delays[0][0] != int(requested_delay):
        raise ValueError("Native mesh did not arm at the requested fixed delay")
    metrics = {"browserBuilds": {}, "delayFrames": delays[0][0], "relayProtocols": []}
    for slot, (role, peer) in enumerate(zip(roles, by_slot, strict=True)):
        routes = mesh["selectedRoutes"][slot]
        if (
            len(routes) != players - 1
            or {r["slot"] for r in routes} != slots - {slot}
            or any(r["local"] != "relay" or r["remote"] != "relay" for r in routes)
        ):
            raise ValueError("Missing directed mesh relay path")
        protocols = [route.get("protocol") for route in sorted(routes, key=lambda route: route["slot"])]
        if not all(protocols):
            raise ValueError("Missing mesh relay protocol")
        metrics["relayProtocols"].append(protocols)
        if cap:
            uplink = uplinks[slot]
            if (
                uplink["kbps"] != cap
                or uplink["connections"] != players - 1
                or uplink["unmapped"] != 0
                or uplink["queuedPayloadBytes"] <= 0
            ):
                raise ValueError("Incomplete shared sender accounting")
        renderer = mesh["graphicsRenderers"][slot]
        version, size = mesh["browserVersions"][slot], mesh["screenSizes"][slot]
        if not renderer or "swiftshader" in renderer.lower() or not version or not size:
            raise ValueError("Incomplete mesh renderer or browser identity")
        metrics["browserBuilds"][role] = {"version": version, "renderer": renderer, "size": size}
        q = peer["gameplayQuality"] or {}
        if (
            peer["slot"] != slot
            or q.get("version") != 1
            or type(peer["frames"]) is not int
            or peer["frames"] <= 0
            or abs(peer["seconds"] - report["battle_seconds"]) > 0.05
            or q.get("forwardTicks") != peer["frames"]
            or peer["qualityRecovery"] != {"resyncs": 0, "failedRollbacks": 0}
        ):
            raise ValueError("Incomplete mesh battle window or match recovery")
        metrics[role] = {"gameplayQuality": q, "windowMs": peer["seconds"] * 1000, **peer["qualityRecovery"]}
    if report.get("execution_timing"):
        timing = mesh.get("executionTiming")
        names = tuple(f"p{slot + 1}" for slot in range(players))
        if not isinstance(timing, dict) or set(timing) != set(names) or any(
            not isinstance(timing[name], dict) for name in names
        ):
            raise ValueError("Incomplete mesh execution timing")
        metrics["executionTiming"] = {role: timing[name] for role, name in zip(roles, names, strict=True)}
    return metrics


def run_trial(
    root: Path,
    profile: str,
    config: str,
    seed: int,
    battle_seconds: int,
    quality_windows: bool,
    native_renderer: bool = False,
    packet_relay: bool = False,
    presentation_timing: bool = False,
    input_timing: bool = False,
    startup_fixture: bool = False,
    execution_timing: bool = False,
    arrival_deadlines: bool = False,
    composited_frames: bool = False,
    neural_prediction: bool = False,
    mixed_battle: bool = False,
    paired_arrivals: str | None = None,
    arrival_slack: int = 0,
    players: int = 2,
    shared_uplink_kbps: int = 0,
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
            "KN_BENCH_ENGINE_ROOT",
            "KN_COMPOSITOR_SCRATCH_MIB",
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
    if native_renderer:
        env["CHROMIUM_GPU"] = "1"
    if packet_relay:
        env["BENCH_PACKET_RELAY"] = "1"
    if presentation_timing:
        env["BENCH_PRESENTATION_TIMING"] = "1"
    if composited_frames:
        env["BENCH_COMPOSITED_FRAMES"] = "1"
        env["KN_BENCH_PYTHON"] = sys.executable
    if paired_arrivals:
        env["BENCH_PAIRED_ARRIVALS"] = paired_arrivals
        env["BENCH_ARRIVAL_SLACK"] = str(arrival_slack)
    if mixed_battle:
        env["BENCH_MIXED_BATTLE"] = "1"
    if neural_prediction:
        env["BENCH_NEURAL_PREDICTION"] = "1"
    if execution_timing:
        env["BENCH_EXECUTION_TIMING"] = "1"
    if arrival_deadlines:
        env["BENCH_ARRIVAL_DEADLINES"] = "1"
    if input_timing:
        env["BENCH_INPUT_TIMING"] = "1"
    if startup_fixture:
        env["BENCH_DELAY_FIXTURE"] = "1"
    harness = "tests/rb-two-player.mjs"
    if players > 2:
        harness = "tests/rb-mesh.mjs"
        env.update(
            PLAYERS=str(players),
            BENCH_GAMEPLAY_QUALITY="1",
            SHARED_UPLINK_KBPS=str(shared_uplink_kbps),
            KN_QUERY="&tickProfile=1",
        )
    with (directory / "run.log").open("w") as log:
        proc = subprocess.run(
            ["node", harness],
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
        if players > 2:
            trial["mesh"] = mesh_observations(summary)
            return trial
        trial["metrics"] = summary.get("networkBaseline")
        hash_stats = summary.get("hashCompare", {})
        trial["hashes"] = {
            key: hash_stats.get(key)
            for key in (
                "battleFramesCompared",
                "battleCoverage",
                "battleSpan",
                "gameplayMismatches",
                "gameStateMismatches",
            )
        }
    return trial


@contextmanager
def benchmark_slot(checkout: Path, *, exclusive: bool):
    if fcntl is None:
        yield
        return
    common = subprocess.check_output(
        ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd=checkout,
        text=True,
    ).strip()
    path = Path(common) / "kaillera-network-benchmark.lock"
    with path.open("a") as lock:
        mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        try:
            fcntl.flock(lock, mode | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Waiting for other benchmark worktrees in this clone", file=sys.stderr, flush=True)
            fcntl.flock(lock, mode)
        yield


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--profile", choices=PROFILES, action="append", required=True)
    parser.add_argument("--config", choices=CONFIGS, action="append", required=True)
    parser.add_argument("--seed", type=int, action="append", required=True)
    parser.add_argument("--players", type=int, choices=(2, 3, 4), default=2)
    parser.add_argument("--shared-uplink-kbps", type=int, default=0)
    parser.add_argument("--seconds", type=int, default=16)
    parser.add_argument(
        "--quality-rig",
        help="local label for the device pair and hardware setup used for release comparison",
    )
    parser.add_argument("--order-seed", type=int, default=0)
    parser.add_argument(
        "--exclusive",
        action="store_true",
        help="wait for exclusive benchmark access within this Git clone and its worktrees",
    )
    parser.add_argument("--quality-windows", action="store_true")
    parser.add_argument("--native-renderer", action="store_true")
    parser.add_argument("--packet-relay", action="store_true")
    parser.add_argument("--presentation-timing", action="store_true")
    parser.add_argument("--arrival-deadlines", action="store_true")
    parser.add_argument("--input-timing", action="store_true")
    arrivals = parser.add_mutually_exclusive_group()
    arrivals.add_argument("--record-arrivals", action="store_true", help="write local confirmed input tag/frontier receipts")
    arrivals.add_argument("--replay-arrivals", type=Path, help="delay received RTC packets to the saved native frontiers")
    parser.add_argument("--arrival-slack-frames", type=int, default=0, help="additional forward frames per replay deadline (0–8)")
    parser.add_argument("--startup-fixture", action="store_true")
    parser.add_argument("--execution-timing", action="store_true")
    parser.add_argument("--mixed-battle", action="store_true", help="use reproducible mixed analog and digital controls")
    parser.add_argument(
        "--composited-frames",
        action="store_true",
        help="sample paired Chromium frames and decode with Pillow after capture; "
        "KN_COMPOSITOR_SCRATCH_MIB defaults to 1024 and leaves 1 GiB free at startup",
    )
    parser.add_argument(
        "--neural-prediction",
        action="store_true",
        help="exercise the existing guarded predictor opt-in on both peers",
    )
    args = parser.parse_args()
    if args.shared_uplink_kbps < 0 or (args.shared_uplink_kbps and args.players == 2):
        parser.error("a shared uplink cap requires a three- or four-player mesh")
    if args.players > 2:
        if not (args.packet_relay and args.native_renderer and args.quality_rig and args.exclusive):
            parser.error("mesh comparisons require --packet-relay --native-renderer --quality-rig and --exclusive")
        if (
            not set(args.config) <= set(MESH_CONFIGS)
            or any(set(PROFILES[p]) != {"LAT", "JITTER"} for p in args.profile)
            or any(
                (
                    args.quality_windows,
                    args.presentation_timing,
                    args.arrival_deadlines,
                    args.input_timing,
                    args.startup_fixture,
                    args.mixed_battle,
                    args.composited_frames,
                    args.neural_prediction,
                    args.record_arrivals,
                    args.replay_arrivals,
                )
            )
        ):
            parser.error("mesh comparisons use Auto or a fixed delay configuration with latency/jitter profiles")
    if not os.environ.get("KN_ROM"):
        parser.error("set KN_ROM to the local test ROM")
    if (args.record_arrivals or args.replay_arrivals) and not (args.mixed_battle and args.packet_relay):
        parser.error("paired arrivals require --mixed-battle and --packet-relay")
    if not 0 <= args.arrival_slack_frames <= 8 or (args.arrival_slack_frames and not args.replay_arrivals):
        parser.error("arrival slack applies to replay and must be between 0 and 8")
    if args.replay_arrivals and not args.replay_arrivals.is_file():
        parser.error("the local arrival receipt is missing")
    if args.exclusive and fcntl is None:
        parser.error("--exclusive requires POSIX file locking")
    if args.seconds <= 0 or any(not 0 <= seed <= 0xFFFFFFFF for seed in args.seed):
        parser.error("use a positive duration and unsigned 32-bit seeds")

    if not args.quality_windows and any(
        PROFILES[profile].get("BENCH_FAULT_AFTER_OBSERVATION") == "1"
        for profile in args.profile
    ):
        parser.error("fault-after-observation profiles require --quality-windows")

    if "relay-only" in args.profile and not args.packet_relay:
        parser.error("relay-only requires --packet-relay")

    if args.startup_fixture and not set(args.config) <= {
        "selector-shadow",
        "selector-lab",
    }:
        parser.error("--startup-fixture requires selector-shadow or selector-lab")

    if args.quality_windows and (
        not 10 <= args.seconds < 40 or args.config != ["dual-4"]
    ):
        parser.error(
            "quality windows use the dual-4 reference and 10 to under 40 battle seconds"
        )

    with benchmark_slot(ROOT, exclusive=args.exclusive):
        return run_matrix(args, parser)


def run_matrix(args: argparse.Namespace, parser: argparse.ArgumentParser) -> int:
    base_url = os.environ.get("KN_URL") or "http://localhost:27888"
    try:
        loaded_engine = served_engine(base_url, require_execution_timing=args.execution_timing)
        fixtures = fixture_identity()
    except (OSError, ValueError, KeyError) as error:
        parser.error(f"Cannot fingerprint the Rollback server: {error}")

    output = args.out.resolve()
    harness = harness_identity(output)
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    trial_sources = (*TRIAL_SOURCES, "tests/rb-mesh.mjs") if args.players > 2 else TRIAL_SOURCES
    report = {
        "version": 2,
        **harness,
        "served_engine": loaded_engine,
        "fixtures": fixtures,
        "trial_sources": {name: sha256((ROOT / name).read_bytes()).hexdigest() for name in trial_sources},
        "players": args.players,
        "shared_uplink_kbps": args.shared_uplink_kbps,
        "battle_seconds": args.seconds,
        "quality_windows": args.quality_windows,
        "native_renderer": args.native_renderer,
        "packet_relay": args.packet_relay,
        "presentation_timing": args.presentation_timing,
        "input_timing": args.input_timing,
        "startup_fixture": args.startup_fixture,
        "execution_timing": args.execution_timing,
        "arrival_deadlines": args.arrival_deadlines,
        "composited_frames": args.composited_frames,
        "neural_prediction": args.neural_prediction,
        "mixed_battle": args.mixed_battle,
        "paired_arrivals": "record" if args.record_arrivals else "replay" if args.replay_arrivals else None,
        "arrival_slack_frames": args.arrival_slack_frames,
        "exclusive": args.exclusive,
        "order_seed": args.order_seed,
        "quality_rig": args.quality_rig,
        "seeds": sorted(set(args.seed)),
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
            output,
            profile,
            config,
            seed,
            args.seconds,
            args.quality_windows,
            args.native_renderer,
            args.packet_relay,
            args.presentation_timing,
            args.input_timing,
            args.startup_fixture,
            args.execution_timing,
            args.arrival_deadlines,
            args.composited_frames,
            args.neural_prediction,
            args.mixed_battle,
            "record" if args.record_arrivals else str(args.replay_arrivals.resolve()) if args.replay_arrivals else None,
            args.arrival_slack_frames,
            args.players,
            args.shared_uplink_kbps,
        )
        try:
            if served_engine(base_url) != loaded_engine:
                trial["engine_error"] = "The Rollback server changed during the matrix"
        except (OSError, ValueError, KeyError) as error:
            trial["engine_error"] = f"Cannot recheck the Rollback server: {error}"
        try:
            if harness_identity(output) != harness:
                trial["harness_error"] = (
                    "The harness checkout changed during the matrix"
                )
        except (OSError, subprocess.CalledProcessError) as error:
            trial["harness_error"] = f"Cannot recheck harness sources: {error}"
        try:
            if fixture_identity() != fixtures:
                trial["fixture_error"] = (
                    "The test ROM or Chromium executable changed during the matrix"
                )
        except OSError as error:
            trial["fixture_error"] = (
                f"Cannot recheck the test ROM or Chromium executable: {error.strerror}"
            )
        metrics = trial.get("metrics") or {}
        if args.players > 2 and trial["exit"] == 0:
            try:
                metrics = mesh_metrics(report, trial)
            except (TypeError, ValueError, KeyError) as error:
                trial["fixture_error"] = f"Incomplete mesh evidence: {error}"
        browser_builds = metrics.get("browserBuilds")
        if browser_builds and browser_builds != report.setdefault(
            "browser_builds", browser_builds
        ):
            trial["fixture_error"] = (
                "The launched browser build changed during the matrix"
            )
        elif not browser_builds and trial["exit"] == 0 and not trial.get("fixture_error"):
            trial["fixture_error"] = (
                "The successful trial did not report its browser build"
            )
        if trial["exit"] == 0 and args.players == 2:
            if args.native_renderer and metrics.get("chromiumRenderer") != "native":
                trial["fixture_error"] = (
                    "The trial did not use native Chromium rendering"
                )
            if args.packet_relay:
                paths = metrics.get("packetRelayPaths") or []
                if len(paths) != 2 or not all(
                    path and path.get("localType") == path.get("remoteType") == "relay"
                    for path in paths
                ):
                    trial["fixture_error"] = (
                        "The trial did not use the two required relay paths"
                    )
        report["trials"].append(trial)
        (output / "matrix.json").write_text(json.dumps(report, indent=2) + "\n")
        provenance_error = (
            trial.get("engine_error")
            or trial.get("harness_error")
            or trial.get("fixture_error")
        )
        if provenance_error:
            print(provenance_error, flush=True)
            return 1
        print(f"{profile} {config} {seed} -> {trial['exit']}", flush=True)
    return int(any(trial["exit"] != 0 for trial in report["trials"]))


if __name__ == "__main__":
    raise SystemExit(main())
