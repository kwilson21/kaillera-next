"""Standalone v2 offline neural input predictor trainer (zero server/ dependencies).

Trains the 692-word fixed-point integer MLP directly against `core/kn_neural_predictor.c`
and `core/kn_core_abi.h`, verifies deterministic replay on `core/kn_rollback.c` via
`tools/training/native_replay.py`, and writes the SHA-256 verified artifact to
`web/static/neural_predictor_model.json`.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

from tools.training.dataset import (
    MAX_SYNTH_MATCHES,
    MIN_REAL_HELDOUT,
    REAL_RECORD_STRUCT,
    JoinedReplayMatch,
    ProdProfile,
    RealRecord,
    choose_training_mix,
    load_v2_dataset_bundle,
    profile_from_real_records,
)
from tools.training.train_qualification import qualify_for_publication, verify_smoke_replay

REPO_ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = REPO_ROOT / "core"
DEFAULT_OUTPUT = REPO_ROOT / "web" / "static" / "neural_predictor_model.json"

NEURAL_WORDS = 692
NEURAL_BYTES = NEURAL_WORDS * 4

NATIVE_TRAINER_C = r"""
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "kn_core_abi.h"
#include "kn_neural_predictor.h"

static inline int32_t clamp_i32(int32_t v, int32_t lo, int32_t hi) { return v < lo ? lo : v > hi ? hi : v; }
static inline int32_t abs_i32(int32_t v) { return v < 0 ? (int32_t)(0u - (uint32_t)v) : v; }
static inline int32_t stick_mag(int32_t x, int32_t y) { int32_t ax = abs_i32(x), ay = abs_i32(y); return ax > ay ? ax : ay; }
static inline int32_t policy_axis(int a, int32_t l, int32_t b) { return a == 1 ? l : a == 2 ? 0 : a == 3 ? (l + b) / 2 : b; }
static inline int clamp83(int v) { return v < -83 ? -83 : v > 83 ? 83 : v; }
static inline bool same_in(kn_input_t a, kn_input_t b) {
    return a.buttons == b.buttons && a.lx == b.lx && a.ly == b.ly && a.cx == b.cx && a.cy == b.cy;
}
#define RL_ACTION 5

typedef struct { uint64_t s; } rng_t;
static uint64_t rng_next(rng_t *r) {
    uint64_t x = r->s;
    x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
    r->s = x;
    return x * 2685821657736338717ULL;
}
static double rng_f(rng_t *r) { return (double)(rng_next(r) >> 11) * (1.0 / 9007199254740992.0); }
static int rng_int(rng_t *r, int lo, int hi) { return hi <= lo ? lo : lo + (int)(rng_next(r) % (uint64_t)(hi - lo + 1)); }

typedef struct { double depth_cdf[6], gap_cdf[4], btn_rate, snap_rate, ramp_rate, hold_rate, cstick_rate, idle_frac, mean_hold; } profile_t;
static int sample_cdf(rng_t *r, const double *cdf, int n) {
    double u = rng_f(r);
    for (int i = 0; i < n; ++i) if (u <= cdf[i]) return i + 1;
    return n;
}
enum { REGIME_MIXED = 0, REGIME_RAMPS = 1, REGIME_TAPS = 2, REGIME_HELD = 3, REGIME_ADVERSARIAL = 4 };

