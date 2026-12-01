#ifndef KN_PREDICTION_POLICY_H
#define KN_PREDICTION_POLICY_H

#include <stdint.h>

#define KN_POLICY_BUCKETS (5 * 5 * 5 * 3 * 2)
#define KN_POLICY_ACTIONS 32
#define KN_POLICY_WORDS 5
#define KN_POLICY_SLOTS 4

static inline int kn_policy_magnitude(int x, int y) {
    int ax = x < 0 ? -x : x;
    int ay = y < 0 ? -y : y;
    return ax > ay ? ax : ay;
}

/* Centered, unchanged, inward, outward, or direction changed. */
static inline int kn_policy_motion(const int *last, const int *previous) {
    if (last[0] == 0 && last[1] == 0) return 0;
    if (last[0] == previous[0] && last[1] == previous[1]) return 1;
    int now = kn_policy_magnitude(last[0], last[1]);
    int before = kn_policy_magnitude(previous[0], previous[1]);
    return now < before ? 2 : now > before ? 3 : 4;
}

static inline int kn_policy_index(int tag, int last_tag, int previous_tag, const int *last, const int *previous) {
    int age = tag - last_tag;
    int horizon = age <= 0 ? 0 : age <= 2 ? age : age <= 4 ? 3 : 4;
    int buttons = last[0] == 0 ? 0 : last[0] == previous[0] ? 1 : 2;
    int after_gap = last_tag - previous_tag > 1;
    int main_stick = kn_policy_motion(last + 1, previous + 1);
    int secondary = kn_policy_motion(last + 3, previous + 3);
    return (((horizon * 5 + main_stick) * 5 + secondary) * 3 + buttons) * 2 + after_gap;
}

static inline int kn_policy_axis(int action, int last, int baseline) {
    switch (action) {
        case 1: return last;
        case 2: return 0;
        case 3: return (last + baseline) / 2;
        default: return baseline;
    }
}

/* Action 0 is exactly the core's existing prediction. */
static inline void kn_policy_apply(int action, const int *last, const int *baseline, int *out) {
    out[0] = (action & 16) ? 0 : baseline[0];
    out[1] = kn_policy_axis(action & 3, last[1], baseline[1]);
    out[2] = kn_policy_axis(action & 3, last[2], baseline[2]);
    out[3] = kn_policy_axis((action >> 2) & 3, last[3], baseline[3]);
    out[4] = kn_policy_axis((action >> 2) & 3, last[4], baseline[4]);
}
#endif
