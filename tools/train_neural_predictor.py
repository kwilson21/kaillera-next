#!/usr/bin/env python3
"""Prod-calibrated synthetic input generator and offline neural predictor trainer.

Extracts empirical rollback/misprediction distributions from real prod match
telemetry (via the admin API or local exported match logs, falling back to
calibrated Smash 64 / Smash Remix defaults), generates deterministic synthetic
controller + WAN arrival traces, trains the 692-weight quantized integer MLP
directly against the exact C runtime headers (`kn_prediction_policy.h`,
`kn_neural_prediction.h`, `kn_cost_prediction.h`), verifies improvement on
held-out and adversarial schedules, and writes the verified model artifact to
`server/config/neural_predictor_model.json`.

Zero third-party Python packages are required (stdlib + system `cc` only).

Usage:
    python3 tools/train_neural_predictor.py
    python3 tools/train_neural_predictor.py --base https://prod.example --key "$ADMIN_KEY"
    python3 tools/train_neural_predictor.py --logs-dir ./exported_matches
    python3 tools/train_neural_predictor.py --verify-only
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import ssl
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
ROLLBACK_SRC = REPO_ROOT / "build" / "kn_rollback"
DEFAULT_OUTPUT = REPO_ROOT / "server" / "config" / "neural_predictor_model.json"

NEURAL_WORDS = 692
NEURAL_BYTES = NEURAL_WORDS * 4

ADEQUATE_REAL_TRAIN = 30_000
MIN_REAL_HELDOUT = 2_000
MAX_SYNTH_MATCHES = 48
REAL_RECORD_STRUCT = struct.Struct("<17i")  # age, gap, last[5], prev[5], actual[5]

RealRecord = tuple[int, int, int, int, int, int, int, int, int, int, int, int, int, int, int, int, int]

MISPREDICT_RE = re.compile(
    r"MISPREDICTION\s+slot=(\d+)\s+f=(\d+)\s+target=(\d+)\s+myF=(\d+)\s+depth=(\d+)\s+"
    r"btn_xor=0x([0-9a-fA-F]+)\s+lx_d=(-?\d+)\s+ly_d=(-?\d+)\s+cx_d=(-?\d+)\s+cy_d=(-?\d+)"
)


@dataclass
class ProdProfile:
    """Empirical Smash 64 / Remix rollback telemetry profile."""

    source: str = "default-smash64-calibrated"
    matches_sampled: int = 0
    mispredictions_sampled: int = 0
    # Empirical horizon (depth / age 1..6) weights
    depth_weights: tuple[float, float, float, float, float, float] = (0.34, 0.28, 0.18, 0.10, 0.06, 0.04)
    # Empirical inter-arrival packet gap (1..4) weights
    gap_weights: tuple[float, float, float, float] = (0.68, 0.20, 0.08, 0.04)
    # Fraction of mispredictions involving button changes vs stick-only
    button_change_rate: float = 0.24
    # Fraction of stick events that snap back to neutral (0, 0)
    stick_snap_center_rate: float = 0.36
    # Fraction of stick events that are smooth constant-velocity ramps
    stick_ramp_rate: float = 0.22
    # Fraction of stick events that hold a tilted/dashed position after movement
    stick_hold_after_move_rate: float = 0.28
    # Fraction of frames with C-stick activity (flicks + held C-stick)
    cstick_activity_rate: float = 0.16
    # Fraction of match time spent in neutral/idle runs
    idle_fraction: float = 0.18
    # Mean button hold duration in frames (short hops / taps / shields)
    mean_button_hold: float = 6.5


def _fetch_text(
    base: str,
    key: str,
    path: str,
    timeout: int = 15,
    *,
    insecure: bool = False,
) -> str | None:
    url = f"{base.rstrip('/')}{path}"
    req = urllib.request.Request(url, headers={"X-Admin-Key": key})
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


def _fetch_json(
    base: str,
    key: str,
    path: str,
    timeout: int = 15,
    *,
    insecure: bool = False,
) -> dict | list | None:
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
    depth_counts = [0] * 6
    total = 0
    btn_events = 0
    stick_only = 0
    large_stick = 0
    medium_stick = 0
    cstick_events = 0
    prev_frame_by_slot: dict[int, int] = {}
    gap_counts = [0] * 4

    for line in lines:
        m = MISPREDICT_RE.search(line)
        if not m:
            continue
        slot = int(m.group(1))
        frame = int(m.group(2))
        depth = int(m.group(5))
        btn_xor = int(m.group(6), 16)
        lx_d, ly_d, cx_d, cy_d = int(m.group(7)), int(m.group(8)), int(m.group(9)), int(m.group(10))

        total += 1
        d_idx = max(0, min(5, depth - 1))
        depth_counts[d_idx] += 1

        if slot in prev_frame_by_slot:
            delta_f = frame - prev_frame_by_slot[slot]
            if 1 <= delta_f <= 4:
                gap_counts[delta_f - 1] += 1
        prev_frame_by_slot[slot] = frame

        if btn_xor != 0:
            btn_events += 1
        main_mag = max(abs(lx_d), abs(ly_d))
        c_mag = max(abs(cx_d), abs(cy_d))
        if btn_xor == 0 and (main_mag > 0 or c_mag > 0):
            stick_only += 1
        if main_mag >= 45:
            large_stick += 1
        elif 8 <= main_mag < 45:
            medium_stick += 1
        if c_mag > 0:
            cstick_events += 1

    if total < 20:
        return ProdProfile(
            source=f"{source} (fallback-to-defaults: only {total} mispredictions)",
            matches_sampled=matches_sampled,
            mispredictions_sampled=total,
        )

    # Blend empirical data with a small Dirichlet prior so sparse buckets stay smooth.
    prior_depth = [w * 20.0 for w in base.depth_weights]
    depth_sum = sum(depth_counts[i] + prior_depth[i] for i in range(6))
    depth_weights = tuple(round((depth_counts[i] + prior_depth[i]) / depth_sum, 4) for i in range(6))

    prior_gap = [w * 20.0 for w in base.gap_weights]
    gap_sum = sum(gap_counts[i] + prior_gap[i] for i in range(4))
    gap_weights = tuple(round((gap_counts[i] + prior_gap[i]) / gap_sum, 4) for i in range(4))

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
        depth_weights=depth_weights,  # type: ignore[arg-type]
        gap_weights=gap_weights,  # type: ignore[arg-type]
        button_change_rate=round(btn_rate, 4),
        stick_snap_center_rate=round(snap_rate, 4),
        stick_ramp_rate=round(ramp_rate, 4),
        stick_hold_after_move_rate=round(hold_rate, 4),
        cstick_activity_rate=round(cstick_rate, 4),
        idle_fraction=base.idle_fraction,
        mean_button_hold=base.mean_button_hold,
    )


def choose_training_mix(real_train_count: int) -> tuple[str, int, int]:
    """Return (training_mode, synth_matches, real_sample_weight).

    - >= ADEQUATE_REAL_TRAIN real samples: 100% real consented data (0 synthetic).
    - Partial real data: dynamically fill the remaining gap with real-calibrated
      synthetic matches while giving real frames 2x weight.
    - 0 real samples: full synthetic suite calibrated to prod logs or defaults.
    """
    if real_train_count <= 0:
        return "synthetic", MAX_SYNTH_MATCHES, 1
    if real_train_count >= ADEQUATE_REAL_TRAIN:
        return "real-only", 0, 1
    gap_fraction = 1.0 - (real_train_count / ADEQUATE_REAL_TRAIN)
    synth_matches = max(6, round(MAX_SYNTH_MATCHES * gap_fraction))
    return "hybrid", synth_matches, 2


def extract_real_records_from_match(match: object) -> list[RealRecord]:
    """Extract exact late-input prediction records from a verified TrainingDataset Match."""
    records: list[RealRecord] = []
    for window in match.windows:  # type: ignore[attr-defined]
        remote_slots = sorted(slot for slot, _, _ in window.seats if slot != window.receiver)
        if not remote_slots:
            continue
        last_known: dict[int, tuple[int, int, int, int, int, int]] = {}
        prev_known: dict[int, tuple[int, int, int, int, int, int]] = {}
        for idx, frame in enumerate(window.frames):
            for feed in frame.feeds:
                s = feed.slot
                if s in last_known:
                    prev_known[s] = last_known[s]
                inp = feed.input
                last_known[s] = (feed.tag, inp.buttons, inp.lx, inp.ly, inp.cx, inp.cy)
            if idx < window.warmup:
                continue
            tag = frame.applied_tag
            for slot_i, slot in enumerate(remote_slots):
                if slot not in last_known or slot not in prev_known or slot_i >= len(frame.inputs):
                    continue
                lk = last_known[slot]
                pk = prev_known[slot]
                age = tag - lk[0]
                gap = lk[0] - pk[0]
                if age < 1 or age > 8 or gap < 1 or gap > 8:
                    continue
                act = frame.inputs[slot_i]
                records.append(
                    (
                        age,
                        gap,
                        lk[1],
                        lk[2],
                        lk[3],
                        lk[4],
                        lk[5],
                        pk[1],
                        pk[2],
                        pk[3],
                        pk[4],
                        pk[5],
                        act.buttons,
                        act.lx,
                        act.ly,
                        act.cx,
                        act.cy,
                    )
                )
    return records


def split_matches_by_contributor(
    match_records: list[tuple[frozenset[str], list[RealRecord]]],
) -> tuple[list[RealRecord], list[RealRecord]]:
    """Split consented matches into disjoint-contributor train and held-out sets (~80/20)."""
    if len(match_records) < 2:
        all_recs = [rec for _, recs in match_records for rec in recs]
        return all_recs, []

    total = sum(len(recs) for _, recs in match_records)
    target_test = max(1, total // 5)
    test_contributors: set[str] = set()
    test_records: list[RealRecord] = []
    train_records: list[RealRecord] = []

    # Deterministic order: smallest matches first for held-out so contributor overlap stays minimal.
    for contributors, recs in sorted(match_records, key=lambda item: len(item[1])):
        if len(test_records) < target_test and not contributors.intersection(test_contributors):
            test_contributors.update(contributors)
            test_records.extend(recs)
        elif contributors.isdisjoint(test_contributors):
            train_records.extend(recs)
        else:
            # Contributor already in held-out; keep in held-out to prevent leakage.
            test_records.extend(recs)

    if not train_records:
        # Every match shared a contributor; use all for training and rely on synthetic held-out.
        return test_records, []
    return train_records, test_records


def profile_from_real_records(records: list[RealRecord], *, matches_sampled: int) -> ProdProfile:
    """Calibrate ProdProfile directly from exact consented human input frames."""
    base = ProdProfile(source="consented-training-store", matches_sampled=matches_sampled)
    if len(records) < 50:
        return base

    depth_counts = [0] * 6
    gap_counts = [0] * 4
    btn_changes = 0
    stick_changes = 0
    snaps = 0
    ramps = 0
    holds = 0
    cstick_active = 0
    idle = 0

    for rec in records:
        age, gap = rec[0], rec[1]
        l_btn, l_lx, l_ly, l_cx, l_cy = rec[2], rec[3], rec[4], rec[5], rec[6]
        p_lx, p_ly = rec[8], rec[9]
        a_btn, a_lx, a_ly, a_cx, a_cy = rec[12], rec[13], rec[14], rec[15], rec[16]

        depth_counts[max(0, min(5, age - 1))] += 1
        gap_counts[max(0, min(3, gap - 1))] += 1
        if a_btn != l_btn:
            btn_changes += 1
        if a_cx != 0 or a_cy != 0 or l_cx != 0 or l_cy != 0:
            cstick_active += 1
        if a_btn == 0 and a_lx == 0 and a_ly == 0 and a_cx == 0 and a_cy == 0:
            idle += 1
        if a_lx != l_lx or a_ly != l_ly:
            stick_changes += 1
            if a_lx == 0 and a_ly == 0 and max(abs(l_lx), abs(l_ly)) >= 30:
                snaps += 1
            elif (l_lx - p_lx) != 0 or (l_ly - p_ly) != 0:
                ramps += 1
        elif l_lx != 0 or l_ly != 0:
            holds += 1

    n = len(records)
    prior_d = [w * 20.0 for w in base.depth_weights]
    d_sum = sum(depth_counts[i] + prior_d[i] for i in range(6))
    depth_weights = tuple(round((depth_counts[i] + prior_d[i]) / d_sum, 4) for i in range(6))

    prior_g = [w * 20.0 for w in base.gap_weights]
    g_sum = sum(gap_counts[i] + prior_g[i] for i in range(4))
    gap_weights = tuple(round((gap_counts[i] + prior_g[i]) / g_sum, 4) for i in range(4))

    denom = max(1, stick_changes + holds)
    return ProdProfile(
        source="consented-training-store",
        matches_sampled=matches_sampled,
        mispredictions_sampled=n,
        depth_weights=depth_weights,  # type: ignore[arg-type]
        gap_weights=gap_weights,  # type: ignore[arg-type]
        button_change_rate=round(max(0.05, min(0.60, btn_changes / n)), 4),
        stick_snap_center_rate=round(max(0.10, min(0.60, snaps / denom)), 4),
        stick_ramp_rate=round(max(0.10, min(0.50, ramps / denom)), 4),
        stick_hold_after_move_rate=round(max(0.10, min(0.60, holds / denom)), 4),
        cstick_activity_rate=round(max(0.03, min(0.40, cstick_active / n)), 4),
        idle_fraction=round(max(0.05, min(0.50, idle / n)), 4),
        mean_button_hold=base.mean_button_hold,
    )


def _training_store_env_configured() -> bool:
    return bool(
        os.environ.get("CF_ACCOUNT_ID")
        and os.environ.get("D1_DATABASE_ID")
        and os.environ.get("D1_API_TOKEN")
        and os.environ.get("TRAINING_R2_BUCKET")
    )


def load_consented_training_store(max_matches: int) -> tuple[list[RealRecord], list[RealRecord], int]:
    """Load consented OwnerTrace + TimingTrace records from D1 + private R2 via TrainingDataset."""
    import asyncio

    server_dir = REPO_ROOT / "server"
    if str(server_dir) not in sys.path:
        sys.path.insert(0, str(server_dir))

    from src import db
    from src.dbbackend import backend_from_env
    from src.training_dataset import TrainingDataset
    from src.training_store import configured_store

    async def _collect() -> list[tuple[frozenset[str], list[RealRecord]]]:
        store = configured_store()
        if store is None:
            return []
        backend = backend_from_env()
        await db.init_db(backend=backend)
        collected: list[tuple[frozenset[str], list[RealRecord]]] = []
        try:
            dataset = TrainingDataset(store)
            async for match in dataset.matches():
                recs = extract_real_records_from_match(match)
                if recs:
                    collected.append((match.contributors, recs))
                if len(collected) >= max_matches:
                    break
        finally:
            await db.close_db()
        return collected

    match_records = asyncio.run(_collect())
    if not match_records:
        return [], [], 0
    train_recs, test_recs = split_matches_by_contributor(match_records)
    return train_recs, test_recs, len(match_records)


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
        files = sorted(logs_dir.rglob("*"))
        sampled = 0
        for path in files:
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
        listing = _fetch_json(
            base_url,
            api_key,
            f"/admin/api/session-logs?mode=rollback&limit={max_matches}",
            insecure=insecure,
        )
        entries = (
            listing.get("entries", []) if isinstance(listing, dict) else (listing if isinstance(listing, list) else [])
        )
        lines = []
        sampled = 0
        for item in entries[:max_matches]:
            log_id = item.get("id") if isinstance(item, dict) else None
            if log_id is None:
                continue
            exported = _fetch_text(
                base_url,
                api_key,
                f"/admin/api/session-logs/{log_id}/export?format=jsonl",
                insecure=insecure,
            )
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


NATIVE_TRAINER_C = r"""
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define EMSCRIPTEN_KEEPALIVE