static void generate_trace(uint64_t seed, int regime, const profile_t *prof, kn_input_t *frames, int *ages, int *gaps, int n_frames) {
    rng_t r = { seed ^ 0x9e3779b97f4a7c15ULL };
    int btn = 0, bt = 0, lx = 0, ly = 0, cx = 0, cy = 0, sm = 0, st = 0, vx = 0, vy = 0, ct = 0;
    static const int masks[] = { 1, 2, 4, 8, 16, 32, 3, 5 };
    for (int f = 0; f < n_frames; ++f) {
        ages[f] = sample_cdf(&r, prof->depth_cdf, 6);
        gaps[f] = sample_cdf(&r, prof->gap_cdf, 4);
        if (regime == REGIME_ADVERSARIAL) {
            if (f % 2 == 0) { lx = clamp83(lx + rng_int(&r, -25, 25)); ly = clamp83(ly + rng_int(&r, -25, 25)); }
            else { lx = clamp83(-lx / 2 + rng_int(&r, -10, 10)); ly = clamp83(-ly / 2 + rng_int(&r, -10, 10)); }
            if (rng_f(&r) < 0.35) btn ^= masks[rng_int(&r, 0, 7)];
            cx = rng_f(&r) < 0.2 ? rng_int(&r, -80, 80) : 0; cy = rng_f(&r) < 0.2 ? rng_int(&r, -80, 80) : 0;
            frames[f] = (kn_input_t){ (uint16_t)btn, (int8_t)lx, (int8_t)ly, (int8_t)cx, (int8_t)cy };
            continue;
        }
        if (regime == REGIME_HELD) {
            if (bt <= 0) { btn = rng_f(&r) < 0.4 ? masks[rng_int(&r, 0, 7)] : 0; bt = rng_int(&r, 12, 40); }
            bt--;
            if (st <= 0) {
                int mag = rng_f(&r) < 0.5 ? 80 : (rng_f(&r) < 0.5 ? 45 : 0);
                lx = rng_int(&r, -1, 1) * mag; ly = rng_int(&r, -1, 1) * mag; st = rng_int(&r, 15, 45);
            }
            st--;
            frames[f] = (kn_input_t){ (uint16_t)btn, (int8_t)lx, (int8_t)ly, 0, 0 };
            continue;
        }
        if (bt <= 0) {
            double fp = (regime == REGIME_TAPS) ? 0.35 : prof->btn_rate;
            if (btn) { btn = 0; bt = rng_int(&r, 2, regime == REGIME_TAPS ? 6 : 16); }
            else if (rng_f(&r) < fp) {
                btn = masks[rng_int(&r, 0, 7)]; int mh = (int)(prof->mean_hold * 2.0);
                bt = (regime == REGIME_TAPS || rng_f(&r) < 0.55) ? rng_int(&r, 1, 3) : rng_int(&r, 4, mh < 5 ? 5 : mh);
            } else bt = rng_int(&r, 2, 10);
        }
        bt--;
        if (st <= 0) {
            double u = rng_f(&r);
            if (regime == REGIME_RAMPS) {
                if (u < 0.72) { sm = 2; vx = rng_int(&r, -14, 14); vy = rng_int(&r, -14, 14); if (!vx && !vy) vx = 8; st = rng_int(&r, 6, 18); }
                else if (u < 0.88) { sm = 1; st = rng_int(&r, 4, 12); }
                else { sm = 0; lx = 0; ly = 0; st = rng_int(&r, 3, 8); }
            } else {
                double active = 1.0 - prof->idle_frac;
                if (u < prof->idle_frac) { sm = 0; lx = 0; ly = 0; st = rng_int(&r, 4, 22); }
                else if (u < prof->idle_frac + prof->snap_rate * active) {
                    int dx = rng_int(&r, -1, 1), dy = rng_int(&r, -1, 1); if (!dx && !dy) dx = (rng_next(&r) & 1) ? 1 : -1;
                    int mag = rng_f(&r) < 0.65 ? 80 : rng_int(&r, 38, 64);
                    lx = dx * mag; ly = dy * mag; sm = 3; st = rng_int(&r, 1, 3);
                } else if (u < prof->idle_frac + (prof->snap_rate + prof->ramp_rate) * active) {
                    sm = 2; vx = rng_int(&r, -12, 12); vy = rng_int(&r, -12, 12); if (!vx && !vy) vx = (rng_next(&r) & 1) ? 6 : -6;
                    st = rng_int(&r, 5, 16);
                } else {
                    int mag = rng_f(&r) < 0.6 ? 80 : rng_int(&r, 35, 65);
                    lx = rng_int(&r, -1, 1) * mag; ly = rng_int(&r, -1, 1) * mag; sm = 1; st = rng_int(&r, 5, 20);
                }
            }
        }
        if (sm == 2) { lx = clamp83(lx + vx); ly = clamp83(ly + vy); } else if (sm == 3 && st == 1) { lx = 0; ly = 0; }
        st--;
        if (ct <= 0) {
            if (cx || cy) { cx = 0; cy = 0; ct = rng_int(&r, 4, 24); }
            else if (rng_f(&r) < prof->cstick_rate) {
                int ax = rng_int(&r, 0, 3); cx = ax == 0 ? 80 : ax == 1 ? -80 : 0; cy = ax == 2 ? 80 : ax == 3 ? -80 : 0;
                ct = rng_f(&r) < 0.25 ? rng_int(&r, 5, 14) : rng_int(&r, 1, 2);
            } else ct = rng_int(&r, 4, 16);
        }
        ct--;
        frames[f] = (kn_input_t){ (uint16_t)btn, (int8_t)lx, (int8_t)ly, (int8_t)cx, (int8_t)cy };
    }
}

static kn_input_t stock_dr(kn_input_t l, kn_input_t p) {
    return (kn_input_t){ l.buttons, (int8_t)clamp83(2 * l.lx - p.lx), (int8_t)clamp83(2 * l.ly - p.ly),
                         (int8_t)clamp83(2 * l.cx - p.cx), (int8_t)clamp83(2 * l.cy - p.cy) };
}

typedef struct { double w1[KN_NEURAL_HIDDEN][KN_NEURAL_FEATURES], b1[KN_NEURAL_HIDDEN], w2[KN_NEURAL_ACTIONS][KN_NEURAL_HIDDEN], b2[KN_NEURAL_ACTIONS]; } mlp_t;
typedef struct { int16_t feat[KN_NEURAL_FEATURES]; uint8_t target; uint8_t rl_ok; uint8_t cost; } sample_t;
typedef struct { int32_t age, gap, last[5], prev[5], actual[5]; } real_record_t;
typedef struct { long rollbacks, steps, predictions, exact; } metrics_t;

