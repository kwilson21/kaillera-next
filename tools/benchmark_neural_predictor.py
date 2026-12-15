#!/usr/bin/env python3
"""Head-to-head benchmark on the v2 C11 rollback engine (`core/kn_rollback.c`).

Compiles `core/{kn_rollback.c,kn_neural_predictor.c,kn_snapshot.c,kn_page_hash.c,
kn_telemetry_watch.c,kn_host_null_video.c}` via `tools/training/native_replay.py` and
compares Repeat-Last (neural predictor disabled) against the committed 692-word
model at `web/static/neural_predictor_model.json` across five deterministic workloads.

Verifies 100% finalized-state determinism against a zero-lag on-time oracle.
"""

from __future__ import annotations

import base64
import hashlib
import json
import struct
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.training.dataset import N64Input  # noqa: E402
from tools.training.native_replay import NativeReplayV2  # noqa: E402

MODEL_PATH = REPO_ROOT / "web" / "static" / "neural_predictor_model.json"
NEURAL_WORDS = 692
NEURAL_BYTES = NEURAL_WORDS * 4
SSB64_SHA256 = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d"


class _Rng:
    def __init__(self, seed: int) -> None:
        self.s = seed & 0xFFFFFFFFFFFFFFFF

    def next_u64(self) -> int:
        x = self.s
        x ^= (x >> 12) & 0xFFFFFFFFFFFFFFFF
        x ^= (x << 25) & 0xFFFFFFFFFFFFFFFF
        x ^= (x >> 27) & 0xFFFFFFFFFFFFFFFF
        self.s = x
        return (x * 2685821657736338717) & 0xFFFFFFFFFFFFFFFF

    def f(self) -> float:
        return (self.next_u64() >> 11) * (1.0 / 9007199254740992.0)

    def randint(self, lo: int, hi: int) -> int:
        if hi <= lo:
            return lo
        return lo + int(self.next_u64() % (hi - lo + 1))


def _clamp83(v: int) -> int:
    return -83 if v < -83 else (83 if v > 83 else v)