typedef struct {
    int buttons, lx, ly, cx, cy, present, frame;
} kn_input_t;

#include "kn_prediction_policy.h"
#include "kn_neural_prediction.h"
#include "kn_cost_prediction.h"

static inline int kn_neural_words_same(const int *a, const int *b) {
    return a[0] == b[0] && a[1] == b[1] && a[2] == b[2] && a[3] == b[3] && a[4] == b[4];
}

static inline void kn_neural_extract_features(int age, int gap, const int *last, const int *previous,
                                              const int *prediction, int16_t features[24]) {
    memset(features, 0, sizeof(int16_t) * 24);
    features[0] = (int16_t)(kn_neural_bound(age, 0, 8) * 8);
    features[1] = (int16_t)(kn_neural_bound(gap, 0, 8) * 8);
    features[2] = last[0] != 0 ? 64 : 0;
    features[3] = last[0] == previous[0] ? 64 : 0;
    for (int i = 0; i < 4; ++i) {
        features[4 + i] = (int16_t)kn_neural_bound(last[i + 1], -64, 64);
        features[8 + i] = (int16_t)kn_neural_bound(last[i + 1] - previous[i + 1], -64, 64);
        features[12 + i] = (int16_t)kn_neural_bound(prediction[i + 1] - last[i + 1], -64, 64);
        features[16 + i] = features[4 + i] < 0 ? (int16_t)(-features[4 + i]) : features[4 + i];
    }
    features[20] = (int16_t)kn_neural_bound(
        kn_policy_magnitude(last[1], last[2]) - kn_policy_magnitude(previous[1], previous[2]), -64, 64);
    features[21] = (int16_t)kn_neural_bound(
        kn_policy_magnitude(last[3], last[4]) - kn_policy_magnitude(previous[3], previous[4]), -64, 64);
}