static void add_sample_state(sample_t **samples, size_t *ns, size_t *cap,
                             const kn_neural_predictor_t *np, int32_t frame, kn_input_t l, kn_input_t act, int mult) {
    kn_input_t p = np->prev_input[1];
    int32_t last_f = np->last_frame[1], prev_f = np->prev_frame[1];
    if (prev_f < 0 || last_f < 4) return;
    int32_t age = (last_f >= 0 && frame > last_f) ? (frame - last_f) : 1;
    int32_t gap = (prev_f >= 0 && last_f > prev_f) ? (last_f - prev_f) : 1;
    int32_t ext_age = clamp_i32(age, 1, 8);
    int32_t la[4] = { l.lx, l.ly, l.cx, l.cy }, pa[4] = { p.lx, p.ly, p.cx, p.cy }, ba[4];
    int32_t rail = np->stick_rail[1];
    int32_t hi = rail >= 64 ? (rail > 127 ? 127 : rail) : 127, lo = rail >= 64 ? -rail : -128;
    for (int i = 0; i < 4; ++i) {
        int32_t ext = la[i] + (((la[i] - pa[i]) * ext_age) / gap);
        ba[i] = clamp_i32(ext, i < 2 ? lo : -128, i < 2 ? hi : 127);
    }
    bool rl_ok = same_in(l, act);
    int target = RL_ACTION;
    if (!rl_ok) {
        int b_bit = (l.buttons != 0u && act.buttons == 0u) ? 16 : 0;
        if ((uint16_t)(b_bit ? 0u : l.buttons) != act.buttons) return;
        static const int m_ord[4] = { 1, 0, 2, 3 };
        int ma = -1, ca = -1;
        for (int i = 0; i < 4; ++i) {
            int m = m_ord[i];
            if ((int8_t)clamp_i32(policy_axis(m, la[0], ba[0]), -128, 127) == act.lx &&
                (int8_t)clamp_i32(policy_axis(m, la[1], ba[1]), -128, 127) == act.ly) { ma = m; break; }
        }
        for (int i = 0; i < 4; ++i) {
            int c = m_ord[i];
            if ((int8_t)clamp_i32(policy_axis(c, la[2], ba[2]), -128, 127) == act.cx &&
                (int8_t)clamp_i32(policy_axis(c, la[3], ba[3]), -128, 127) == act.cy) { ca = c; break; }
        }
        if (ma < 0 || ca < 0) return;
        bool held_c = (l.cx != 0 || l.cy != 0) && l.cx == p.cx && l.cy == p.cy;
        if (held_c && ca == 2) return;
        target = b_bit | (ca << 2) | ma;
    }
    if (*ns >= *cap) { *cap = (*cap == 0) ? 8192 : (*cap * 2); *samples = realloc(*samples, (*cap) * sizeof(sample_t)); }
    sample_t *s = &(*samples)[(*ns)++];
    memset(s->feat, 0, sizeof(s->feat));
    s->feat[0] = (int16_t)(clamp_i32(age, 0, 8) * 8); s->feat[1] = (int16_t)(clamp_i32(gap, 0, 8) * 8);
    s->feat[2] = l.buttons != 0u ? 64 : 0; s->feat[3] = l.buttons == p.buttons ? 64 : 0;
    for (int i = 0; i < 4; ++i) {
        int32_t fl = clamp_i32(la[i], -64, 64);
        s->feat[4 + i] = (int16_t)fl; s->feat[8 + i] = (int16_t)clamp_i32(la[i] - pa[i], -64, 64);
        s->feat[16 + i] = (int16_t)(fl < 0 ? -fl : fl);
    }
    s->feat[12] = (int16_t)(clamp_i32(np->btn_hold[1], 0, 16) * 4);
    s->feat[13] = (int16_t)(clamp_i32(np->stick_hold[1], 0, 16) * 4);
    s->feat[14] = (int16_t)(clamp_i32(np->cstick_hold[1], 0, 16) * 4);
    int32_t cur_btn_q4 = l.buttons != 0u ? np->btn_hold[1] * 16 : 0;
    int32_t eff_btn_q4 = np->btn_mean_q4[1] > cur_btn_q4 ? np->btn_mean_q4[1] : cur_btn_q4;
    s->feat[15] = (int16_t)clamp_i32(eff_btn_q4 / 8, 0, 64);
    s->feat[20] = (int16_t)clamp_i32(stick_mag(la[0], la[1]) - stick_mag(pa[0], pa[1]), -64, 64);
    s->feat[21] = (int16_t)clamp_i32(stick_mag(la[2], la[3]) - stick_mag(pa[2], pa[3]), -64, 64);
    s->target = (uint8_t)target;
    s->rl_ok = rl_ok ? 1 : 0;
    int cost = clamp_i32(age, 1, 7) * (mult > 0 ? mult : 1);
    s->cost = (uint8_t)clamp_i32(cost, 1, 255);
}

static void eval_trace(kn_neural_predictor_t *np, const kn_input_t *frames, const int *ages,
                       const int *gaps, int n_frames, metrics_t *rl, metrics_t *stk, metrics_t *nn) {
    (void)gaps;
    /* Evaluate causally with a 6-slot snapshot ring so non-monotonic ages always read frames[lf] history. */
    kn_neural_predictor_t cur = *np;
    kn_neural_predictor_reset_history(&cur);
    kn_neural_predictor_t ring[6];
    for (int f = 0; f < n_frames; ++f) {
        kn_neural_predictor_observe(&cur, 1, f, frames[f]);
        ring[f % 6] = cur;
        if (f < 16) continue;
        int age = clamp_i32(ages[f], 1, 5), lf = f - age;
        if (lf < 4) continue;
        kn_input_t l = frames[lf], p = frames[lf - 1], act = frames[f];
        kn_input_t p_rl = l, p_stk = stock_dr(l, p), p_nn = kn_neural_predictor_eval(&ring[lf % 6], 1, f, l);
        int cost = age < 1 ? 1 : age > 7 ? 7 : age;
        rl->predictions++; stk->predictions++; nn->predictions++;
        if (same_in(p_rl, act)) rl->exact++; else { rl->rollbacks++; rl->steps += cost; }
        if (same_in(p_stk, act)) stk->exact++; else { stk->rollbacks++; stk->steps += cost; }
        if (same_in(p_nn, act)) nn->exact++; else { nn->rollbacks++; nn->steps += cost; }
    }
}

static real_record_t *load_real_bin(const char *path, size_t *count) {
    *count = 0; if (!path || !path[0] || strcmp(path, "-") == 0) return NULL;
    FILE *fp = fopen(path, "rb"); if (!fp) return NULL;
    fseek(fp, 0, SEEK_END); long sz = ftell(fp); fseek(fp, 0, SEEK_SET);
    if (sz <= 0 || (size_t)sz < sizeof(real_record_t)) { fclose(fp); return NULL; }
    size_t n = (size_t)sz / sizeof(real_record_t); real_record_t *buf = malloc(n * sizeof(real_record_t));
    *count = fread(buf, sizeof(real_record_t), n, fp); fclose(fp); return buf;
}

