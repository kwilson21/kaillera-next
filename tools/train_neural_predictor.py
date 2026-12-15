#!/usr/bin/env python3
"""Standalone CLI entrypoint for the v2 offline neural input predictor trainer.

Delegates to `tools/training/train_predictor.py` and `tools/training/dataset.py`,
with zero `server/` or `pydantic` dependencies, writing verified 692-word model
artifacts to `web/static/neural_predictor_model.json`.

Usage:
    python3 tools/train_neural_predictor.py
    python3 tools/train_neural_predictor.py --dataset-dir ./training_krec
    python3 tools/train_neural_predictor.py --base https://prod.example --key "$ADMIN_KEY"
    python3 tools/train_neural_predictor.py --logs-dir ./exported_matches
    python3 tools/train_neural_predictor.py --verify-only
"""

from __future__ import annotations

import json
import re
import ssl
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from tools.training.dataset import (  # noqa: E402
    ADEQUATE_REAL_TRAIN,
    MAX_SYNTH_MATCHES,
    MIN_REAL_HELDOUT,
    ProdProfile,
    RealRecord,
    choose_training_mix,
    profile_from_real_records,
    split_matches_by_contributor,
)
from tools.training.train_predictor import (  # noqa: E402
    DEFAULT_OUTPUT,
    NEURAL_BYTES,
    NEURAL_WORDS,
    encode_weights,
    run_native_trainer,
    verify_promotion_gate,
)
from tools.training.train_predictor import main as _train_main  # noqa: E402

MISPREDICT_RE = re.compile(
    r"MISPREDICTION\s+slot=(\d+)\s+f=(\d+)\s+target=(\d+)\s+myF=(\d+)\s+depth=(\d+)\s+"
    r"btn_xor=0x([0-9a-fA-F]+)\s+lx_d=(-?\d+)\s+ly_d=(-?\d+)\s+cx_d=(-?\d+)\s+cy_d=(-?\d+)"
)

__all__ = [
    "ADEQUATE_REAL_TRAIN",
    "DEFAULT_OUTPUT",
    "MAX_SYNTH_MATCHES",
    "MIN_REAL_HELDOUT",
    "NEURAL_BYTES",
    "NEURAL_WORDS",
    "ProdProfile",
    "RealRecord",
    "choose_training_mix",
    "encode_weights",
    "load_prod_profile",
    "main",
    "profile_from_lines",
    "profile_from_real_records",
    "run_native_trainer",
    "split_matches_by_contributor",
    "verify_promotion_gate",
]


def _fetch_text(base: str, key: str, path: str, timeout: int = 15, *, insecure: bool = False) -> str | None:
    url = f"{base.rstrip('/')}{path}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}", "X-Admin-Key": key})
    ctx = ssl.create_default_context()
    if insecure:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return None


def _fetch_json(base: str, key: str, path: str, timeout: int = 15, *, insecure: bool = False) -> dict | list | None:
    text = _fetch_text(base, key, path, timeout=timeout, insecure=insecure)
    if text is None:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def _extract_lines_from_payload(payload: object) -> list[str]:
    lines: list[str] = []
    if isinstance(payload, str):
        return payload.splitlines()
    if isinstance(payload, list):
        for item in payload:
            if isinstance(item, str):
                lines.append(item)
            elif isinstance(item, dict):
                msg = item.get("msg") or item.get("message") or item.get("line")
                if isinstance(msg, str):
                    lines.append(msg)
    elif isinstance(payload, dict):
        for field in ("entries", "logs", "sessions", "c_logs", "lines", "log_data"):
            if field in payload:
                lines.extend(_extract_lines_from_payload(payload[field]))
    return lines


def _extract_lines_from_jsonl(text: str) -> list[str]:
    lines: list[str] = []
    for raw in text.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw)
        except ValueError:
            lines.append(raw)
            continue
        if isinstance(obj, dict):
            if obj.get("_kind") == "meta":
                continue
            msg = obj.get("msg") or obj.get("message") or obj.get("line")
            if isinstance(msg, str):
                lines.append(msg)
        elif isinstance(obj, str):
            lines.append(obj)
    return lines