def _gen_workload(seed: int, regime: int, n_frames: int, delay: int) -> tuple[list[tuple[N64Input, ...]], list[tuple[int, ...]]]:
    rng = _Rng(seed ^ 0x51A5464)
    masks = (1, 2, 4, 8, 16, 32, 3, 5)
    btn = bt = lx = ly = cx = cy = smode = st = vx = vy = ct = 0
    frames: list[tuple[N64Input, ...]] = []
    arrives: list[tuple[int, ...]] = []
    prev_arr = 0
    neutral = N64Input(0, 0, 0, 0, 0)

    for f in range(n_frames):
        if f < delay:
            arr_f = 0
            frames.append((neutral, neutral))
            arrives.append((0, 0))
            continue
        if f >= n_frames - 10:
            arr_f = max(prev_arr, f - delay)
            prev_arr = arr_f
            frames.append((neutral, neutral))
            arrives.append((max(0, f - delay), arr_f))
            continue

        u = rng.f()
        late = 1 if u < 0.34 else 2 if u < 0.62 else 3 if u < 0.80 else 4 if u < 0.92 else 5
        arr_f = max(prev_arr, min((f - delay) + 5, (f - delay) + late))
        prev_arr = arr_f

        if regime == 4:
            if f % 2 == 0:
                lx = _clamp83(lx + rng.randint(-25, 25))
                ly = _clamp83(ly + rng.randint(-25, 25))
            else:
                lx = _clamp83(-lx // 2 + rng.randint(-10, 10))
                ly = _clamp83(-ly // 2 + rng.randint(-10, 10))
            if rng.f() < 0.35:
                btn ^= masks[rng.randint(0, 7)]
            cx = rng.randint(-80, 80) if rng.f() < 0.2 else 0
            cy = rng.randint(-80, 80) if rng.f() < 0.2 else 0
            frames.append((neutral, N64Input(btn, lx, ly, cx, cy)))
            arrives.append((max(0, f - delay), arr_f))
            continue

        if regime == 3:
            if bt <= 0:
                btn = masks[rng.randint(0, 7)] if rng.f() < 0.4 else 0
                bt = rng.randint(12, 40)
            bt -= 1
            if st <= 0:
                mag = 80 if rng.f() < 0.5 else (45 if rng.f() < 0.5 else 0)
                lx = rng.randint(-1, 1) * mag
                ly = rng.randint(-1, 1) * mag
                st = rng.randint(15, 45)
            st -= 1
            frames.append((neutral, N64Input(btn, lx, ly, 0, 0)))
            arrives.append((max(0, f - delay), arr_f))
            continue

        if bt <= 0:
            if btn:
                btn = 0
                bt = rng.randint(2, 6 if regime == 2 else 16)
            elif rng.f() < (0.35 if regime == 2 else 0.24):
                btn = masks[rng.randint(0, 7)]
                bt = rng.randint(1, 3) if (regime == 2 or rng.f() < 0.55) else rng.randint(4, 13)
            else:
                bt = rng.randint(2, 10)
        bt -= 1

        if st <= 0:
            su = rng.f()
            if regime == 1:
                if su < 0.72:
                    smode = 2
                    vx, vy = rng.randint(-14, 14), rng.randint(-14, 14)
                    if vx == 0 and vy == 0:
                        vx = 8
                    st = rng.randint(6, 18)
                elif su < 0.88:
                    smode = 1
                    st = rng.randint(4, 12)
                else:
                    smode = 0
                    lx = ly = 0
                    st = rng.randint(3, 8)
            else:
                if su < 0.18:
                    smode = 0
                    lx = ly = 0
                    st = rng.randint(4, 22)
                elif su < 0.48:
                    dx, dy = rng.randint(-1, 1), rng.randint(-1, 1)
                    if dx == 0 and dy == 0:
                        dx = 1 if (rng.next_u64() & 1) else -1
                    mag = 80 if rng.f() < 0.65 else rng.randint(38, 64)
                    lx, ly = dx * mag, dy * mag
                    smode = 3
                    st = rng.randint(1, 3)
                elif su < 0.68:
                    smode = 2
                    vx, vy = rng.randint(-12, 12), rng.randint(-12, 12)
                    if vx == 0 and vy == 0:
                        vx = 6
                    st = rng.randint(5, 16)
                else:
                    mag = 80 if rng.f() < 0.6 else rng.randint(35, 65)
                    lx = rng.randint(-1, 1) * mag
                    ly = rng.randint(-1, 1) * mag
                    smode = 1
                    st = rng.randint(5, 20)
        if smode == 2:
            lx = _clamp83(lx + vx)
            ly = _clamp83(ly + vy)
        elif smode == 3 and st == 1:
            lx = ly = 0
        st -= 1

        if ct <= 0:
            if cx or cy:
                cx = cy = 0
                ct = rng.randint(4, 24)
            elif rng.f() < 0.16:
                ax = rng.randint(0, 3)
                cx = 80 if ax == 0 else -80 if ax == 1 else 0
                cy = 80 if ax == 2 else -80 if ax == 3 else 0
                ct = rng.randint(5, 14) if rng.f() < 0.25 else rng.randint(1, 2)
            else:
                ct = rng.randint(4, 16)
        ct -= 1

        frames.append((neutral, N64Input(btn, lx, ly, cx, cy)))
        arrives.append((max(0, f - delay), arr_f))

    return frames, arrives


def load_model_weights(model_path: Path = MODEL_PATH) -> tuple[dict, list[int]]:
    artifact = json.loads(model_path.read_text(encoding="utf-8"))
    raw = base64.b64decode(artifact["model_b64"], validate=True)
    if len(raw) != NEURAL_BYTES:
        raise RuntimeError(f"Invalid model byte length: {len(raw)} != {NEURAL_BYTES}")
    actual_sha = hashlib.sha256(raw).hexdigest()
    if artifact.get("sha256") != actual_sha:
        raise RuntimeError(f"Model SHA-256 mismatch: expected {artifact.get('sha256')}, got {actual_sha}")
    weights = list(struct.unpack(f"<{NEURAL_WORDS}i", raw))
    return artifact, weights


def main() -> int:
    artifact, weights = load_model_weights(MODEL_PATH)
    workloads = (
        ("mixed_smash", 0, 12),
        ("smooth_ramps", 1, 6),
        ("button_taps", 2, 6),
        ("held_inputs", 3, 6),
        ("adversarial", 4, 6),
    )
    n_frames = 1200
    delay = 2

    print(f"Model: {artifact['sha256'][:16]}... ({artifact['profile']['source']})")
    print(f"{'Workload':<13} {'Det':<6} {'Repeat-Last':>11} {'Neural(v2)':>11} {'Delta':>10}")
    print("-" * 56)

    with NativeReplayV2() as native:
        if not native.default_on():
            print("FAIL: core/kn_neural_predictor.c is not default-ON", file=sys.stderr)
            return 1
        for name, reg, count in workloads:
            rl_steps = nn_steps = det_ok = 0
            for i in range(count):
                seed = 50001 + reg * 1000 + i * 37
                frames, arrives = _gen_workload(seed, reg, n_frames, delay)
                rl = native.run_schedule(
                    frames, arrives, delay=delay, num_players=2, local_slot=0, rom_sha256=SSB64_SHA256, neural_enabled=False
                )
                nn = native.run_schedule(
                    frames,
                    arrives,
                    delay=delay,
                    num_players=2,
                    local_slot=0,
                    rom_sha256=SSB64_SHA256,
                    neural_enabled=True,
                    weights=weights,
                )
                if rl.mismatches == 0 and nn.mismatches == 0 and rl.counts.failed == 0 and nn.counts.failed == 0:
                    det_ok += 1
                rl_steps += rl.counts.replay_steps
                nn_steps += nn.counts.replay_steps
            delta = (nn_steps - rl_steps) / max(1, rl_steps) * 100.0
            print(f"{name:<13} {det_ok}/{count:<4} {rl_steps:>11} {nn_steps:>11} {delta:+9.1f}%")
            if det_ok != count:
                print(f"FAIL: determinism mismatch in {name}!", file=sys.stderr)
                return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