int main(int argc, char **argv) {
    if (argc < 16) return 2;
    profile_t prof; double acc = 0.0;
    for (int i = 0; i < 6; ++i) { acc += atof(argv[1 + i]); prof.depth_cdf[i] = acc; } if (acc <= 0.0) return 2; for (int i = 0; i < 6; ++i) prof.depth_cdf[i] /= acc;
    acc = 0.0; for (int i = 0; i < 4; ++i) { acc += atof(argv[7 + i]); prof.gap_cdf[i] = acc; } if (acc <= 0.0) return 2; for (int i = 0; i < 4; ++i) prof.gap_cdf[i] /= acc;
    prof.btn_rate = atof(argv[11]); prof.snap_rate = atof(argv[12]); prof.ramp_rate = atof(argv[13]);
    prof.hold_rate = atof(argv[14]); prof.cstick_rate = atof(argv[15]);
    prof.idle_frac = (argc > 16) ? atof(argv[16]) : 0.18; prof.mean_hold = (argc > 17) ? atof(argv[17]) : 6.5;
    int n_synth = (argc > 18) ? atoi(argv[18]) : 48, real_w = (argc > 19) ? atoi(argv[19]) : 1;
    const char *train_path = (argc > 20) ? argv[20] : "-", *test_path = (argc > 21) ? argv[21] : "-";
    int epochs = (argc > 22) ? atoi(argv[22]) : 30;
    double base_lr = (argc > 23) ? atof(argv[23]) : 0.03;
    double wrong_alpha = (argc > 24) ? atof(argv[24]) : 4.0;
    double l2_reg = (argc > 25) ? atof(argv[25]) : 1e-4;
    double s1 = (argc > 26) ? atof(argv[26]) : 1024.0;
    double s2 = (argc > 27) ? atof(argv[27]) : 32.0;
    double train_frac = (argc > 28) ? atof(argv[28]) : 1.0;
    int ste_epochs = (argc > 29) ? atoi(argv[29]) : 0;
    int rl_bias_shift = (argc > 30) ? atoi(argv[30]) : 0;
    uint64_t init_seed = (argc > 31) ? strtoull(argv[31], NULL, 0) : 0x51a5464ULL;
    if (epochs < 1) epochs = 1;
    if (train_frac <= 0.0 || train_frac > 1.0) train_frac = 1.0;
    if (ste_epochs < 0) ste_epochs = 0;

    const int n_frames = 2400; kn_input_t *frames = calloc((size_t)n_frames, sizeof(kn_input_t));
    int *ages = calloc((size_t)n_frames, sizeof(int)), *gaps = calloc((size_t)n_frames, sizeof(int));
    size_t cap = 65536, ns = 0, real_added = 0, synth_added = 0, n_rt = 0, n_re = 0;
    sample_t *samples = calloc(cap, sizeof(sample_t)); real_record_t *rtrain = load_real_bin(train_path, &n_rt), *rtest = load_real_bin(test_path, &n_re);
    kn_neural_predictor_t np_obs; kn_neural_predictor_init(&np_obs);

    for (size_t i = 0; i < n_rt; ++i) {
        kn_input_t l = { (uint16_t)rtrain[i].last[0], (int8_t)rtrain[i].last[1], (int8_t)rtrain[i].last[2], (int8_t)rtrain[i].last[3], (int8_t)rtrain[i].last[4] };
        kn_input_t p = { (uint16_t)rtrain[i].prev[0], (int8_t)rtrain[i].prev[1], (int8_t)rtrain[i].prev[2], (int8_t)rtrain[i].prev[3], (int8_t)rtrain[i].prev[4] };
        kn_input_t a = { (uint16_t)rtrain[i].actual[0], (int8_t)rtrain[i].actual[1], (int8_t)rtrain[i].actual[2], (int8_t)rtrain[i].actual[3], (int8_t)rtrain[i].actual[4] };
        int32_t g = rtrain[i].gap < 1 ? 1 : rtrain[i].gap, ag = rtrain[i].age < 1 ? 1 : rtrain[i].age;
        kn_neural_predictor_reset_history(&np_obs);
        kn_neural_predictor_observe(&np_obs, 1, 10, p);
        kn_neural_predictor_observe(&np_obs, 1, 10 + g, l);
        size_t before = ns; add_sample_state(&samples, &ns, &cap, &np_obs, 10 + g + ag, l, a, real_w); if (ns > before) real_added++;
    }
    int total_m = n_synth + 12;
    for (int m = 0; m < total_m; ++m) {
        int reg;
        if (m >= n_synth) reg = REGIME_HELD;
        else { int rmod = m % 12; reg = (rmod < 5) ? REGIME_MIXED : (rmod < 8) ? REGIME_RAMPS : (rmod < 10) ? REGIME_TAPS : (rmod == 10) ? REGIME_HELD : REGIME_ADVERSARIAL; }
        generate_trace(10001ULL + (uint64_t)m * 97ULL, reg, &prof, frames, ages, gaps, n_frames);
        kn_neural_predictor_reset_history(&np_obs);
        for (int f = 0; f < 16; ++f) kn_neural_predictor_observe(&np_obs, 1, f, frames[f]);
        for (int f = 16; f < n_frames; ++f) {
            kn_neural_predictor_observe(&np_obs, 1, f, frames[f]);
            if (f % 2 == 0) {
                for (int age = 1; age <= 5; ++age) {
                    if (f + age < n_frames) {
                        size_t before = ns;
                        add_sample_state(&samples, &ns, &cap, &np_obs, f + age, np_obs.last_input[1], frames[f + age], 1);
                        if (ns > before) synth_added++;
                    }
                }
            }
        }
    }

    static mlp_t net, fnet, m1, v1, grad; memset(&net, 0, sizeof(net)); memset(&m1, 0, sizeof(m1)); memset(&v1, 0, sizeof(v1));
    rng_t ir = { init_seed };
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) { for (int j = 0; j < KN_NEURAL_FEATURES; ++j) net.w1[h][j] = (rng_f(&ir) - 0.5) * 0.6; net.b1[h] = 0.05; }
    for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) { for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) net.w2[a][h] = (rng_f(&ir) - 0.5) * 0.3; net.b2[a] = 0.0; }
    if (ns == 0) { fprintf(stderr, "FATAL: zero training samples\n"); return 1; }
    if (train_frac < 1.0 && ns > 1) {
        for (size_t i = ns - 1; i > 0; --i) { size_t j = (size_t)(rng_next(&ir) % (i + 1)); sample_t tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp; }
    }
    size_t active_ns = (train_frac < 1.0) ? (size_t)(ns * train_frac) : ns;
    if (active_ns < 512 && ns >= 512) active_ns = 512;
    if (active_ns == 0) active_ns = ns;
    const double margin = (double)KN_NEURAL_SCORE_MARGIN / (256.0 * s2); int step = 0;
    for (int ep = 0; ep < epochs; ++ep) {
        double lr = base_lr * 0.5 * (1.0 + cos(3.141592653589793 * (double)ep / (double)epochs));
        int use_ste = (ste_epochs > 0 && ep >= epochs - ste_epochs);
        if (active_ns > 1) for (size_t i = active_ns - 1; i > 0; --i) { size_t j = (size_t)(rng_next(&ir) % (i + 1)); sample_t tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp; }
        for (size_t st = 0; st < active_ns; st += 512) {
            size_t en = st + 512; if (en > active_ns) en = active_ns; double inv_b = 1.0 / (double)(en - st); memset(&grad, 0, sizeof(grad));
            const mlp_t *fw = &net;
            if (use_ste) {
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    for (int j = 0; j < KN_NEURAL_FEATURES; ++j) { long q = llround(net.w1[h][j] * s1); fnet.w1[h][j] = (double)(q < -30000 ? -30000 : q > 30000 ? 30000 : q) / s1; }
                    long qb = llround(net.b1[h] * s1 * 64.0); fnet.b1[h] = (double)(qb < -(1 << 19) ? -(1 << 19) : qb > (1 << 19) ? (1 << 19) : qb) / (s1 * 64.0);
                }
                for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) {
                    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) { long q = llround(net.w2[a][h] * s2); fnet.w2[a][h] = (double)(q < -30000 ? -30000 : q > 30000 ? 30000 : q) / s2; }
                    long qb = llround(net.b2[a] * s2 * 256.0); fnet.b2[a] = (double)(qb < -(1 << 19) ? -(1 << 19) : qb > (1 << 19) ? (1 << 19) : qb) / (s2 * 256.0);
                }
                fw = &fnet;
            }
            for (size_t i = st; i < en; ++i) {
                const sample_t *s = &samples[i]; double x[KN_NEURAL_FEATURES], hp[KN_NEURAL_HIDDEN], ha[KN_NEURAL_HIDDEN];
                for (int j = 0; j < KN_NEURAL_FEATURES; ++j) x[j] = (double)s->feat[j] / 64.0;
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    double z = fw->b1[h]; for (int j = 0; j < KN_NEURAL_FEATURES; ++j) z += fw->w1[h][j] * x[j];
                    hp[h] = z; ha[h] = z < 0.0 ? 0.0 : (z > 2.0 ? 2.0 : z);
                }
                double logits[KN_NEURAL_ACTIONS], ml = -1e30, pr[KN_NEURAL_ACTIONS], ps = 0.0;
                for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) {
                    double z = fw->b2[a]; for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) z += fw->w2[a][h] * ha[h];
                    if (a == RL_ACTION) z += margin;
                    logits[a] = z;
                    if (z > ml) ml = z;
                }
                for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) { pr[a] = exp(logits[a] - ml); ps += pr[a]; }
                double sw = (double)s->cost * (s->rl_ok ? wrong_alpha : 1.0) * inv_b, dh[KN_NEURAL_HIDDEN] = {0};
                for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) {
                    double dl = (pr[a] / ps - (a == s->target ? 1.0 : 0.0)) * sw; grad.b2[a] += dl;
                    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) { grad.w2[a][h] += dl * ha[h]; dh[h] += dl * fw->w2[a][h]; }
                }
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    if (hp[h] <= 0.0 || hp[h] >= 2.0) continue;
                    grad.b1[h] += dh[h];
                    for (int j = 0; j < KN_NEURAL_FEATURES; ++j) grad.w1[h][j] += dh[h] * x[j];
                }
            }
            step++; double bc1 = 1.0 - pow(0.9, step), bc2 = 1.0 - pow(0.999, step);
            double *pw = &net.w1[0][0], *pg = &grad.w1[0][0], *pm = &m1.w1[0][0], *pv = &v1.w1[0][0];
            for (size_t k = 0; k < sizeof(mlp_t) / sizeof(double); ++k) {
                double g = pg[k] + l2_reg * pw[k]; pm[k] = 0.9 * pm[k] + 0.1 * g; pv[k] = 0.999 * pv[k] + 0.001 * g * g;
                pw[k] -= lr * (pm[k] / bc1) / (sqrt(pv[k] / bc2) + 1e-8);
            }
        }
    }
    int32_t words[KN_NEURAL_WEIGHT_WORDS]; int idx = 0;
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) for (int j = 0; j < KN_NEURAL_FEATURES; ++j) { long v = llround(net.w1[h][j] * s1); words[idx++] = (int32_t)(v < -30000 ? -30000 : v > 30000 ? 30000 : v); }
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) { long v = llround(net.b1[h] * s1 * 64.0); words[idx++] = (int32_t)(v < -(1 << 19) ? -(1 << 19) : v > (1 << 19) ? (1 << 19) : v); }
    for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) { long v = llround(net.w2[a][h] * s2); words[idx++] = (int32_t)(v < -30000 ? -30000 : v > 30000 ? 30000 : v); }
    int b2_base = idx;
    for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) { long v = llround(net.b2[a] * s2 * 256.0); words[idx++] = (int32_t)(v < -(1 << 19) ? -(1 << 19) : v > (1 << 19) ? (1 << 19) : v); }
    if (rl_bias_shift != 0) {
        long shifted = (long)words[b2_base + RL_ACTION] + (long)rl_bias_shift;
        words[b2_base + RL_ACTION] = (int32_t)(shifted < -(1 << 19) ? -(1 << 19) : shifted > (1 << 19) ? (1 << 19) : shifted);
    }

    kn_neural_predictor_t np; kn_neural_predictor_init(&np);
    if (!kn_neural_predictor_load_weights(&np, words, KN_NEURAL_WEIGHT_WORDS)) return 1;

    metrics_t rl_ho = {0}, stk_ho = {0}, nn_ho = {0}, rl_ramp = {0}, stk_ramp = {0}, nn_ramp = {0}, rl_adv = {0}, stk_adv = {0}, nn_adv = {0};
    for (int m = 0; m < 24; ++m) {
        int reg = (m % 6 == 4) ? REGIME_RAMPS : (m % 6 == 5) ? REGIME_TAPS : REGIME_MIXED;
        generate_trace(90001ULL + (uint64_t)m * 131ULL, reg, &prof, frames, ages, gaps, n_frames);
        eval_trace(&np, frames, ages, gaps, n_frames, &rl_ho, &stk_ho, &nn_ho);
        if (reg == REGIME_RAMPS) eval_trace(&np, frames, ages, gaps, n_frames, &rl_ramp, &stk_ramp, &nn_ramp);
    }
    for (int m = 0; m < 8; ++m) {
        generate_trace(77001ULL + (uint64_t)m * 193ULL, REGIME_ADVERSARIAL, &prof, frames, ages, gaps, n_frames);
        eval_trace(&np, frames, ages, gaps, n_frames, &rl_adv, &stk_adv, &nn_adv);
    }

    metrics_t r_stk = {0}, r_nn = {0}, r_rl = {0};
    for (size_t i = 0; i < n_re; ++i) {
        kn_input_t l = { (uint16_t)rtest[i].last[0], (int8_t)rtest[i].last[1], (int8_t)rtest[i].last[2], (int8_t)rtest[i].last[3], (int8_t)rtest[i].last[4] };
        kn_input_t p = { (uint16_t)rtest[i].prev[0], (int8_t)rtest[i].prev[1], (int8_t)rtest[i].prev[2], (int8_t)rtest[i].prev[3], (int8_t)rtest[i].prev[4] };
        kn_input_t a = { (uint16_t)rtest[i].actual[0], (int8_t)rtest[i].actual[1], (int8_t)rtest[i].actual[2], (int8_t)rtest[i].actual[3], (int8_t)rtest[i].actual[4] };
        kn_neural_predictor_reset_history(&np);
        kn_neural_predictor_observe(&np, 1, 10, p);
        kn_neural_predictor_observe(&np, 1, 10 + (rtest[i].gap < 1 ? 1 : rtest[i].gap), l);
        kn_input_t p_stk = stock_dr(l, p), p_nn = kn_neural_predictor_eval(&np, 1, 10 + (rtest[i].gap < 1 ? 1 : rtest[i].gap) + (rtest[i].age < 1 ? 1 : rtest[i].age), l);
        int cost = rtest[i].age < 1 ? 1 : rtest[i].age > 7 ? 7 : rtest[i].age;
        r_stk.predictions++; r_nn.predictions++; r_rl.predictions++;
        if (!same_in(l, a)) { r_rl.rollbacks++; r_rl.steps += cost; }
        if (!same_in(p_stk, a)) { r_stk.rollbacks++; r_stk.steps += cost; }
        if (!same_in(p_nn, a)) { r_nn.rollbacks++; r_nn.steps += cost; }
    }

    printf("{\"train_samples\":%zu,\"real_train_samples\":%zu,\"synth_train_samples\":%zu,", ns, real_added, synth_added);
    printf("\"real_heldout\":{\"predictions\":%ld,\"rl_rollbacks\":%ld,\"rl_steps\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,\"neural_rollbacks\":%ld,\"neural_steps\":%ld},",
           r_stk.predictions, r_rl.rollbacks, r_rl.steps, r_stk.rollbacks, r_stk.steps, r_nn.rollbacks, r_nn.steps);
    printf("\"heldout\":{\"predictions\":%ld,\"rl_rollbacks\":%ld,\"rl_steps\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,\"neural_rollbacks\":%ld,\"neural_steps\":%ld,\"full_rollbacks\":%ld,\"full_steps\":%ld},",
           stk_ho.predictions, rl_ho.rollbacks, rl_ho.steps, stk_ho.rollbacks, stk_ho.steps, nn_ho.rollbacks, nn_ho.steps, nn_ho.rollbacks, nn_ho.steps);
    printf("\"ramps\":{\"rl_steps\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,\"full_rollbacks\":%ld,\"full_steps\":%ld},",
           rl_ramp.steps, stk_ramp.rollbacks, stk_ramp.steps, nn_ramp.rollbacks, nn_ramp.steps);
    printf("\"adversarial\":{\"rl_steps\":%ld,\"stock_rollbacks\":%ld,\"stock_steps\":%ld,\"neural_rollbacks\":%ld,\"neural_steps\":%ld,\"full_rollbacks\":%ld,\"full_steps\":%ld},\"weights\":[",
           rl_adv.steps, stk_adv.rollbacks, stk_adv.steps, nn_adv.rollbacks, nn_adv.steps, nn_adv.rollbacks, nn_adv.steps);
    for (int i = 0; i < KN_NEURAL_WEIGHT_WORDS; ++i) printf("%s%d", i ? "," : "", (int)words[i]);
    printf("]}\n");
    free(rtrain); free(rtest); free(samples); free(frames); free(ages); free(gaps);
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


