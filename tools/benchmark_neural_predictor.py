#!/usr/bin/env python3
"""Head-to-head A/B/C benchmark on the actual C rollback engine (`build/kn_rollback/kn_rollback.c`).

Compiles the real `kn_rollback.c` against a deterministic checksummed stand-in
core (hashing every finalized frame's applied controller inputs into state) and
compares three predictors on identical seeds & WAN arrival schedules:
  1. Repeat-Last: original GGPO repeat-last (`p = last_known`, no stick extrapolation)
  2. Stock:       current default dead-reckoning (`2*last - prev` clamped to [-83, 83])
  3. Neural+Cost: committed `server/config/neural_predictor_model.json` +
                  `kn_neural_prediction.h` + `kn_cost_prediction.h`

Verifies 100% finalized-state determinism against a zero-lag on-time oracle.
"""

from __future__ import annotations

import base64
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
ROLLBACK_SRC = REPO_ROOT / "build" / "kn_rollback"
MODEL_PATH = REPO_ROOT / "server" / "config" / "neural_predictor_model.json"

BENCH_C = r"""
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "kn_rollback.h"

/* ── Deterministic stand-in core that hashes applied inputs into state ── */
typedef struct {
    uint64_t state_hash;
    int32_t frame;
} bench_state_t;

static uint8_t g_rdram[0x800000];
static bench_state_t g_state;
static int g_cur_ctrl[4][5];
static long g_replay_steps_executed = 0;
static int g_in_replay = 0;

size_t retro_serialize_size(void) { return sizeof(bench_state_t); }
bool retro_serialize(void *data, size_t size) {
    if (size < sizeof(bench_state_t)) return false;
    memcpy(data, &g_state, sizeof(bench_state_t));
    return true;
}
bool retro_unserialize(const void *data, size_t size) {
    if (size < sizeof(bench_state_t)) return false;
    memcpy(&g_state, data, sizeof(bench_state_t));
    return true;
}
void retro_run(void) {
    uint64_t h = g_state.state_hash ^ 0x9e3779b97f4a7c15ULL;
    h = (h ^ (uint64_t)(uint32_t)g_state.frame) * 1099511628211ULL;
    for (int s = 0; s < 2; ++s) {
        for (int k = 0; k < 5; ++k) {
            h = (h ^ (uint64_t)(uint32_t)g_cur_ctrl[s][k]) * 1099511628211ULL;
        }
    }
    g_state.state_hash = h;
    g_state.frame++;
    if (g_in_replay) g_replay_steps_executed++;
}
void *kn_get_rdram_ptr(void) { return g_rdram; }
uint32_t kn_get_rdram_size(void) { return (uint32_t)sizeof(g_rdram); }
uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size) {
    if (max_size < sizeof(bench_state_t)) return 0;
    memcpy(buf, &g_state, sizeof(bench_state_t));
    return sizeof(bench_state_t);
}
int kn_sync_write_cpu(const uint8_t *buf, uint32_t size) {
    if (size < sizeof(bench_state_t)) return -1;
    memcpy(&g_state, buf, sizeof(bench_state_t));
    return 0;
}
int kn_headless = 0;
void kn_set_headless(int enable) { kn_headless = enable; }
void kn_set_frame_time(double time_ms) { (void)time_ms; }
void kn_reset_audio(void) {}
void kn_write_controller(int slot, int buttons, int lx, int ly, int cx, int cy) {
    if (slot >= 0 && slot < 4) {
        g_cur_ctrl[slot][0] = buttons;
        g_cur_ctrl[slot][1] = lx;
        g_cur_ctrl[slot][2] = ly;
        g_cur_ctrl[slot][3] = cx;
        g_cur_ctrl[slot][4] = cy;
    }
}
void kn_pack_hidden_state_impl(uint32_t *out) { (void)out; }
void kn_restore_hidden_state_impl(const uint32_t *in) { (void)in; }
uint32_t kn_get_hidden_state_fingerprint_impl(void) { return 0; }
int kn_hle_state_size(void) { return 16; }
void kn_hle_save_to(uint8_t *buf) { (void)buf; }
void kn_hle_restore_from(const uint8_t *buf) { (void)buf; }
int kn_normalize_events_flag = 0;
void kn_normalize_event_queue(void) {}
uint_fast8_t softfloat_roundingMode = 0;
uint_fast8_t softfloat_exceptionFlags = 0;

extern int32_t *kn_neural_predictor_buffer(void);
extern int kn_configure_neural_predictor(int words);
extern int kn_get_rollback_count(void);
extern int kn_get_prediction_count(void);
extern int kn_get_correct_predictions(void);
extern int kn_get_max_depth(void);
extern int kn_get_failed_rollbacks(void);
extern void kn_set_true_rollback(int enable);
extern int kn_get_input(int slot, int frame, int *b, int *lx, int *ly, int *cx, int *cy);

/* ── Deterministic synthetic workload generator ──────────────────────── */
typedef struct { uint64_t s; } rng_t;
static uint64_t rng_next(rng_t *r) {
    uint64_t x = r->s;
    x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
    r->s = x;
    return x * 2685821657736338717ULL;
}
static double rng_f(rng_t *r) { return (double)(rng_next(r) >> 11) * (1.0 / 9007199254740992.0); }
static int rng_int(rng_t *r, int lo, int hi) { return hi <= lo ? lo : lo + (int)(rng_next(r) % (uint64_t)(hi - lo + 1)); }
static int clamp83(int v) { return v < -83 ? -83 : v > 83 ? 83 : v; }

typedef struct { int buttons, lx, ly, cx, cy; } frame_in_t;

static void gen_workload(uint64_t seed, int regime, frame_in_t *in, int *arrive_frame, int n, int delay) {
    rng_t r = { seed ^ 0x51a5464ULL };
    int btn = 0, bt = 0, lx = 0, ly = 0, cx = 0, cy = 0;
    int smode = 0, st = 0, vx = 0, vy = 0, ct = 0;
    static const int masks[] = { 1, 2, 4, 8, 16, 32, 3, 5 };

    for (int f = 0; f < n; ++f) {
        if (f == 0) {
            arrive_frame[0] = delay;
        } else if (f >= n - 10) {
            arrive_frame[f] = f + delay;
            if (arrive_frame[f] < arrive_frame[f - 1]) arrive_frame[f] = arrive_frame[f - 1];
            in[f] = (frame_in_t){ 0, 0, 0, 0, 0 };
            continue;
        } else {
            double u = rng_f(&r);
            int late = (u < 0.34) ? 1 : (u < 0.62) ? 2 : (u < 0.80) ? 3 : (u < 0.92) ? 4 : 5;
            arrive_frame[f] = f + delay + late;
            if (arrive_frame[f] < arrive_frame[f - 1]) arrive_frame[f] = arrive_frame[f - 1];
            if (arrive_frame[f] > f + delay + 5) arrive_frame[f] = f + delay + 5;
        }

        if (regime == 4) {
            /* Adversarial erratic direction-flipping stick */
            if (f % 2 == 0) {
                lx = clamp83(lx + rng_int(&r, -25, 25));
                ly = clamp83(ly + rng_int(&r, -25, 25));
            } else {
                lx = clamp83(-lx / 2 + rng_int(&r, -10, 10));
                ly = clamp83(-ly / 2 + rng_int(&r, -10, 10));
            }
            if (rng_f(&r) < 0.35) btn ^= masks[rng_int(&r, 0, 7)];
            cx = rng_f(&r) < 0.2 ? rng_int(&r, -80, 80) : 0;
            cy = rng_f(&r) < 0.2 ? rng_int(&r, -80, 80) : 0;
            in[f] = (frame_in_t){ btn, lx, ly, cx, cy };
            continue;
        }

        if (regime == 3) {
            /* Held inputs + neutral pauses + occasional dash/shield changes */
            if (bt <= 0) {
                btn = (rng_f(&r) < 0.4) ? masks[rng_int(&r, 0, 7)] : 0;
                bt = rng_int(&r, 12, 40);
            }
            bt--;
            if (st <= 0) {
                int mag = (rng_f(&r) < 0.5) ? 80 : (rng_f(&r) < 0.5 ? 45 : 0);
                lx = rng_int(&r, -1, 1) * mag;
                ly = rng_int(&r, -1, 1) * mag;
                st = rng_int(&r, 15, 45);
            }
            st--;
            in[f] = (frame_in_t){ btn, lx, ly, 0, 0 };
            continue;
        }

        if (bt <= 0) {
            if (btn) { btn = 0; bt = rng_int(&r, 2, regime == 2 ? 6 : 16); }
            else if (rng_f(&r) < (regime == 2 ? 0.35 : 0.24)) {
                btn = masks[rng_int(&r, 0, 7)];
                bt = (regime == 2 || rng_f(&r) < 0.55) ? rng_int(&r, 1, 3) : rng_int(&r, 4, 13);
            } else { bt = rng_int(&r, 2, 10); }
        }
        bt--;

        if (st <= 0) {
            double su = rng_f(&r);
            if (regime == 1) {
                if (su < 0.72) {
                    smode = 2; vx = rng_int(&r, -14, 14); vy = rng_int(&r, -14, 14);
                    if (!vx && !vy) vx = 8;
                    st = rng_int(&r, 6, 18);
                } else if (su < 0.88) { smode = 1; st = rng_int(&r, 4, 12); }
                else { smode = 0; lx = 0; ly = 0; st = rng_int(&r, 3, 8); }
            } else {
                if (su < 0.18) { smode = 0; lx = 0; ly = 0; st = rng_int(&r, 4, 22); }
                else if (su < 0.48) {
                    int dx = rng_int(&r, -1, 1), dy = rng_int(&r, -1, 1);
                    if (!dx && !dy) dx = (rng_next(&r) & 1) ? 1 : -1;
                    int mag = rng_f(&r) < 0.65 ? 80 : rng_int(&r, 38, 64);
                    lx = dx * mag; ly = dy * mag; smode = 3; st = rng_int(&r, 1, 3);
                } else if (su < 0.68) {
                    smode = 2; vx = rng_int(&r, -12, 12); vy = rng_int(&r, -12, 12);
                    if (!vx && !vy) vx = 6;
                    st = rng_int(&r, 5, 16);
                } else {
                    int mag = rng_f(&r) < 0.6 ? 80 : rng_int(&r, 35, 65);
                    lx = rng_int(&r, -1, 1) * mag; ly = rng_int(&r, -1, 1) * mag;
                    smode = 1; st = rng_int(&r, 5, 20);
                }
            }
        }
        if (smode == 2) { lx = clamp83(lx + vx); ly = clamp83(ly + vy); }
        else if (smode == 3 && st == 1) { lx = 0; ly = 0; }
        st--;

        if (ct <= 0) {
            if (cx || cy) { cx = 0; cy = 0; ct = rng_int(&r, 4, 24); }
            else if (rng_f(&r) < 0.16) {
                int ax = rng_int(&r, 0, 3);
                cx = ax == 0 ? 80 : ax == 1 ? -80 : 0;
                cy = ax == 2 ? 80 : ax == 3 ? -80 : 0;
                ct = rng_f(&r) < 0.25 ? rng_int(&r, 5, 14) : rng_int(&r, 1, 2);
            } else { ct = rng_int(&r, 4, 16); }
        }
        ct--;

        in[f] = (frame_in_t){ btn, lx, ly, cx, cy };
    }
}

typedef struct {
    long rollbacks;
    long replay_steps;
    long predictions;
    long correct;
    uint64_t final_hash;
} run_res_t;

/* mode: 0 = stock dead-reckoning, 1 = neural+cost (committed model), 2 = pure repeat-last */
static run_res_t run_match(const frame_in_t *remote, const int *arrive, int n_frames, int delay,
                           const int32_t *weights, int mode, int oracle_on_time) {
    g_state.state_hash = 14695981039346656037ULL;
    g_state.frame = 0;
    memset(g_cur_ctrl, 0, sizeof(g_cur_ctrl));
    g_replay_steps_executed = 0;
    g_in_replay = 0;

    kn_rollback_init(12, delay, 0, 2);
    kn_set_true_rollback(1);
    if (mode == 1 && weights) {
        memcpy(kn_neural_predictor_buffer(), weights, 692 * sizeof(int32_t));
        kn_configure_neural_predictor(692);
    } else if (mode == 2) {
        /* Pure repeat-last policy: force action 5 (main=hold-last [1], C-stick=hold-last [1<<2], buttons=keep [0]).
         * Note: in origin/main kn_rollback.c, kn_neural_predict runs before kn_cost_predict; here we disable
         * cost motion by setting action 5 bias = 50000 and running with a separate repeat-last binary below. */
        int32_t rl[692] = {0};
        rl[12 * 23 + 32 * 12 + 5] = 50000;
        memcpy(kn_neural_predictor_buffer(), rl, sizeof(rl));
        kn_configure_neural_predictor(692);
    } else {
        kn_configure_neural_predictor(0);
    }

    int next_feed = 0;
    int total_ticks = n_frames + delay;
    for (int f = 0; f < total_ticks; ++f) {
        if (oracle_on_time) {
            int tag = f - delay;
            if (tag >= 0 && tag < n_frames) {
                kn_feed_input(1, tag, remote[tag].buttons, remote[tag].lx, remote[tag].ly, remote[tag].cx, remote[tag].cy);
            }
        } else {
            while (next_feed < n_frames && arrive[next_feed] <= f) {
                kn_feed_input(1, next_feed, remote[next_feed].buttons, remote[next_feed].lx,
                              remote[next_feed].ly, remote[next_feed].cx, remote[next_feed].cy);
                next_feed++;
            }
        }
        int safety = 0;
        while (safety++ < 32) {
            g_in_replay = 1;
            int action = kn_pre_tick(0, 0, 0, 0, 0, 0);
            if (action == 2) {
                retro_run();
                kn_post_tick();
                continue;
            }
            g_in_replay = 0;
            if (action == 0) {
                int b = 0, lx = 0, ly = 0, cx = 0, cy = 0;
                int af = f - delay;
                if (af >= 0 && kn_get_input(1, af, &b, &lx, &ly, &cx, &cy)) {
                    kn_write_controller(1, b, lx, ly, cx, cy);
                } else {
                    kn_write_controller(1, 0, 0, 0, 0, 0);
                }
                retro_run();
                kn_post_tick();
            }
            break;
        }
    }

    run_res_t r = {
        kn_get_rollback_count(),
        g_replay_steps_executed,
        kn_get_prediction_count(),
        kn_get_correct_predictions(),
        g_state.state_hash,
    };
    kn_rollback_shutdown();
    return r;
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    FILE *fp = fopen(argv[1], "rb");
    if (!fp) return 2;
    int32_t weights[692];
    if (fread(weights, sizeof(int32_t), 692, fp) != 692) { fclose(fp); return 2; }
    fclose(fp);

    const int n_frames = 3600;
    const int delay = 2;
    frame_in_t *remote = calloc(n_frames, sizeof(frame_in_t));
    int *arrive = calloc(n_frames, sizeof(int));

    const char *names[] = { "mixed_smash", "smooth_ramps", "button_taps", "held_inputs", "adversarial" };
    const int counts[] = { 12, 6, 6, 6, 6 };

    printf("{\"workloads\":{");
    for (int reg = 0; reg < 5; ++reg) {
        long rl_rb = 0, rl_st = 0, rl_pr = 0, rl_co = 0;
        long st_rb = 0, st_st = 0, st_pr = 0, st_co = 0;
        long nn_rb = 0, nn_st = 0, nn_pr = 0, nn_co = 0;
        int det_ok = 0;

        for (int i = 0; i < counts[reg]; ++i) {
            uint64_t seed = 50001ULL + (uint64_t)reg * 1000ULL + (uint64_t)i * 37ULL;
            gen_workload(seed, reg, remote, arrive, n_frames, delay);
            run_res_t oracle = run_match(remote, arrive, n_frames, delay, NULL, 0, 1);
            run_res_t rlast  = run_match(remote, arrive, n_frames, delay, NULL, 2, 0);
            run_res_t stock  = run_match(remote, arrive, n_frames, delay, NULL, 0, 0);
            run_res_t neural = run_match(remote, arrive, n_frames, delay, weights, 1, 0);

            if (rlast.final_hash == oracle.final_hash &&
                stock.final_hash == oracle.final_hash &&
                neural.final_hash == oracle.final_hash) det_ok++;
            rl_rb += rlast.rollbacks; rl_st += rlast.replay_steps; rl_pr += rlast.predictions; rl_co += rlast.correct;
            st_rb += stock.rollbacks; st_st += stock.replay_steps; st_pr += stock.predictions; st_co += stock.correct;
            nn_rb += neural.rollbacks; nn_st += neural.replay_steps; nn_pr += neural.predictions; nn_co += neural.correct;
        }
        printf("%s\"%s\":{\"matches\":%d,\"determinism_ok\":%d,"
               "\"repeat_last\":{\"rollbacks\":%ld,\"replay_steps\":%ld,\"predictions\":%ld,\"correct\":%ld},"
               "\"stock\":{\"rollbacks\":%ld,\"replay_steps\":%ld,\"predictions\":%ld,\"correct\":%ld},"
               "\"neural\":{\"rollbacks\":%ld,\"replay_steps\":%ld,\"predictions\":%ld,\"correct\":%ld}}",
               reg ? "," : "", names[reg], counts[reg], det_ok,
               rl_rb, rl_st, rl_pr, rl_co,
               st_rb, st_st, st_pr, st_co,
               nn_rb, nn_st, nn_pr, nn_co);
    }
    printf("}}\n");
    free(remote);
    free(arrive);
    return 0;
}
"""