def profile_from_lines(lines: list[str], *, source: str, matches_sampled: int) -> ProdProfile:
    """Compute a ProdProfile from raw C-rollback MISPREDICTION log lines."""
    base = ProdProfile(source=source, matches_sampled=matches_sampled)
    depth_counts, gap_counts = [0] * 6, [0] * 4
    total = btn_events = stick_only = large_stick = medium_stick = cstick_events = 0
    prev_frame_by_slot: dict[int, int] = {}

    for line in lines:
        m = MISPREDICT_RE.search(line)
        if not m:
            continue
        slot, frame, depth = int(m.group(1)), int(m.group(2)), int(m.group(5))
        btn_xor = int(m.group(6), 16)
        lx_d, ly_d, cx_d, cy_d = int(m.group(7)), int(m.group(8)), int(m.group(9)), int(m.group(10))

        total += 1
        depth_counts[max(0, min(5, depth - 1))] += 1
        if slot in prev_frame_by_slot:
            delta_f = frame - prev_frame_by_slot[slot]
            if 1 <= delta_f <= 4:
                gap_counts[delta_f - 1] += 1
        prev_frame_by_slot[slot] = frame

        btn_events += int(btn_xor != 0)
        main_mag, c_mag = max(abs(lx_d), abs(ly_d)), max(abs(cx_d), abs(cy_d))
        if btn_xor == 0 and (main_mag > 0 or c_mag > 0):
            stick_only += 1
        if main_mag >= 45:
            large_stick += 1
        elif 8 <= main_mag < 45:
            medium_stick += 1
        cstick_events += int(c_mag > 0)

    if total < 20:
        return ProdProfile(
            source=f"{source} (fallback-to-defaults: only {total} mispredictions)",
            matches_sampled=matches_sampled,
            mispredictions_sampled=total,
        )

    prior_d = [w * 20.0 for w in base.depth_weights]
    d_sum = sum(depth_counts[i] + prior_d[i] for i in range(6))
    dw = tuple(round((depth_counts[i] + prior_d[i]) / d_sum, 4) for i in range(6))
    prior_g = [w * 20.0 for w in base.gap_weights]
    g_sum = sum(gap_counts[i] + prior_g[i] for i in range(4))
    gw = tuple(round((gap_counts[i] + prior_g[i]) / g_sum, 4) for i in range(4))

    btn_rate = max(0.08, min(0.60, (btn_events + 5.0) / (total + 20.0)))
    stick_denom = max(1, stick_only)
    snap_rate = max(0.15, min(0.60, (large_stick + 6.0) / (stick_denom + 18.0)))
    ramp_rate = max(0.10, min(0.45, (medium_stick + 4.0) / (stick_denom + 18.0)))
    hold_rate = max(0.10, min(0.50, 1.0 - snap_rate - ramp_rate))
    cstick_rate = max(0.05, min(0.40, (cstick_events + 3.0) / (total + 20.0)))

    return ProdProfile(
        source=source,
        matches_sampled=matches_sampled,
        mispredictions_sampled=total,
        depth_weights=(dw[0], dw[1], dw[2], dw[3], dw[4], dw[5]),
        gap_weights=(gw[0], gw[1], gw[2], gw[3]),
        button_change_rate=round(btn_rate, 4),
        stick_snap_center_rate=round(snap_rate, 4),
        stick_ramp_rate=round(ramp_rate, 4),
        stick_hold_after_move_rate=round(hold_rate, 4),
        cstick_activity_rate=round(cstick_rate, 4),
        idle_fraction=base.idle_fraction,
        mean_button_hold=base.mean_button_hold,
    )


def load_prod_profile(
    base_url: str | None,
    api_key: str | None,
    logs_dir: Path | None,
    max_matches: int,
    *,
    insecure: bool = False,
) -> ProdProfile:
    if logs_dir is not None:
        lines: list[str] = []
        sampled = 0
        for path in sorted(logs_dir.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in {".json", ".jsonl", ".log", ".txt"}:
                continue
            sampled += 1
            text = path.read_text(encoding="utf-8", errors="replace")
            if path.suffix.lower() == ".json":
                try:
                    lines.extend(_extract_lines_from_payload(json.loads(text)))
                except ValueError:
                    lines.extend(text.splitlines())
            elif path.suffix.lower() == ".jsonl":
                lines.extend(_extract_lines_from_jsonl(text))
            else:
                lines.extend(text.splitlines())
        return profile_from_lines(lines, source=f"local-logs:{logs_dir}", matches_sampled=sampled)

    if base_url and api_key:
        listing = _fetch_json(base_url, api_key, f"/admin/api/session-logs?mode=rollback&limit={max_matches}", insecure=insecure)
        entries = listing.get("entries", []) if isinstance(listing, dict) else (listing if isinstance(listing, list) else [])
        lines = []
        sampled = 0
        for item in entries[:max_matches]:
            log_id = item.get("id") if isinstance(item, dict) else None
            if log_id is None:
                continue
            exported = _fetch_text(base_url, api_key, f"/admin/api/session-logs/{log_id}/export?format=jsonl", insecure=insecure)
            if exported is not None:
                sampled += 1
                lines.extend(_extract_lines_from_jsonl(exported))
                continue
            detail = _fetch_json(base_url, api_key, f"/admin/api/session-logs/{log_id}", insecure=insecure)
            if detail is not None:
                sampled += 1
                lines.extend(_extract_lines_from_payload(detail))
        return profile_from_lines(lines, source=f"prod-api:{base_url}", matches_sampled=sampled)

    return ProdProfile()


def main(argv: list[str] | None = None) -> int:
    return _train_main(
        argv,
        profile_loader=lambda base, key, logs_dir, max_m, insecure: load_prod_profile(
            base, key, logs_dir, max_m, insecure=insecure
        ),
    )


if __name__ == "__main__":
    raise SystemExit(main())
