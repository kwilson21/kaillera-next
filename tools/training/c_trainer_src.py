"""Embedded C11 trainer source for the standalone v2 neural input predictor (<=500 LOC split)."""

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
    if (*ns >= *cap) {
        size_t new_cap = (*cap == 0) ? 8192 : (*cap * 2);
        sample_t *nb = realloc(*samples, new_cap * sizeof(sample_t));
        if (!nb) { fprintf(stderr, "FATAL: OOM allocating samples\n"); free(*samples); *samples = NULL; *cap = 0; exit(1); }
        *samples = nb;
        *cap = new_cap;
    }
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
    if (!buf) { fclose(fp); return NULL; }
    *count = fread(buf, sizeof(real_record_t), n, fp); fclose(fp); return buf;
}

static int32_t round_clamp(double x, long long lo, long long hi, bool *ok) {
    if (!isfinite(x)) { *ok = false; return 0; }
    if (x <= (double)lo) return (int32_t)lo;
    if (x >= (double)hi) return (int32_t)hi;
    return (int32_t)llround(x);
}

int main(int argc, char **argv) {
    if (argc < 16) return 2;
    profile_t prof; double acc = 0.0;
    for (int i = 0; i < 6; ++i) { acc += atof(argv[1 + i]); prof.depth_cdf[i] = acc; } if (!isfinite(acc) || acc <= 0.0) return 2; for (int i = 0; i < 6; ++i) prof.depth_cdf[i] /= acc;
    acc = 0.0; for (int i = 0; i < 4; ++i) { acc += atof(argv[7 + i]); prof.gap_cdf[i] = acc; } if (!isfinite(acc) || acc <= 0.0) return 2; for (int i = 0; i < 4; ++i) prof.gap_cdf[i] /= acc;
    prof.btn_rate = atof(argv[11]); prof.snap_rate = atof(argv[12]); prof.ramp_rate = atof(argv[13]);
    prof.hold_rate = atof(argv[14]); prof.cstick_rate = atof(argv[15]);
    prof.idle_frac = (argc > 16) ? atof(argv[16]) : 0.18; prof.mean_hold = (argc > 17) ? atof(argv[17]) : 6.5;
    if (!isfinite(prof.mean_hold) || prof.mean_hold <= 0.0 || prof.mean_hold > 1000.0) {
        fprintf(stderr, "FATAL: invalid mean_hold\n");
        return 2;
    }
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
    if (init_seed == 0) init_seed = 0x51a5464ULL;
    if (epochs < 1) epochs = 1;
    if (!isfinite(base_lr) || base_lr <= 0.0 || !isfinite(wrong_alpha) || wrong_alpha <= 0.0 ||
        !isfinite(l2_reg) || l2_reg < 0.0 || !isfinite(s1) || s1 != 1024.0 || !isfinite(s2) || s2 <= 0.0 ||
        !isfinite(train_frac) || train_frac <= 0.0 || train_frac > 1.0) {
        fprintf(stderr, "FATAL: invalid training hyperparameter (s1 must be 1024.0 for core parity)\n");
        return 2;
    }
    if (ste_epochs < 0) ste_epochs = 0;

    const int n_frames = 2400; kn_input_t *frames = calloc((size_t)n_frames, sizeof(kn_input_t));
    int *ages = calloc((size_t)n_frames, sizeof(int)), *gaps = calloc((size_t)n_frames, sizeof(int));
    size_t cap = 65536, ns = 0, real_added = 0, synth_added = 0, n_rt = 0, n_re = 0;
    sample_t *samples = calloc(cap, sizeof(sample_t)); real_record_t *rtrain = load_real_bin(train_path, &n_rt), *rtest = load_real_bin(test_path, &n_re);
    if (!frames || !ages || !gaps || !samples) { free(rtrain); free(rtest); free(samples); free(frames); free(ages); free(gaps); return 1; }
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
    const double margin = (double)KN_NEURAL_SCORE_MARGIN / (256.0 * s2); int step = 0; bool fin_ok = true;
    for (int ep = 0; ep < epochs; ++ep) {
        double lr = base_lr * 0.5 * (1.0 + cos(3.141592653589793 * (double)ep / (double)epochs));
        int use_ste = (ste_epochs > 0 && ep >= epochs - ste_epochs);
        if (active_ns > 1) for (size_t i = active_ns - 1; i > 0; --i) { size_t j = (size_t)(rng_next(&ir) % (i + 1)); sample_t tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp; }
        for (size_t st = 0; st < active_ns; st += 512) {
            size_t en = st + 512; if (en > active_ns) en = active_ns; double inv_b = 1.0 / (double)(en - st); memset(&grad, 0, sizeof(grad));
            const mlp_t *fw = &net;
            if (use_ste) {
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    for (int j = 0; j < KN_NEURAL_FEATURES; ++j) fnet.w1[h][j] = (double)round_clamp(net.w1[h][j] * s1, -30000, 30000, &fin_ok) / s1;
                    fnet.b1[h] = (double)round_clamp(net.b1[h] * s1 * 64.0, -(1LL << 19), (1LL << 19), &fin_ok) / (s1 * 64.0);
                }
                for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) {
                    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) fnet.w2[a][h] = (double)round_clamp(net.w2[a][h] * s2, -30000, 30000, &fin_ok) / s2;
                    fnet.b2[a] = (double)round_clamp(net.b2[a] * s2 * 256.0, -(1LL << 19), (1LL << 19), &fin_ok) / (s2 * 256.0);
                }
                if (!fin_ok) { fprintf(stderr, "FATAL: non-finite weight during STE\n"); return 1; }
                fw = &fnet;
            }
            for (size_t i = st; i < en; ++i) {
                const sample_t *s = &samples[i]; double x[KN_NEURAL_FEATURES], hp[KN_NEURAL_HIDDEN], ha[KN_NEURAL_HIDDEN];
                for (int j = 0; j < KN_NEURAL_FEATURES; ++j) x[j] = (double)s->feat[j] / 64.0;
                for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) {
                    double z = fw->b1[h]; for (int j = 0; j < KN_NEURAL_FEATURES; ++j) z += fw->w1[h][j] * x[j];
                    hp[h] = z; ha[h] = z < 0.0 ? 0.0 : (z > 2.0 ? 2.0 : z);
                }
                double logits[KN_NEURAL_ACTIONS], ml = -INFINITY, pr[KN_NEURAL_ACTIONS], ps = 0.0;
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
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) for (int j = 0; j < KN_NEURAL_FEATURES; ++j) words[idx++] = round_clamp(net.w1[h][j] * s1, -30000, 30000, &fin_ok);
    for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) words[idx++] = round_clamp(net.b1[h] * s1 * 64.0, -(1LL << 19), (1LL << 19), &fin_ok);
    for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) for (int h = 0; h < KN_NEURAL_HIDDEN; ++h) words[idx++] = round_clamp(net.w2[a][h] * s2, -30000, 30000, &fin_ok);
    int b2_base = idx;
    for (int a = 0; a < KN_NEURAL_ACTIONS; ++a) words[idx++] = round_clamp(net.b2[a] * s2 * 256.0, -(1LL << 19), (1LL << 19), &fin_ok);
    if (!fin_ok) { fprintf(stderr, "FATAL: non-finite trained weight\n"); return 1; }
    if (rl_bias_shift != 0) {
        long long shifted = (long long)words[b2_base + RL_ACTION] + (long long)rl_bias_shift;
        words[b2_base + RL_ACTION] = (int32_t)(shifted < -(1LL << 19) ? -(1LL << 19) : shifted > (1LL << 19) ? (1LL << 19) : shifted);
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