def _compile_and_run(raw_weights: bytes, *, strip_cost: bool = False) -> dict:
    with tempfile.TemporaryDirectory(prefix="kn_bench_") as tmp:
        tmp_path = Path(tmp)
        src_dir = tmp_path / "src"
        src_dir.mkdir()
        for name in (
            "kn_rollback.c",
            "kn_rollback.h",
            "kn_gameplay_addrs.h",
            "kn_prediction_policy.h",
            "kn_neural_prediction.h",
            "kn_cost_prediction.h",
        ):
            shutil.copy(ROLLBACK_SRC / name, src_dir / name)

        # Enable the __EMSCRIPTEN__ predictor hooks natively by defining a stub EMSCRIPTEN_KEEPALIVE
        rb_c = (src_dir / "kn_rollback.c").read_text(encoding="utf-8")
        rb_c = "#define EMSCRIPTEN_KEEPALIVE\n" + rb_c
        rb_c = rb_c.replace("#ifdef __EMSCRIPTEN__\n#include <emscripten.h>", "#if 1")
        rb_c = rb_c.replace("#elif defined(__EMSCRIPTEN__)", "#elif 1")
        rb_c = rb_c.replace(
            '#ifdef __EMSCRIPTEN__\n#include "kn_cost_prediction.h"', '#if 1\n#include "kn_cost_prediction.h"'
        )
        rb_c = rb_c.replace("#ifdef __EMSCRIPTEN__\n    kn_cost_history", "#if 1\n    kn_cost_history")
        rb_c = rb_c.replace(
            "#ifdef __EMSCRIPTEN__\n    memset(rb.stick_prediction", "#if 1\n    memset(rb.stick_prediction"
        )
        rb_c = rb_c.replace(
            "#ifdef __EMSCRIPTEN__\n    memset(&rb.stick_prediction", "#if 1\n    memset(&rb.stick_prediction"
        )
        rb_c = rb_c.replace(
            "#ifdef __EMSCRIPTEN__\n        if (kn_neural_enabled)", "#if 1\n        if (kn_neural_enabled)"
        )
        if strip_cost:
            rb_c = rb_c.replace("kn_cost_predict(&rb.stick_prediction[s], tag, last, previous, old, &p);", "")
        (src_dir / "kn_rollback.c").write_text(rb_c, encoding="utf-8")

        probe_script = REPO_ROOT / "build" / "inject-rb-probes.py"
        if probe_script.exists():
            subprocess.run(
                ["python3", str(probe_script), str(src_dir)],
                check=True,
                stdout=subprocess.DEVNULL,
            )
        bench_c = tmp_path / "bench.c"
        bench_c.write_text(BENCH_C, encoding="utf-8")
        weights_bin = tmp_path / "weights.bin"
        weights_bin.write_bytes(raw_weights)
        exe = tmp_path / "bench"

        subprocess.run(
            ["cc", "-O2", "-I", str(src_dir), str(src_dir / "kn_rollback.c"), str(bench_c), "-o", str(exe)],
            check=True,
        )
        res = subprocess.run([str(exe), str(weights_bin)], check=True, capture_output=True, text=True)
        return json.loads(res.stdout)