/* ── Deterministic PRNG (xorshift64*) ─────────────────────────────────── */
typedef struct { uint64_t s; } rng_t;

static uint64_t rng_next(rng_t *r) {
    uint64_t x = r->s;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    r->s = x;
    return x * 2685821657736338717ULL;
}

static double rng_f(rng_t *r) {
    return (double)(rng_next(r) >> 11) * (1.0 / 9007199254740992.0);
}

static int rng_int(rng_t *r, int lo, int hi) {
    if (hi <= lo) return lo;
    return lo + (int)(rng_next(r) % (uint64_t)(hi - lo + 1));
}

static int clamp_stick(int v) {
    return v < -83 ? -83 : v > 83 ? 83 : v;
}

/* ── Prod calibration parameters ──────────────────────────────────────── */
typedef struct {
    double depth_cdf[6];
    double gap_cdf[4];
    double button_change_rate;
    double stick_snap_center_rate;
    double stick_ramp_rate;
    double stick_hold_after_move_rate;
    double cstick_activity_rate;
    double idle_fraction;
    double mean_button_hold;
} profile_t;

static int sample_cdf(rng_t *r, const double *cdf, int n) {
    double u = rng_f(r);
    for (int i = 0; i < n; ++i) {
        if (u <= cdf[i]) return i + 1;
    }
    return n;
}

/* ── Synthetic Smash 64 / Remix trace generator ───────────────────────── */
enum {
    REGIME_MIXED = 0,
    REGIME_RAMPS = 1,
    REGIME_TAPS = 2,
    REGIME_ADVERSARIAL = 3,
    REGIME_HELD = 4
};

