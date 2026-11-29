/*
 * Offline driver for the unmodified Rollback input, prediction, and replay
 * paths. The serializer holds a small deterministic controller checksum
 * instead of game memory. ROM correctness and pacing are measured in-game.
 */
#include "kn_rollback.h"
#include "kn_prediction_policy.h"

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static uint64_t state;
static int controllers[4][5];
static int delay_frames;
static int label_first, label_count;
static const int *labels;
static uint64_t support[KN_POLICY_BUCKETS];
static uint64_t exact[KN_POLICY_BUCKETS][KN_POLICY_ACTIONS];
static uint8_t policy[KN_POLICY_BUCKETS];
static int policy_enabled;
static int deep_rollbacks, replay_steps;

int kn_headless;
int kn_normalize_events_flag;
uint_fast8_t softfloat_roundingMode;
uint_fast8_t softfloat_exceptionFlags;

size_t retro_serialize_size(void) { return sizeof(state); }
bool retro_serialize(void *dest, size_t size) {
    if (size != sizeof(state)) return false;
    memcpy(dest, &state, size);
    return true;
}
bool retro_unserialize(const void *source, size_t size) {
    if (size != sizeof(state)) return false;
    memcpy(&state, source, size);
    return true;
}
void retro_run(void) {
    for (int slot = 0; slot < 4; ++slot)
        for (int field = 0; field < 5; ++field)
            state = (state ^ (uint32_t)controllers[slot][field]) * UINT64_C(1099511628211);
}
void emscripten_mainloop(void) { retro_run(); }
void kn_write_controller(int slot, int buttons, int lx, int ly, int cx, int cy) {
    const int input[5] = {buttons, lx, ly, cx, cy};
    memcpy(controllers[slot], input, sizeof(input));
}
void kn_set_headless(int enabled) { kn_headless = enabled; }
void kn_set_frame_time(double ms) { (void)ms; }
void kn_reset_audio(void) {}
void kn_normalize_event_queue(void) {}
void *kn_get_rdram_ptr(void) { return NULL; }
uint32_t kn_get_rdram_size(void) { return 0; }
uint32_t kn_sync_read_cpu(uint8_t *buffer, uint32_t size) { (void)buffer; (void)size; return 0; }
int kn_sync_write_cpu(const uint8_t *buffer, uint32_t size) { (void)buffer; (void)size; return -1; }
void kn_pack_hidden_state_impl(uint32_t *out) { memset(out, 0, 18 * sizeof(*out)); }
void kn_restore_hidden_state_impl(const uint32_t *in) { (void)in; }
uint32_t kn_get_hidden_state_fingerprint_impl(void) { return 0; }
int kn_hle_state_size(void) { return 1; }
void kn_hle_save_to(uint8_t *destination) { *destination = 0; }
void kn_hle_restore_from(const uint8_t *source) { (void)source; }

void kn_training_start(int max_frames, int delay, int receiver, int first_frame, int true_mode) {
    state = UINT64_C(14695981039346656037);
    memset(controllers, 0, sizeof(controllers));
    delay_frames = delay;
    labels = NULL;
    label_count = 0;
    deep_rollbacks = replay_steps = 0;
    kn_rollback_init(max_frames, delay, receiver, 4);
    kn_set_true_rollback(true_mode);
    kn_set_frame(first_frame);
}

int kn_training_hold(int frame_adv) {
    return kn_pre_tick(0, 0, 0, 0, 0, frame_adv) == 3;
}

int kn_training_replay(int frame_adv) {
    int before = kn_get_rollback_count();
    int step = kn_pre_tick(0, 0, 0, 0, 0, frame_adv);
    if (step != 2) return -1;
    if (kn_get_rollback_count() > before && kn_get_replay_depth() >= 6) ++deep_rollbacks;
    ++replay_steps;
    int frame = kn_get_frame();
    retro_run();
    kn_post_tick();
    return frame;
}

int kn_training_forward(int frame, int frame_adv, int buttons, int lx, int ly, int cx, int cy) {
    if (kn_get_frame() != frame) return -1;
    if (kn_pre_tick(buttons, lx, ly, cx, cy, frame_adv) != 0) return -1;
    int tag = frame - delay_frames;
    for (int slot = 0; slot < 4; ++slot) {
        int value[5] = {0};
        if (tag >= 0) kn_get_input(slot, tag, &value[0], &value[1], &value[2], &value[3], &value[4]);
        kn_write_controller(slot, value[0], value[1], value[2], value[3], value[4]);
    }
    retro_run();
    return kn_post_tick();
}

uint64_t kn_training_checksum(void) { return state; }

int kn_training_deep(void) { return deep_rollbacks; }
int kn_training_steps(void) { return replay_steps; }
int kn_training_policy_size(void) { return KN_POLICY_BUCKETS; }

void kn_training_reset_fit(void) {
    memset(support, 0, sizeof(support));
    memset(exact, 0, sizeof(exact));
    labels = NULL;
}

void kn_training_labels(int first, int length, const int *words) {
    label_first = first;
    label_count = length;
    labels = words;
}

int kn_training_set_policy(const uint8_t *bytes, int length) {
    if (length == 0) {
        policy_enabled = 0;
        return 1;
    }
    if (!bytes || length != KN_POLICY_BUCKETS) return 0;
    for (int i = 0; i < length; ++i)
        if (bytes[i] >= KN_POLICY_ACTIONS) return 0;
    memcpy(policy, bytes, sizeof(policy));
    policy_enabled = 1;
    labels = NULL;
    return 1;
}

int kn_training_export_policy(uint8_t *out, int length) {
    if (!out || length != KN_POLICY_BUCKETS) return 0;
    for (int bucket = 0; bucket < KN_POLICY_BUCKETS; ++bucket) {
        int best = 0;
        if (support[bucket] >= 32) {
            for (int action = 1; action < KN_POLICY_ACTIONS; ++action)
                if (exact[bucket][action] > exact[bucket][best]) best = action;
            if (exact[bucket][best] - exact[bucket][0] < 4) best = 0;
        }
        out[bucket] = (uint8_t)best;
    }
    return 1;
}

void kn_training_predict(int slot, int tag, int last_tag, int previous_tag,
                         const int *last, const int *previous, int *prediction) {
    if (!labels && !policy_enabled) return;
    int bucket = kn_policy_index(tag, last_tag, previous_tag, last, previous);
    int values[KN_POLICY_WORDS];
    if (policy_enabled) {
        int action = policy[bucket];
        if (action != 0) {
            kn_policy_apply(action, last, prediction, values);
            memcpy(prediction, values, sizeof(values));
        }
    } else if (tag >= label_first && tag - label_first < label_count) {
        size_t position = ((size_t)(tag - label_first) * KN_POLICY_SLOTS + (size_t)slot) * KN_POLICY_WORDS;
        const int *authored = labels + position;
        ++support[bucket];
        for (int action = 0; action < KN_POLICY_ACTIONS; ++action) {
            kn_policy_apply(action, last, prediction, values);
            if (memcmp(values, authored, sizeof(values)) == 0) ++exact[bucket][action];
        }
    }
}