def compile_native_trainer(work_dir: Path) -> Path:
    """Compile the parameterized C11 neural predictor trainer once into `work_dir`."""
    src, exe = work_dir / "trainer.c", work_dir / "trainer"
    src.write_text(NATIVE_TRAINER_C, encoding="utf-8")
    cc = os.environ.get("CC", "cc")
    subprocess.run(
        [
            cc,
            "-O3",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-I",
            str(CORE_DIR),
            str(CORE_DIR / "kn_neural_predictor.c"),
            str(src),
            "-lm",
            "-o",
            str(exe),
        ],
        check=True,
    )
    return exe


def run_compiled_trainer(
    exe: Path,
    work_dir: Path,
    profile: ProdProfile,
    *,
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
    epochs: int = 30,
    lr: float = 0.03,
    wrong_alpha: float = 4.0,
    l2_reg: float = 1e-4,
    s1: float = 1024.0,
    s2: float = 32.0,
    train_fraction: float = 1.0,
    ste_epochs: int = 0,
    rl_bias_shift: int = 0,
    seed: int = 0x51A5464,
) -> dict:
    train_bin = work_dir / "real_train.bin"
    test_bin = work_dir / "real_test.bin"
    train_arg = _write_real_bin(train_bin, real_train or []) if not (real_train and train_bin.exists()) else str(train_bin)
    test_arg = _write_real_bin(test_bin, real_test or []) if not (real_test and test_bin.exists()) else str(test_bin)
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
        train_arg,
        test_arg,
        str(epochs),
        str(lr),
        str(wrong_alpha),
        str(l2_reg),
        str(s1),
        str(s2),
        str(train_fraction),
        str(ste_epochs),
        str(rl_bias_shift),
        str(seed),
    ]
    res = subprocess.run(args, check=True, capture_output=True, text=True)
    return json.loads(res.stdout)