static void generate_trace(uint64_t seed, int regime, const profile_t *prof,
                           kn_input_t *frames, int *arrival_age, int *arrival_gap, int n_frames) {
    rng_t r = { seed ^ 0x9e3779b97f4a7c15ULL };
    int btn = 0, btn_timer = 0;
    int lx = 0, ly = 0, cx = 0, cy = 0;
    int stick_mode = 0; /* 0=idle, 1=hold, 2=ramp, 3=snap-release */
    int stick_timer = 0;
    int vx = 0, vy = 0;
    int c_timer = 0, c_hold = 0;

    static const int btn_masks[] = { 0x0001, 0x0002, 0x0004, 0x0008, 0x0010, 0x0020, 0x0003, 0x0005 };

    for (int f = 0; f < n_frames; ++f) {
        arrival_age[f] = sample_cdf(&r, prof->depth_cdf, 6);
        arrival_gap[f] = sample_cdf(&r, prof->gap_cdf, 4);

        if (regime == REGIME_ADVERSARIAL) {
            /* Deliberately erratic direction-flipping stick + random buttons
             * to test that the online self-healing guard prevents regressions. */
            if (f % 2 == 0) {
                lx = clamp_stick(lx + rng_int(&r, -25, 25));
                ly = clamp_stick(ly + rng_int(&r, -25, 25));
            } else {
                lx = clamp_stick(-lx / 2 + rng_int(&r, -10, 10));
                ly = clamp_stick(-ly / 2 + rng_int(&r, -10, 10));
            }
            if (rng_f(&r) < 0.35) btn ^= btn_masks[rng_int(&r, 0, 7)];
            cx = (rng_f(&r) < 0.2) ? rng_int(&r, -80, 80) : 0;
            cy = (rng_f(&r) < 0.2) ? rng_int(&r, -80, 80) : 0;
            frames[f] = (kn_input_t){ btn, lx, ly, cx, cy, 1, f };
            continue;
        }

        if (regime == REGIME_HELD) {
            /* Held dashes, tilts, shields, and neutral pauses */
            if (btn_timer <= 0) {
                btn = (rng_f(&r) < 0.4) ? btn_masks[rng_int(&r, 0, 7)] : 0;
                btn_timer = rng_int(&r, 12, 40);
            }
            btn_timer--;
            if (stick_timer <= 0) {
                int mag = (rng_f(&r) < 0.5) ? 80 : (rng_f(&r) < 0.5 ? 45 : 0);
                lx = rng_int(&r, -1, 1) * mag;
                ly = rng_int(&r, -1, 1) * mag;
                stick_timer = rng_int(&r, 15, 45);
            }
            stick_timer--;
            frames[f] = (kn_input_t){ btn, lx, ly, 0, 0, 1, f };
            continue;
        }

        /* Button state machine */
        if (btn_timer <= 0) {
            double flip_p = (regime == REGIME_TAPS) ? 0.35 : prof->button_change_rate;
            if (btn != 0) {
                /* Release after hold/tap */
                btn = 0;
                btn_timer = rng_int(&r, 2, (regime == REGIME_TAPS) ? 6 : 16);
            } else if (rng_f(&r) < flip_p) {
                btn = btn_masks[rng_int(&r, 0, 7)];
                if (regime == REGIME_TAPS || rng_f(&r) < 0.55) {
                    /* Short-hop / fast aerial tap (1-3 frames) */
                    btn_timer = rng_int(&r, 1, 3);
                } else {
                    int max_h = (int)(prof->mean_button_hold * 2.0);
                    if (max_h < 5) max_h = 5;
                    btn_timer = rng_int(&r, 4, max_h);
                }
            } else {
                btn_timer = rng_int(&r, 2, 10);
            }
        }
        btn_timer--;

        /* Main stick state machine */
        if (stick_timer <= 0) {
            double u = rng_f(&r);
            if (regime == REGIME_RAMPS) {
                if (u < 0.72) {
                    stick_mode = 2;
                    vx = rng_int(&r, -14, 14);
                    vy = rng_int(&r, -14, 14);
                    if (vx == 0 && vy == 0) vx = 8;
                    stick_timer = rng_int(&r, 6, 18);
                } else if (u < 0.88) {
                    stick_mode = 1;
                    stick_timer = rng_int(&r, 4, 12);
                } else {
                    stick_mode = 0;
                    lx = 0; ly = 0;
                    stick_timer = rng_int(&r, 3, 8);
                }
            } else {
                if (u < prof->idle_fraction) {
                    stick_mode = 0;
                    lx = 0; ly = 0;
                    stick_timer = rng_int(&r, 4, 22);
                } else if (u < prof->idle_fraction + prof->stick_snap_center_rate * (1.0 - prof->idle_fraction)) {
                    /* Dash/tilt impulse followed by snap-back to neutral */
                    int dir_x = rng_int(&r, -1, 1);
                    int dir_y = rng_int(&r, -1, 1);
                    if (dir_x == 0 && dir_y == 0) dir_x = (rng_next(&r) & 1) ? 1 : -1;
                    int mag = (rng_f(&r) < 0.65) ? 80 : rng_int(&r, 38, 64);
                    lx = dir_x * mag;
                    ly = dir_y * mag;
                    stick_mode = 3;
                    stick_timer = rng_int(&r, 1, 3);
                } else if (u < prof->idle_fraction + (prof->stick_snap_center_rate + prof->stick_ramp_rate) * (1.0 - prof->idle_fraction)) {
                    /* Smooth analog ramp */
                    stick_mode = 2;
                    vx = rng_int(&r, -12, 12);
                    vy = rng_int(&r, -12, 12);
                    if (vx == 0 && vy == 0) vx = (rng_next(&r) & 1) ? 6 : -6;
                    stick_timer = rng_int(&r, 5, 16);
                } else {
                    /* Sustained dash/tilt hold */
                    int mag = (rng_f(&r) < 0.6) ? 80 : rng_int(&r, 35, 65);
                    lx = rng_int(&r, -1, 1) * mag;
                    ly = rng_int(&r, -1, 1) * mag;
                    stick_mode = 1;
                    stick_timer = rng_int(&r, 5, 20);
                }
            }
        }
        if (stick_mode == 2) {
            lx = clamp_stick(lx + vx);
            ly = clamp_stick(ly + vy);
        } else if (stick_mode == 3 && stick_timer == 1) {
            /* Snap back to neutral on final frame of impulse */
            lx = 0;
            ly = 0;
        }
        stick_timer--;

        /* C-stick state machine: flicks (return to 0) + occasional held C-stick */
        if (c_timer <= 0) {
            if (cx != 0 || cy != 0) {
                cx = 0; cy = 0;
                c_hold = 0;
                c_timer = rng_int(&r, 4, 24);
            } else if (rng_f(&r) < prof->cstick_activity_rate) {
                int axis = rng_int(&r, 0, 3);
                cx = (axis == 0) ? 80 : (axis == 1) ? -80 : 0;
                cy = (axis == 2) ? 80 : (axis == 3) ? -80 : 0;
                c_hold = (rng_f(&r) < 0.25) ? 1 : 0;
                c_timer = c_hold ? rng_int(&r, 5, 14) : rng_int(&r, 1, 2);
            } else {
                c_timer = rng_int(&r, 4, 16);
            }
        }
        c_timer--;

        frames[f] = (kn_input_t){ btn, lx, ly, cx, cy, 1, f };
    }
}

static kn_input_t stock_baseline(const kn_input_t *last, const kn_input_t *prev) {
    kn_input_t p = *last;
    p.lx = clamp_stick(2 * last->lx - prev->lx);
    p.ly = clamp_stick(2 * last->ly - prev->ly);
    p.cx = clamp_stick(2 * last->cx - prev->cx);
    p.cy = clamp_stick(2 * last->cy - prev->cy);
    p.buttons = last->buttons;
    return p;
}

/* ── Float MLP for training (quantized to exact kn_neural_upload[692]) ── */
typedef struct {
    double w1[KN_NEURAL_HIDDEN][KN_NEURAL_FEATURES];
    double b1[KN_NEURAL_HIDDEN];
    double w2[KN_POLICY_ACTIONS][KN_NEURAL_HIDDEN];
    double b2[KN_POLICY_ACTIONS];
} mlp_t;

typedef struct {
    int16_t feat[KN_NEURAL_FEATURES];
    uint32_t match_mask; /* bit a = 1 if policy action a matches actual exactly */
    int cost;
} sample_t;

static void quantize_and_upload(const mlp_t *m, int32_t *out_words) {
    int idx = 0;
    /* Exact integer mapping for kn_neural_predict:
     *   features[j] = 64 * x[j]
     *   hidden[h]   = clamp((hidden_bias[h] + sum(features[j] * w1_q[h][j]) + 128) / 256, 0, 512)
     * With s1 = 1024: (64 * 1024) / 256 = 256, so float h_act in [0, 2] maps exactly to hidden in [0, 512].
     * With s2 = 16:   256 * 16 = 4096 per logit unit, so KN_NEURAL_SCORE_MARGIN (1311) ~= 0.32 logit margin. */
    const double s1 = 1024.0;
    const double s2 = 16.0;
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        for (int j = 0; j < KN_NEURAL_FEATURES; ++j) {
            long v = llround(m->w1[h][j] * s1);
            if (v < -30000) v = -30000;
            if (v > 30000) v = 30000;
            out_words[idx++] = (int32_t)v;
        }
    }
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        long v = llround(m->b1[h] * s1 * 64.0);
        if (v < -(1 << 19)) v = -(1 << 19);
        if (v > (1 << 19)) v = (1 << 19);
        out_words[idx++] = (int32_t)v;
    }
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
            long v = llround(m->w2[a][h] * s2);
            if (v < -30000) v = -30000;
            if (v > 30000) v = 30000;
            out_words[idx++] = (int32_t)v;
        }
    }
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        long v = llround(m->b2[a] * s2 * 256.0);
        if (v < -(1 << 19)) v = -(1 << 19);
        if (v > (1 << 19)) v = (1 << 19);
        out_words[idx++] = (int32_t)v;
    }
}

