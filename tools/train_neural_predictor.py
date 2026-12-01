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


def _fetch_json(base: str, key: str, path: str, timeout: int = 15) -> dict | list | None:
    url = f"{base.rstrip('/')}{path}"
    req = urllib.request.Request(url, headers={"X-Admin-Key": key})
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, TimeoutError, ValueError):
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
        for field in ("entries", "logs", "sessions", "c_logs", "lines"):
            if field in payload:
                lines.extend(_extract_lines_from_payload(payload[field]))
        if isinstance(payload.get("log_data"), str):
            lines.extend(payload["log_data"].splitlines())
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


def load_prod_profile(
    base_url: str | None, api_key: str | None, logs_dir: Path | None, max_matches: int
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
            else:
                lines.extend(text.splitlines())
        return profile_from_lines(lines, source=f"local-logs:{logs_dir}", matches_sampled=sampled)

    if base_url and api_key:
        listing = _fetch_json(base_url, api_key, f"/admin/api/matches?limit={max_matches}")
        matches = (
            listing.get("matches", []) if isinstance(listing, dict) else (listing if isinstance(listing, list) else [])
        )
        lines = []
        sampled = 0
        for item in matches[:max_matches]:
            match_id = item.get("match_id") if isinstance(item, dict) else None
            if not match_id:
                continue
            detail = _fetch_json(base_url, api_key, f"/admin/api/matches/{match_id}/export")
            if detail is None:
                detail = _fetch_json(base_url, api_key, f"/admin/api/matches/{match_id}")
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
    REGIME_ADVERSARIAL = 3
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

int main(int argc, char **argv) {
    if (argc < 16) {
        fprintf(stderr, "usage: trainer d1..d6 g1..g4 btn snap ramp hold cstick idle bhold\n");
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

    const int n_train_matches = 48;
    const int n_frames = 2400;
    kn_input_t *frames = (kn_input_t *)calloc((size_t)n_frames, sizeof(kn_input_t));
    int *ages = (int *)calloc((size_t)n_frames, sizeof(int));
    int *gaps = (int *)calloc((size_t)n_frames, sizeof(int));

    size_t cap = (size_t)n_train_matches * (size_t)n_frames;
    sample_t *samples = (sample_t *)calloc(cap, sizeof(sample_t));
    size_t n_samples = 0;

    for (int m = 0; m < n_train_matches; ++m) {
        int regime = (m % 6 == 4) ? REGIME_RAMPS : (m % 6 == 5) ? REGIME_TAPS : REGIME_MIXED;
        generate_trace(10001ULL + (uint64_t)m * 97ULL, regime, &prof, frames, ages, gaps, n_frames);
        for (int f = 16; f < n_frames; ++f) {
            int age = ages[f], gap = gaps[f];
            int last_f = f - age, prev_f = last_f - gap;
            if (prev_f < 0) continue;
            const kn_input_t *last = &frames[last_f];
            const kn_input_t *prev = &frames[prev_f];
            const kn_input_t *actual = &frames[f];
            kn_input_t base = stock_baseline(last, prev);

            const int recent[5] = {last->buttons, last->lx, last->ly, last->cx, last->cy};
            const int earlier[5] = {prev->buttons, prev->lx, prev->ly, prev->cx, prev->cy};
            const int base_w[5] = {base.buttons, base.lx, base.ly, base.cx, base.cy};
            const int act_w[5] = {actual->buttons, actual->lx, actual->ly, actual->cx, actual->cy};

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
            /* Only informative samples where at least one action differs in outcome */
            if (mask == 0 || mask == 0xFFFFFFFFU) continue;
            int16_t feat24[24];
            kn_neural_extract_features(age, gap, recent, earlier, base_w, feat24);
            memcpy(samples[n_samples].feat, feat24, sizeof(int16_t) * KN_NEURAL_FEATURES);
            samples[n_samples].match_mask = mask;
            samples[n_samples].cost = age < 1 ? 1 : age > 7 ? 7 : age;
            n_samples++;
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

    printf("{\"train_samples\":%zu,", n_samples);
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

    free(samples);
    free(frames);
    free(ages);
    free(gaps);
    return 0;
}
"""


def run_native_trainer(profile: ProdProfile) -> dict:
    with tempfile.TemporaryDirectory(prefix="kn_neural_train_") as tmp:
        src = Path(tmp) / "trainer.c"
        exe = Path(tmp) / "trainer"
        src.write_text(NATIVE_TRAINER_C, encoding="utf-8")
        subprocess.run(
            ["cc", "-O3", "-std=c11", "-Wall", "-Wextra", "-I", str(ROLLBACK_SRC), str(src), "-lm", "-o", str(exe)],
            check=True,
        )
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
    adv = result["adversarial"]

    neural_step_reduction = 1.0 - (ho["neural_steps"] / max(1, ho["stock_steps"]))
    rb_reduction = 1.0 - (ho["full_rollbacks"] / max(1, ho["stock_rollbacks"]))
    step_reduction = 1.0 - (ho["full_steps"] / max(1, ho["stock_steps"]))
    adv_step_delta = (adv["full_steps"] - adv["stock_steps"]) / max(1, adv["stock_steps"])

    if neural_step_reduction < 0.05:
        reasons.append(f"Neural MLP alone replay-step reduction too small: {neural_step_reduction:.1%} (< 5.0%)")
    if rb_reduction < 0.10:
        reasons.append(f"Held-out rollback reduction too small: {rb_reduction:.1%} (< 10.0%)")
    if step_reduction < 0.10:
        reasons.append(f"Held-out replay-step reduction too small: {step_reduction:.1%} (< 10.0%)")
    if adv_step_delta > 0.02:
        reasons.append(f"Adversarial self-healing guard regressed replay steps by {adv_step_delta:.1%} (> 2.0%)")
    return len(reasons) == 0, reasons


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.environ.get("PROD_URL"), help="Prod admin base URL")
    parser.add_argument("--key", default=os.environ.get("PROD_KEY"), help="Prod admin API key")
    parser.add_argument("--logs-dir", type=Path, default=None, help="Local directory of exported match logs")
    parser.add_argument("--max-matches", type=int, default=40, help="Max prod matches to profile")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Output JSON artifact path")
    parser.add_argument("--verify-only", action="store_true", help="Train and verify without writing output")
    args = parser.parse_args()

    profile = load_prod_profile(args.base, args.key, args.logs_dir, args.max_matches)
    print(
        f"[profile] source={profile.source} matches={profile.matches_sampled} "
        f"mispredictions={profile.mispredictions_sampled}",
        file=sys.stderr,
    )

    result = run_native_trainer(profile)
    ho = result["heldout"]
    ramps = result["ramps"]
    adv = result["adversarial"]

    rb_red = 1.0 - ho["full_rollbacks"] / max(1, ho["stock_rollbacks"])
    step_red = 1.0 - ho["full_steps"] / max(1, ho["stock_steps"])
    ramp_red = 1.0 - ramps["full_steps"] / max(1, ramps["stock_steps"])
    adv_delta = (adv["full_steps"] - adv["stock_steps"]) / max(1, adv["stock_steps"])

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
        "profile": asdict(profile),
        "verification": {
            "train_samples": result["train_samples"],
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