def run_native_trainer(
    profile: ProdProfile,
    *,
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
    epochs: int = 30,
    lr: float = 0.03,
    wrong_alpha: float = 4.0,
    l2_reg: float = 1e-4,
    s1: float = 1024.0,
    s2: float = 32.0,
    train_fraction: float = 1.0,
    ste_epochs: int = 0,
    rl_bias_shift: int = 0,
    seed: int = 0x51A5464,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="kn_v2_neural_train_") as tmp:
        tmp_path = Path(tmp)
        exe = compile_native_trainer(tmp_path)
        return run_compiled_trainer(
            exe,
            tmp_path,
            profile,
            real_train=real_train,
            real_test=real_test,
            synth_matches=synth_matches,
            real_weight=real_weight,
            epochs=epochs,
            lr=lr,
            wrong_alpha=wrong_alpha,
            l2_reg=l2_reg,
            s1=s1,
            s2=s2,
            train_fraction=train_fraction,
            ste_epochs=ste_epochs,
            rl_bias_shift=rl_bias_shift,
            seed=seed,
        )


def encode_weights(weights: list[int]) -> tuple[str, str]:
    if len(weights) != NEURAL_WORDS:
        raise ValueError(f"Expected {NEURAL_WORDS} weights, got {len(weights)}")
    raw = struct.pack(f"<{NEURAL_WORDS}i", *weights)
    if len(raw) != NEURAL_BYTES:
        raise ValueError(f"Expected {NEURAL_BYTES} bytes, got {len(raw)}")
    return base64.b64encode(raw).decode("ascii"), hashlib.sha256(raw).hexdigest()