typedef struct {
    long rollbacks;
    long replay_steps;
    long predictions;
    long exact_matches;
} eval_metrics_t;

/* Exact evaluation using the real C runtime headers.
 * mode: 0 = stock, 1 = neural (no guard), 2 = neural + self-healing guard + cost specialist */
static eval_metrics_t eval_schedule(const kn_input_t *frames, const int *arrival_age,
                                    const int *arrival_gap, int n_frames, int mode) {
    eval_metrics_t out = {0, 0, 0, 0};
    kn_cost_history ch = {0};

    for (int f = 16; f < n_frames; ++f) {
        int age = arrival_age[f];
        int gap = arrival_gap[f];
        int last_f = f - age;
        int prev_f = last_f - gap;
        if (prev_f < 0) continue;

        const kn_input_t *last = &frames[last_f];
        const kn_input_t *prev = &frames[prev_f];
        const kn_input_t *old = (prev_f - gap >= 0) ? &frames[prev_f - gap] : NULL;
        const kn_input_t *actual = &frames[f];

        kn_input_t pred = stock_baseline(last, prev);
        if (mode >= 1 && kn_neural_enabled) {
            const int recent[5] = {last->buttons, last->lx, last->ly, last->cx, last->cy};
            const int earlier[5] = {prev->buttons, prev->lx, prev->ly, prev->cx, prev->cy};
            int chosen[5] = {pred.buttons, pred.lx, pred.ly, pred.cx, pred.cy};
            kn_neural_predict(age, gap, recent, earlier, chosen);
            pred.buttons = chosen[0];
            pred.lx = chosen[1];
            pred.ly = chosen[2];
            pred.cx = chosen[3];
            pred.cy = chosen[4];
            if (mode == 2) {
                kn_cost_predict(&ch, f, last, prev, old, &pred);
            }
        }

        int cost = age < 1 ? 1 : age > 7 ? 7 : age;
        if (mode == 2 && kn_neural_enabled) {
            kn_cost_observe(&ch, f, cost, actual);
        }

        out.predictions++;
        if (kn_cost_same(&pred, actual)) {
            out.exact_matches++;
        } else {
            out.rollbacks++;
            out.replay_steps += cost;
        }
    }
    return out;
}

static void add_metrics(eval_metrics_t *dst, eval_metrics_t src) {
    dst->rollbacks += src.rollbacks;
    dst->replay_steps += src.replay_steps;
    dst->predictions += src.predictions;
    dst->exact_matches += src.exact_matches;
}

typedef struct {
    int32_t age, gap;
    int32_t last[5];
    int32_t prev[5];
    int32_t actual[5];
} real_record_t;

static void add_sample_from_inputs(sample_t **samples, size_t *n_samples, size_t *cap,
                                   int age, int gap, const int *recent, const int *earlier,
                                   const int *act_w, int weight_mult) {
    kn_input_t l_in = {recent[0], recent[1], recent[2], recent[3], recent[4], 1, 0};
    kn_input_t p_in = {earlier[0], earlier[1], earlier[2], earlier[3], earlier[4], 1, 0};
    kn_input_t base = stock_baseline(&l_in, &p_in);
    const int base_w[5] = {base.buttons, base.lx, base.ly, base.cx, base.cy};

    uint32_t mask = 0;
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        int cand[5];
        kn_policy_apply(a, recent, base_w, cand);
        if (a != 0 && (recent[3] || recent[4]) && recent[3] == earlier[3] &&
            recent[4] == earlier[4] && !cand[3] && !cand[4]) {
            memcpy(cand, base_w, sizeof(cand));
        }
        if (kn_neural_words_same(cand, act_w)) {
            mask |= (1U << a);
        }
    }
    if (mask == 0 || mask == 0xFFFFFFFFU) return;

    if (*n_samples >= *cap) {
        *cap = (*cap == 0) ? 4096 : (*cap * 2);
        *samples = (sample_t *)realloc(*samples, (*cap) * sizeof(sample_t));
    }
    int16_t feat24[24];
    kn_neural_extract_features(age, gap, recent, earlier, base_w, feat24);
    memcpy((*samples)[*n_samples].feat, feat24, sizeof(int16_t) * KN_NEURAL_FEATURES);
    (*samples)[*n_samples].match_mask = mask;
    int cost = age < 1 ? 1 : age > 7 ? 7 : age;
    (*samples)[*n_samples].cost = cost * (weight_mult > 0 ? weight_mult : 1);
    (*n_samples)++;
}

static eval_metrics_t eval_real_records(const real_record_t *recs, size_t n_recs, int enable_neural) {
    eval_metrics_t out = {0, 0, 0, 0};
    for (size_t i = 0; i < n_recs; ++i) {
        const real_record_t *r = &recs[i];
        kn_input_t l_in = {r->last[0], r->last[1], r->last[2], r->last[3], r->last[4], 1, 0};
        kn_input_t p_in = {r->prev[0], r->prev[1], r->prev[2], r->prev[3], r->prev[4], 1, 0};
        kn_input_t pred = stock_baseline(&l_in, &p_in);
        if (enable_neural && kn_neural_enabled) {
            int chosen[5] = {pred.buttons, pred.lx, pred.ly, pred.cx, pred.cy};
            kn_neural_predict(r->age, r->gap, r->last, r->prev, chosen);
            pred.buttons = chosen[0];
            pred.lx = chosen[1];
            pred.ly = chosen[2];
            pred.cx = chosen[3];
            pred.cy = chosen[4];
        }
        int cost = r->age < 1 ? 1 : r->age > 7 ? 7 : r->age;
        out.predictions++;
        if (pred.buttons == r->actual[0] && pred.lx == r->actual[1] && pred.ly == r->actual[2] &&
            pred.cx == r->actual[3] && pred.cy == r->actual[4]) {
            out.exact_matches++;
        } else {
            out.rollbacks++;
            out.replay_steps += cost;
        }
    }
    return out;
}

static real_record_t *load_real_bin(const char *path, size_t *out_count) {
    *out_count = 0;
    if (!path || !path[0] || strcmp(path, "-") == 0) return NULL;
    FILE *fp = fopen(path, "rb");
    if (!fp) return NULL;
    fseek(fp, 0, SEEK_END);
    long sz = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    if (sz <= 0 || (size_t)sz < sizeof(real_record_t)) { fclose(fp); return NULL; }
    size_t count = (size_t)sz / sizeof(real_record_t);
    real_record_t *buf = (real_record_t *)malloc(count * sizeof(real_record_t));
    *out_count = fread(buf, sizeof(real_record_t), count, fp);
    fclose(fp);
    return buf;
}

