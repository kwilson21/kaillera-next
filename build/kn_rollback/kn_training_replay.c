/*
 * Offline driver for the unmodified Rollback input, prediction, and replay
 * paths. The serializer holds a small deterministic controller checksum
 * instead of game memory. ROM correctness and pacing are measured in-game.
 */
#include "kn_rollback.h"

#include <stdbool.h>
#include <stdint.h>
#include <string.h>

static uint64_t state;
static int controllers[4][5];
static int delay_frames;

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
    kn_rollback_init(max_frames, delay, receiver, 4);
    kn_set_true_rollback(true_mode);
    kn_set_frame(first_frame);
}

int kn_training_hold(int frame_adv) {
    return kn_pre_tick(0, 0, 0, 0, 0, frame_adv) == 3;
}

int kn_training_replay(int frame_adv) {
    int step = kn_pre_tick(0, 0, 0, 0, 0, frame_adv);
    if (step != 2) return -1;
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