def main() -> int:
    artifact = json.loads(MODEL_PATH.read_text(encoding="utf-8"))
    raw = base64.b64decode(artifact["model_b64"], validate=True)
    if len(raw) != 692 * 4:
        raise RuntimeError(f"Invalid model byte length: {len(raw)}")

    # Run once with cost specialist stripped to get pure Repeat-Last (no cost specialist),
    # and once with the full shipped runtime (Neural + Cost-Aware).
    pure_rl = _compile_and_run(raw, strip_cost=True)
    full = _compile_and_run(raw, strip_cost=False)

    print(f"Model: {artifact['sha256'][:16]}... ({artifact['profile']['source']})")
    print(
        f"{'Workload':<13} {'Det':<6} {'Repeat-Last':>11} {'Stock(DR)':>11} {'Neural+Cost':>11} "
        f"{'vs R-Last':>10} {'vs Stock':>10}   {'Acc (RL / Stk / N+C)'}"
    )
    print("-" * 108)
    for name, w in full["workloads"].items():
        rl = pure_rl["workloads"][name]["repeat_last"]
        st = w["stock"]
        nn = w["neural"]
        vs_rl = (nn["replay_steps"] - rl["replay_steps"]) / max(1, rl["replay_steps"]) * 100.0
        vs_st = (nn["replay_steps"] - st["replay_steps"]) / max(1, st["replay_steps"]) * 100.0
        rl_acc = rl["correct"] / max(1, rl["predictions"]) * 100.0
        st_acc = st["correct"] / max(1, st["predictions"]) * 100.0
        nn_acc = nn["correct"] / max(1, nn["predictions"]) * 100.0
        print(
            f"{name:<13} {w['determinism_ok']}/{w['matches']:<4} "
            f"{rl['replay_steps']:>11} {st['replay_steps']:>11} {nn['replay_steps']:>11} "
            f"{vs_rl:+9.1f}% {vs_st:+9.1f}%   "
            f"{rl_acc:4.1f}% / {st_acc:4.1f}% / {nn_acc:4.1f}%"
        )
        if w["determinism_ok"] != w["matches"]:
            print(f"FAIL: determinism mismatch in {name}!", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