def verify_promotion_gate(result: dict) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    ho, real_ho, adv = result["heldout"], result.get("real_heldout") or {}, result["adversarial"]

    if real_ho.get("predictions", 0) >= MIN_REAL_HELDOUT:
        real_rb_red = 1.0 - (real_ho["neural_rollbacks"] / max(1, real_ho["stock_rollbacks"]))
        real_step_red = 1.0 - (real_ho["neural_steps"] / max(1, real_ho["stock_steps"]))
        real_rl_steps = real_ho.get("rl_steps", real_ho["stock_steps"])
        real_rl_rbs = real_ho.get("rl_rollbacks", real_ho["stock_rollbacks"])
        if real_rb_red < 0.03:
            reasons.append(f"Real held-out rollback reduction too small: {real_rb_red:.1%} (< 3.0%)")
        if real_step_red < 0.03:
            reasons.append(f"Real held-out replay-step reduction too small: {real_step_red:.1%} (< 3.0%)")
        if real_ho["neural_steps"] >= real_rl_steps:
            reasons.append(f"Real held-out MLP did not beat repeat-last steps: {real_ho['neural_steps']} >= {real_rl_steps}")
        if real_ho["neural_rollbacks"] >= real_rl_rbs:
            reasons.append(f"Real held-out MLP did not beat repeat-last rollbacks: {real_ho['neural_rollbacks']} >= {real_rl_rbs}")
    else:
        neural_step_reduction = 1.0 - (ho["neural_steps"] / max(1, ho["stock_steps"]))
        rl_steps, rl_rbs = ho.get("rl_steps", ho["stock_steps"]), ho.get("rl_rollbacks", ho["stock_rollbacks"])
        if neural_step_reduction < 0.05:
            reasons.append(f"Neural MLP replay-step reduction vs stock too small: {neural_step_reduction:.1%} (< 5.0%)")
        if ho["full_steps"] >= rl_steps:
            reasons.append(f"Neural MLP did not beat repeat-last steps: {ho['full_steps']} >= {rl_steps}")
        if ho["full_rollbacks"] >= rl_rbs:
            reasons.append(f"Neural MLP did not beat repeat-last rollbacks: {ho['full_rollbacks']} >= {rl_rbs}")

    adv_base = adv.get("rl_steps", adv["stock_steps"])
    adv_step_delta = (adv["full_steps"] - adv_base) / max(1, adv_base)
    if adv_step_delta > 0.02:
        reasons.append(f"Adversarial self-healing guard regressed replay steps by {adv_step_delta:.1%} (> 2.0%)")
    return len(reasons) == 0, reasons