int main(int argc, char **argv) {
    if (argc < 16) {
        fprintf(stderr, "usage: trainer d1..d6 g1..g4 btn snap ramp hold cstick idle bhold [n_synth real_w train_bin test_bin]\n");
        return 2;
    }
    profile_t prof;
    double acc = 0.0;
    for (int i = 0; i < 6; ++i) { acc += atof(argv[1 + i]); prof.depth_cdf[i] = acc; }
    for (int i = 0; i < 6; ++i) prof.depth_cdf[i] /= acc;
    acc = 0.0;
    for (int i = 0; i < 4; ++i) { acc += atof(argv[7 + i]); prof.gap_cdf[i] = acc; }
    for (int i = 0; i < 4; ++i) prof.gap_cdf[i] /= acc;
    prof.button_change_rate = atof(argv[11]);
    prof.stick_snap_center_rate = atof(argv[12]);
    prof.stick_ramp_rate = atof(argv[13]);
    prof.stick_hold_after_move_rate = atof(argv[14]);
    prof.cstick_activity_rate = atof(argv[15]);
    prof.idle_fraction = (argc > 16) ? atof(argv[16]) : 0.18;
    prof.mean_button_hold = (argc > 17) ? atof(argv[17]) : 6.5;
    int n_train_matches = (argc > 18) ? atoi(argv[18]) : 48;
    int real_weight = (argc > 19) ? atoi(argv[19]) : 1;
    const char *real_train_path = (argc > 20) ? argv[20] : "-";
    const char *real_test_path = (argc > 21) ? argv[21] : "-";

    const int n_frames = 2400;
    kn_input_t *frames = (kn_input_t *)calloc((size_t)n_frames, sizeof(kn_input_t));
    int *ages = (int *)calloc((size_t)n_frames, sizeof(int));
    int *gaps = (int *)calloc((size_t)n_frames, sizeof(int));

    size_t cap = 65536;
    sample_t *samples = (sample_t *)calloc(cap, sizeof(sample_t));
    size_t n_samples = 0;

    /* 1. Load real consented training records (if any) */
    size_t n_real_train = 0, n_real_test = 0;
    real_record_t *real_train = load_real_bin(real_train_path, &n_real_train);
    real_record_t *real_test = load_real_bin(real_test_path, &n_real_test);
    size_t real_samples_added = 0;
    for (size_t i = 0; i < n_real_train; ++i) {
        size_t before = n_samples;
        add_sample_from_inputs(&samples, &n_samples, &cap,
                               real_train[i].age, real_train[i].gap,
                               real_train[i].last, real_train[i].prev,
                               real_train[i].actual, real_weight);
        if (n_samples > before) real_samples_added++;
    }

    /* 2. Fill remaining gap with prod/real-calibrated synthetic matches */
    size_t synth_samples_added = 0;
    for (int m = 0; m < n_train_matches; ++m) {
        int rmod = m % 8;
        int regime = (rmod == 5) ? REGIME_RAMPS : (rmod == 6) ? REGIME_TAPS : (rmod == 7) ? REGIME_HELD : REGIME_MIXED;
        generate_trace(10001ULL + (uint64_t)m * 97ULL, regime, &prof, frames, ages, gaps, n_frames);
        for (int f = 16; f < n_frames; ++f) {
            int age = ages[f], gap = gaps[f];
            int last_f = f - age, prev_f = last_f - gap;
            if (prev_f < 0) continue;
            const kn_input_t *last = &frames[last_f];
            const kn_input_t *prev = &frames[prev_f];
            const kn_input_t *actual = &frames[f];
            const int recent[5] = {last->buttons, last->lx, last->ly, last->cx, last->cy};
            const int earlier[5] = {prev->buttons, prev->lx, prev->ly, prev->cx, prev->cy};
            const int act_w[5] = {actual->buttons, actual->lx, actual->ly, actual->cx, actual->cy};
            size_t before = n_samples;
            add_sample_from_inputs(&samples, &n_samples, &cap, age, gap, recent, earlier, act_w, 1);
            if (n_samples > before) synth_samples_added++;
        }
    }

    /* Initialize MLP */
    mlp_t net;
    memset(&net, 0, sizeof(net));
    rng_t init_rng = { 0x51a5464ULL };
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
        for (int j = 0; j < KN_NEURAL_FEATURES; ++j) {
            net.w1[h][j] = (rng_f(&init_rng) - 0.5) * 0.6;
        }
        net.b1[h] = 0.05;
    }
    for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
        for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
            net.w2[a][h] = (rng_f(&init_rng) - 0.5) * 0.3;
        }
        net.b2[a] = (a == 0) ? 0.25 : 0.0;
    }

    /* Adam state */
    static mlp_t m1, v1, grad;
    memset(&m1, 0, sizeof(m1));
    memset(&v1, 0, sizeof(v1));

    const int epochs = 22;
    const int batch_size = 256;
    const double lr0 = 0.025;
    const double wd = 1e-4;
    const double beta1 = 0.9, beta2 = 0.999, eps = 1e-8;
    int step = 0;

    for (int ep = 0; ep < epochs; ++ep) {
        double lr = lr0 * (0.5 * (1.0 + cos(3.141592653589793 * (double)ep / (double)epochs)));
        /* Fisher-Yates partial shuffle per epoch */
        for (size_t i = n_samples - 1; i > 0; --i) {
            size_t j = (size_t)(rng_next(&init_rng) % (i + 1));
            sample_t tmp = samples[i];
            samples[i] = samples[j];
            samples[j] = tmp;
        }

        for (size_t start = 0; start < n_samples; start += (size_t)batch_size) {
            size_t end = start + (size_t)batch_size;
            if (end > n_samples) end = n_samples;
            double inv_b = 1.0 / (double)(end - start);
            memset(&grad, 0, sizeof(grad));

            for (size_t i = start; i < end; ++i) {
                const sample_t *s = &samples[i];
                double x[KN_NEURAL_FEATURES];
                for (int j = 0; j < KN_NEURAL_FEATURES; ++j) x[j] = (double)s->feat[j] / 64.0;

                double h_pre[KN_NEURAL_HIDDEN], h_act[KN_NEURAL_HIDDEN];
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    double z = net.b1[h];
                    for (int j = 0; j < KN_NEURAL_FEATURES; ++j) z += net.w1[h][j] * x[j];
                    h_pre[h] = z;
                    /* Matches integer (activation + 128)/256 clamped to [0, 512] -> [0, 2.0] */
                    h_act[h] = z < 0.0 ? 0.0 : (z > 2.0 ? 2.0 : z);
                }

                double logits[KN_POLICY_ACTIONS];
                double max_l = -1e30;
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
                    double z = net.b2[a];
                    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) z += net.w2[a][h] * h_act[h];
                    logits[a] = z;
                    if (z > max_l) max_l = z;
                }

                /* Target distribution over all winning actions (with slight baseline preference
                 * when baseline itself wins so we only override when genuinely better). */
                double target[KN_POLICY_ACTIONS];
                double t_sum = 0.0;
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
                    if (s->match_mask & (1U << a)) {
                        double w = (a == 0) ? 1.35 : 1.0;
                        target[a] = w;
                        t_sum += w;
                    } else {
                        target[a] = 0.0;
                    }
                }
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) target[a] /= t_sum;

                double probs[KN_POLICY_ACTIONS];
                double p_sum = 0.0;
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
                    probs[a] = exp(logits[a] - max_l);
                    p_sum += probs[a];
                }
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) probs[a] /= p_sum;

                double sample_w = (double)s->cost * inv_b;
                double d_h[KN_NEURAL_HIDDEN] = {0};
                for (int a = 0; a < KN_POLICY_ACTIONS; ++a) {
                    double dl = (probs[a] - target[a]) * sample_w;
                    grad.b2[a] += dl;
                    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                        grad.w2[a][h] += dl * h_act[h];
                        d_h[h] += dl * net.w2[a][h];
                    }
                }
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    if (h_pre[h] <= 0.0 || h_pre[h] >= 2.0) continue;
                    double dz = d_h[h];
                    grad.b1[h] += dz;
                    for (int j = 0; j < KN_NEURAL_FEATURES; ++j) {
                        grad.w1[h][j] += dz * x[j];
                    }
                }
            }

            step++;
            double bc1 = 1.0 - pow(beta1, step);
            double bc2 = 1.0 - pow(beta2, step);
            double *p_w = &net.w1[0][0];
            double *p_g = &grad.w1[0][0];
            double *p_m = &m1.w1[0][0];
            double *p_v = &v1.w1[0][0];
            size_t n_params = sizeof(mlp_t) / sizeof(double);
            for (size_t k = 0; k < n_params; ++k) {
                double g = p_g[k] + wd * p_w[k];
                p_m[k] = beta1 * p_m[k] + (1.0 - beta1) * g;
                p_v[k] = beta2 * p_v[k] + (1.0 - beta2) * g * g;
                double mh = p_m[k] / bc1;
                double vh = p_v[k] / bc2;
                p_w[k] -= lr * mh / (sqrt(vh) + eps);
            }
        }
    }

    int32_t words[KN_NEURAL_WORDS];
    quantize_and_upload(&net, words);
    memcpy(kn_neural_predictor_buffer(), words, sizeof(words));
    if (kn_configure_neural_predictor(KN_NEURAL_WORDS) != 1) {
        fprintf(stderr, "FATAL: quantized weights rejected by kn_configure_neural_predictor\n");
        return 1;
    }

    /* Held-out evaluation on disjoint seeds (mixed, ramps, taps, adversarial) */
    eval_metrics_t stock_ho = {0}, neural_ho = {0}, full_ho = {0};
    eval_metrics_t stock_ramp = {0}, full_ramp = {0};
    eval_metrics_t stock_adv = {0}, neural_adv = {0}, full_adv = {0};

    for (int m = 0; m < 24; ++m) {
        int regime = (m % 6 == 4) ? REGIME_RAMPS : (m % 6 == 5) ? REGIME_TAPS : REGIME_MIXED;
        generate_trace(90001ULL + (uint64_t)m * 131ULL, regime, &prof, frames, ages, gaps, n_frames);
        add_metrics(&stock_ho, eval_schedule(frames, ages, gaps, n_frames, 0));
        add_metrics(&neural_ho, eval_schedule(frames, ages, gaps, n_frames, 1));
        add_metrics(&full_ho, eval_schedule(frames, ages, gaps, n_frames, 2));
        if (regime == REGIME_RAMPS) {
            add_metrics(&stock_ramp, eval_schedule(frames, ages, gaps, n_frames, 0));
            add_metrics(&full_ramp, eval_schedule(frames, ages, gaps, n_frames, 2));
        }
    }
    for (int m = 0; m < 8; ++m) {
        generate_trace(77001ULL + (uint64_t)m * 193ULL, REGIME_ADVERSARIAL, &prof, frames, ages, gaps, n_frames);
        add_metrics(&stock_adv, eval_schedule(frames, ages, gaps, n_frames, 0));
        add_metrics(&neural_adv, eval_schedule(frames, ages, gaps, n_frames, 1));
        add_metrics(&full_adv, eval_schedule(frames, ages, gaps, n_frames, 2));
    }

    eval_metrics_t real_stock_ho = eval_real_records(real_test, n_real_test, 0);
    eval_metrics_t real_neural_ho = eval_real_records(real_test, n_real_test, 1);

    printf("{\"train_samples\":%zu,\"real_train_samples\":%zu,\"synth_train_samples\":%zu,",
           n_samples, real_samples_added, synth_samples_added);
    printf("\"real_heldout\":{\"predictions\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,"
           "\"neural_rollbacks\":%ld,\"neural_steps\":%ld},",
           real_stock_ho.predictions, real_stock_ho.rollbacks, real_stock_ho.replay_steps,
           real_neural_ho.rollbacks, real_neural_ho.replay_steps);
    printf("\"heldout\":{\"predictions\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,"
           "\"neural_rollbacks\":%ld,\"neural_steps\":%ld,"
           "\"full_rollbacks\":%ld,\"full_steps\":%ld},",
           stock_ho.predictions, stock_ho.rollbacks, stock_ho.replay_steps,
           neural_ho.rollbacks, neural_ho.replay_steps,
           full_ho.rollbacks, full_ho.replay_steps);
    printf("\"ramps\":{\"stock_rollbacks\":%ld,\"stock_steps\":%ld,\"full_rollbacks\":%ld,\"full_steps\":%ld},",
           stock_ramp.rollbacks, stock_ramp.replay_steps, full_ramp.rollbacks, full_ramp.replay_steps);
    printf("\"adversarial\":{\"stock_rollbacks\":%ld,\"stock_steps\":%ld,"
           "\"neural_rollbacks\":%ld,\"neural_steps\":%ld,"
           "\"full_rollbacks\":%ld,\"full_steps\":%ld},",
           stock_adv.rollbacks, stock_adv.replay_steps,
           neural_adv.rollbacks, neural_adv.replay_steps,
           full_adv.rollbacks, full_adv.replay_steps);
    printf("\"weights\":[");
    for (int i = 0; i < KN_NEURAL_WORDS; ++i) {
        printf("%s%d", i ? "," : "", (int)words[i]);
    }
    printf("]}\n");

    free(real_train);
    free(real_test);
    free(samples);
    free(frames);
    free(ages);
    free(gaps);
    return 0;
}
"""


def _write_real_bin(path: Path, records: list[RealRecord]) -> str:
    if not records:
        return "-"
    with path.open("wb") as fp:
        for rec in records:
            fp.write(REAL_RECORD_STRUCT.pack(*rec))
    return str(path)


def run_native_trainer(
    profile: ProdProfile,
    *,
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="kn_neural_train_") as tmp:
        tmp_path = Path(tmp)
        src = tmp_path / "trainer.c"
        exe = tmp_path / "trainer"
        src.write_text(NATIVE_TRAINER_C, encoding="utf-8")
        subprocess.run(
            ["cc", "-O3", "-std=c11", "-Wall", "-Wextra", "-I", str(ROLLBACK_SRC), str(src), "-lm", "-o", str(exe)],
            check=True,
        )
        train_bin = _write_real_bin(tmp_path / "real_train.bin", real_train or [])
        test_bin = _write_real_bin(tmp_path / "real_test.bin", real_test or [])
        args = [
            str(exe),
            *(str(w) for w in profile.depth_weights),
            *(str(w) for w in profile.gap_weights),
            str(profile.button_change_rate),
            str(profile.stick_snap_center_rate),
            str(profile.stick_ramp_rate),
            str(profile.stick_hold_after_move_rate),
            str(profile.cstick_activity_rate),
            str(profile.idle_fraction),
            str(profile.mean_button_hold),
            str(synth_matches),
            str(real_weight),
            train_bin,
            test_bin,
        ]
        res = subprocess.run(args, check=True, capture_output=True, text=True)
        return json.loads(res.stdout)


def encode_weights(weights: list[int]) -> tuple[str, str]:
    if len(weights) != NEURAL_WORDS:
        raise ValueError(f"Expected {NEURAL_WORDS} weights, got {len(weights)}")
    raw = struct.pack(f"<{NEURAL_WORDS}i", *weights)
    if len(raw) != NEURAL_BYTES:
        raise ValueError(f"Expected {NEURAL_BYTES} bytes, got {len(raw)}")
    return base64.b64encode(raw).decode("ascii"), hashlib.sha256(raw).hexdigest()


def verify_promotion_gate(result: dict) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    ho = result["heldout"]
    real_ho = result.get("real_heldout") or {}
    adv = result["adversarial"]

    if real_ho.get("predictions", 0) >= MIN_REAL_HELDOUT:
        real_rb_red = 1.0 - (real_ho["neural_rollbacks"] / max(1, real_ho["stock_rollbacks"]))
        real_step_red = 1.0 - (real_ho["neural_steps"] / max(1, real_ho["stock_steps"]))
        if real_rb_red < 0.03:
            reasons.append(f"Real held-out rollback reduction too small: {real_rb_red:.1%} (< 3.0%)")
        if real_step_red < 0.03:
            reasons.append(f"Real held-out replay-step reduction too small: {real_step_red:.1%} (< 3.0%)")
    else:
        neural_step_reduction = 1.0 - (ho["neural_steps"] / max(1, ho["stock_steps"]))
        rb_reduction = 1.0 - (ho["full_rollbacks"] / max(1, ho["stock_rollbacks"]))
        step_reduction = 1.0 - (ho["full_steps"] / max(1, ho["stock_steps"]))
        if neural_step_reduction < 0.05:
            reasons.append(f"Neural MLP alone replay-step reduction too small: {neural_step_reduction:.1%} (< 5.0%)")
        if rb_reduction < 0.10:
            reasons.append(f"Held-out rollback reduction too small: {rb_reduction:.1%} (< 10.0%)")
        if step_reduction < 0.10:
            reasons.append(f"Held-out replay-step reduction too small: {step_reduction:.1%} (< 10.0%)")

    adv_step_delta = (adv["full_steps"] - adv["stock_steps"]) / max(1, adv["stock_steps"])
    if adv_step_delta > 0.02:
        reasons.append(f"Adversarial self-healing guard regressed replay steps by {adv_step_delta:.1%} (> 2.0%)")
    return len(reasons) == 0, reasons


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.environ.get("PROD_URL"), help="Prod admin base URL")
    parser.add_argument("--key", default=os.environ.get("PROD_KEY"), help="Prod admin API key")
    parser.add_argument("--logs-dir", type=Path, default=None, help="Local directory of exported match logs")
    parser.add_argument(
        "--from-training-store",
        action="store_true",
        help="Read consented OwnerTrace + TimingTrace windows from D1 + private R2 training store",
    )
    parser.add_argument("--max-matches", type=int, default=40, help="Max prod matches to profile/load")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Output JSON artifact path")
    parser.add_argument("--verify-only", action="store_true", help="Train and verify without writing output")
    parser.add_argument(
        "--insecure",
        action="store_true",
        help="Disable TLS certificate verification (local self-signed dev servers only; never use in CI)",
    )
    args = parser.parse_args()

    real_train: list[RealRecord] = []
    real_test: list[RealRecord] = []
    real_matches = 0
    if args.from_training_store or _training_store_env_configured():
        try:
            real_train, real_test, real_matches = load_consented_training_store(args.max_matches)
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] could not load consented training store ({exc}); falling back to synthetic", file=sys.stderr)

    mode, synth_matches, real_weight = choose_training_mix(len(real_train))
    if real_train:
        profile = profile_from_real_records(real_train, matches_sampled=real_matches)
    else:
        profile = load_prod_profile(
            args.base,
            args.key,
            args.logs_dir,
            args.max_matches,
            insecure=args.insecure,
        )

    print(
        f"[mix]      mode={mode} real_matches={real_matches} real_train={len(real_train)} "
        f"real_test={len(real_test)} synth_matches={synth_matches} real_weight={real_weight}",
        file=sys.stderr,
    )
    print(
        f"[profile]  source={profile.source} matches={profile.matches_sampled} "
        f"mispredictions={profile.mispredictions_sampled}",
        file=sys.stderr,
    )

    result = run_native_trainer(
        profile,
        real_train=real_train,
        real_test=real_test,
        synth_matches=synth_matches,
        real_weight=real_weight,
    )
    ho = result["heldout"]
    real_ho = result.get("real_heldout") or {}
    ramps = result["ramps"]
    adv = result["adversarial"]

    rb_red = 1.0 - ho["full_rollbacks"] / max(1, ho["stock_rollbacks"])
    step_red = 1.0 - ho["full_steps"] / max(1, ho["stock_steps"])
    ramp_red = 1.0 - ramps["full_steps"] / max(1, ramps["stock_steps"])
    adv_delta = (adv["full_steps"] - adv["stock_steps"]) / max(1, adv["stock_steps"])

    if real_ho.get("predictions", 0) > 0:
        real_rb_red = 1.0 - real_ho["neural_rollbacks"] / max(1, real_ho["stock_rollbacks"])
        real_step_red = 1.0 - real_ho["neural_steps"] / max(1, real_ho["stock_steps"])
        print(
            f"[real-ho]  predictions={real_ho['predictions']} "
            f"rollbacks: {real_ho['stock_rollbacks']} -> {real_ho['neural_rollbacks']} ({real_rb_red:+.1%}) | "
            f"replay_steps: {real_ho['stock_steps']} -> {real_ho['neural_steps']} ({real_step_red:+.1%})",
            file=sys.stderr,
        )
    print(
        f"[held-out] predictions={ho['predictions']} "
        f"rollbacks: {ho['stock_rollbacks']} -> {ho['full_rollbacks']} ({rb_red:+.1%}) | "
        f"replay_steps: {ho['stock_steps']} -> {ho['full_steps']} ({step_red:+.1%})",
        file=sys.stderr,
    )
    print(
        f"[ramps]    replay_steps: {ramps['stock_steps']} -> {ramps['full_steps']} ({ramp_red:+.1%})",
        file=sys.stderr,
    )
    print(
        f"[adverse]  replay_steps: stock={adv['stock_steps']} unguarded_neural={adv['neural_steps']} "
        f"self_healing={adv['full_steps']} ({adv_delta:+.2%} vs stock)",
        file=sys.stderr,
    )

    passed, reasons = verify_promotion_gate(result)
    if not passed:
        for r in reasons:
            print(f"[FAIL] {r}", file=sys.stderr)
        return 1

    model_b64, sha256 = encode_weights(result["weights"])
    artifact = {
        "schema_version": 1,
        "weights_count": NEURAL_WORDS,
        "sha256": sha256,
        "model_b64": model_b64,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "training_mode": mode,
        "profile": asdict(profile),
        "verification": {
            "train_samples": result["train_samples"],
            "real_train_samples": result["real_train_samples"],
            "synth_train_samples": result["synth_train_samples"],
            "real_heldout": real_ho,
            "heldout": ho,
            "ramps": ramps,
            "adversarial": adv,
            "heldout_rollback_reduction": round(rb_red, 4),
            "heldout_replay_step_reduction": round(step_red, 4),
            "ramp_replay_step_reduction": round(ramp_red, 4),
            "adversarial_replay_step_delta": round(adv_delta, 4),
        },
    }

    if not args.verify_only:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
        print(f"[ok] wrote verified model ({sha256[:16]}...) to {args.output}", file=sys.stderr)
    else:
        print(f"[ok] verified model ({sha256[:16]}...) [verify-only]", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