def main(
    argv: list[str] | None = None,
    *,
    profile_loader: Callable[[str | None, str | None, Path | None, int, bool], ProdProfile] | None = None,
    trainer_fn: Callable[..., dict[str, object]] | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.environ.get("PROD_URL"))
    parser.add_argument("--key", default=os.environ.get("PROD_KEY"))
    parser.add_argument("--logs-dir", type=Path, default=None)
    parser.add_argument("--dataset-dir", type=Path, default=None)
    parser.add_argument("--max-matches", type=int, default=40)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--single-run", action="store_true", help="Bypass the 3-rung Pareto sweep and run a single baseline training pass")
    parser.add_argument("--insecure", action="store_true")
    args = parser.parse_args(argv)

    heldout_matches: list[JoinedReplayMatch]
    real_train, real_test, heldout_matches, real_matches = (
        load_v2_dataset_bundle(args.dataset_dir, max_matches=args.max_matches, require_replay_metadata=not args.verify_only)
        if args.dataset_dir
        else ([], [], [], 0)
    )
    mode, synth_matches, real_weight = choose_training_mix(len(real_train))
    profile = (
        profile_from_real_records(real_train, matches_sampled=real_matches)
        if real_train
        else (profile_loader(args.base, args.key, args.logs_dir, args.max_matches, args.insecure) if profile_loader else ProdProfile())
    )
    pareto_summary: dict[str, object] | None = None
    if trainer_fn is not None or args.single_run:
        active_trainer = trainer_fn or run_native_trainer
        result = active_trainer(profile, real_train=real_train, real_test=real_test, synth_matches=synth_matches, real_weight=real_weight)
        passed, reasons = verify_promotion_gate(result)
        if args.verify_only and not heldout_matches:
            qual_ok, offline_qual, qual_reasons = verify_smoke_replay(result["weights"], profile=profile)
        else:
            qual_ok, offline_qual, qual_reasons = qualify_for_publication(result["weights"], heldout_matches=heldout_matches)
    else:
        from tools.training.pareto_sweep import sweep_with_compiled_trainer

        winner, pareto_summary = sweep_with_compiled_trainer(
            profile,
            compile_fn=compile_native_trainer,
            run_compiled_fn=run_compiled_trainer,
            gate_fn=verify_promotion_gate,
            real_train=real_train,
            real_test=real_test,
            heldout_matches=heldout_matches,
            synth_matches=synth_matches,
            real_weight=real_weight,
            verify_only=args.verify_only,
        )
        if winner is None:
            print("[FAIL] Multi-fidelity Pareto sweep found no feasible qualified candidate", file=sys.stderr)
            for r in pareto_summary.get("qualification_failure_reasons", []):
                print(f"[FAIL] {r}", file=sys.stderr)
            return 1
        result = winner.result
        passed, reasons = True, []
        offline_qual = pareto_summary.get("offline_qualification", {})
        qual_ok = True
        qual_reasons = []

    ho, real_ho, ramps, adv = result["heldout"], result.get("real_heldout") or {}, result["ramps"], result["adversarial"]
    rb_red = 1.0 - ho["full_rollbacks"] / max(1, ho["stock_rollbacks"])
    step_red = 1.0 - ho["full_steps"] / max(1, ho["stock_steps"])
    ramp_red = 1.0 - ramps["full_steps"] / max(1, ramps["stock_steps"])
    adv_base = adv.get("rl_steps", adv["stock_steps"])
    adv_delta = (adv["full_steps"] - adv_base) / max(1, adv_base)

    print(f"[mix]      mode={mode} real_matches={real_matches} real_train={len(real_train)} real_test={len(real_test)} synth_matches={synth_matches} real_weight={real_weight}", file=sys.stderr)
    print(f"[held-out] predictions={ho['predictions']} rollbacks: {ho['stock_rollbacks']} -> {ho['full_rollbacks']} ({rb_red:+.1%}) | replay_steps: {ho['stock_steps']} -> {ho['full_steps']} ({step_red:+.1%})", file=sys.stderr)
    if not passed or not qual_ok:
        for r in [*reasons, *qual_reasons]:
            print(f"[FAIL] {r}", file=sys.stderr)
        return 1

    model_b64, sha256 = encode_weights(result["weights"])
    verification: dict[str, object] = {
        "train_samples": result["train_samples"], "real_train_samples": result["real_train_samples"], "synth_train_samples": result["synth_train_samples"],
        "real_heldout": real_ho, "heldout": ho, "ramps": ramps, "adversarial": adv,
        "heldout_rollback_reduction": round(rb_red, 4), "heldout_replay_step_reduction": round(step_red, 4),
        "ramp_replay_step_reduction": round(ramp_red, 4), "adversarial_replay_step_delta": round(adv_delta, 4),
        "offline_qualification": offline_qual,
    }
    if pareto_summary is not None:
        verification["pareto_sweep"] = {
            k: v for k, v in pareto_summary.items() if k != "offline_qualification"
        }
    artifact = {
        "schema_version": 1,
        "weights_count": NEURAL_WORDS,
        "sha256": sha256,
        "model_b64": model_b64,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "training_mode": mode,
        "profile": asdict(profile),
        "verification": verification,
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
