/*
 * kn_rollback.c — C-level rollback engine for kaillera-next.
 *
 * Manages a save state ring buffer, input prediction, and amortized replay.
 * Normal frame stepping is done by JS (writeInputToMemory + stepOneFrame).
 * Replay on misprediction is done in C via retro_run (synchronous thanks to
 * ASYNCIFY_REMOVE in the build). Amortized: 1 replay frame per tick to
 * avoid exceeding the 16.67ms frame budget.
 *
 * C manages: state ring, input ring (frame-tagged), prediction tracking,
 * misprediction detection, replay via retro_run, per-frame setup (frame
 * time, audio reset, RNG seed sync).
 *
 * JS manages: normal frame step (EJS runner), input send/receive (WebRTC),
 * audio playback, overlay, screenshot capture.
 */

#include "kn_rollback.h"
#ifdef KN_ENABLE_HASH_REGISTRY
#include "kn_hash_registry.h"
#define KN_HASH_REGISTRY_POST_TICK(frame, in_replay) kn_hash_registry_post_tick((frame), (in_replay))
#define KN_HASH_ON_REPLAY_ENTER(frame) kn_hash_on_replay_enter((frame))
#define KN_HASH_ON_REPLAY_EXIT(frame) kn_hash_on_replay_exit((frame))
#else
#define KN_HASH_REGISTRY_POST_TICK(frame, in_replay) ((void)(frame), (void)(in_replay), 0)
#define KN_HASH_ON_REPLAY_ENTER(frame) ((void)(frame))
#define KN_HASH_ON_REPLAY_EXIT(frame) ((void)(frame))
#endif
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdarg.h>
#include <stdbool.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif
#include "kn_neural_prediction.h"

/* Global flag: when set, gen_interrupt() in the core skips non-essential
 * interrupts during rollback replay. Defined here so both kn_rollback.c
 * and the patched interrupt.c can reference it. */
int kn_replay_freeze_interrupts = 0;

/* Forward declarations from libretro API.
 * retro_run is excluded from asyncify via ASYNCIFY_REMOVE. */
extern size_t retro_serialize_size(void);
extern bool retro_serialize(void *data, size_t size);
extern bool retro_unserialize(const void *data, size_t size);
extern void retro_run(void);

/* RetroArch's emscripten_mainloop — the EXACT function the EJS runner calls.
 * Calling this from C ensures replay uses the IDENTICAL code path as normal
 * play: emscripten_mainloop → runloop_iterate → core_run → retro_run, plus
 * task_queue_check after. Same as lockstep frame step. */
extern void emscripten_mainloop(void);

/* Forward declarations: kn_sync_read/write (zero-malloc state capture).
 * These write directly to the provided buffer — no intermediate malloc.
 * retro_serialize calls savestates_save_m64p which mallocs 16MB internally,
 * causing WASM heap growth and non-deterministic behavior on mobile. */
extern uint32_t kn_sync_read(uint8_t *buf, uint32_t max_size);
extern int kn_sync_write(const uint8_t *buf, uint32_t size);
extern uint32_t kn_sync_read_cpu(uint8_t *buf, uint32_t max_size);
extern int kn_sync_write_cpu(const uint8_t *buf, uint32_t size);
extern void *kn_get_rdram_ptr(void);
extern uint32_t kn_get_rdram_size(void);

/* Forward declaration: write full controller input for a slot. */
extern void kn_write_controller(int slot, int buttons, int lx, int ly, int cx, int cy);

/* Forward declaration: headless mode flag (skip presentation in retro_run). */
extern int kn_headless;
extern void kn_set_headless(int enable);

/* Forward declarations: per-frame setup (from RetroArch deterministic timing patch) */
extern void kn_set_frame_time(double time_ms);
extern void kn_reset_audio(void);

/* Forward declaration: RDRAM hash for determinism self-test */
extern uint32_t kn_sync_hash(void);

/* Forward declaration: RF5 live gameplay hash (defined later). */
uint32_t kn_live_gameplay_hash(void);

/* Hidden emulator/plugin state that retro_serialize does not fully cover.
 * These are captured per ring slot so rollback restores the RDRAM snapshot,
 * SoftFloat flags, core timing residue, and RSP HLE plugin state from the
 * same logical frame. */
#define KN_HIDDEN_STATE_WORDS 18
extern void kn_pack_hidden_state_impl(uint32_t *out);
extern void kn_restore_hidden_state_impl(const uint32_t *in);
extern int kn_hle_state_size(void);
extern void kn_hle_save_to(uint8_t *buf);
extern void kn_hle_restore_from(const uint8_t *buf);

/* Forward declaration: SoftFloat globals (not in retro_serialize — saved
 * alongside ring buffer snapshots by sf_pack/sf_restore below).
 * Type must match softfloat.h: uint_fast8_t (1 byte on WASM). */
#include <stdint.h>
extern uint_fast8_t softfloat_roundingMode;
extern uint_fast8_t softfloat_exceptionFlags;

/* ── Taint tracking ─────────────────────────────────────────────────
 * Level-2 mark-and-sweep taint map for RDRAM. Any RDRAM byte written by a
 * subsystem known to be non-deterministic cross-device (RSP HLE audio DMAs,
 * GLideN64 framebuffer copybacks, anything else we discover) is flagged by
 * calling kn_taint_rdram(addr, size). kn_game_state_hash() then skips any
 * 64KB block with a set flag, giving us a hash over deterministic state
 * only. Never cleared — once tainted, a block stays tainted for the session.
 *
 * 8 MB RDRAM / 64 KB = 128 blocks. One byte per block for simplicity. */
#define KN_TAINT_BLOCKS 128
#define KN_TAINT_BLOCK_SHIFT 16   /* 64 KB per block */
#define KN_FNV1A_OFFSET 2166136261u
#define KN_FNV1A_PRIME 16777619u
uint8_t kn_rdram_taint[KN_TAINT_BLOCKS] = {0};

/* Set by savestates_save_m64p — byte offset of dev->rdram.dram inside the
 * serialized save buffer. Used by kn_game_state_hash to skip tainted blocks
 * when iterating the saved RDRAM region. */
size_t kn_rdram_offset_in_state = 0;

/* Option X-2: Skip the post-RDRAM section of the savestate when computing
 * kn_game_state_hash. The post-RDRAM section contains cycle-clock-derived
 * state (cp0 count, event queue, fb tracker dirty pages) that drifts
 * across peers even when game logic is identical. Set by kn_rollback_init
 * once the rollback engine is in use. Never cleared. */
int kn_skip_post_rdram_in_hash = 0;

#define KN_STATE_BACKEND_RETRO 0
#define KN_STATE_BACKEND_SPLIT_RDRAM 1
#define KN_SPLIT_CPU_STATE_CAPACITY (64 * 1024)

/* Experimental #9-adjacent backend. Default remains retro_serialize. JS may
 * request split-RDRAM before kn_rollback_init; the request survives
 * kn_rollback_shutdown because init memset() clears rb. */
static int kn_requested_state_backend = KN_STATE_BACKEND_RETRO;

/* Phase A2 user-controlled toggles. Stored OUTSIDE rb so they survive
 * kn_rollback_init / kn_rollback_shutdown cycles. The rb struct mirrors
 * them at init time so the hot path doesn't have to indirect.
 *
 * delta_save_enabled: always-on dirty-mask compute (cheap, used by sparse + debug).
 * delta_restore_enabled: chain-walk restore (works with both full + sparse slots).
 * delta_validate_enabled: parallel-run full restore + hash compare to detect bugs.
 * delta_save_sparse_enabled: NEW (Phase A3). Save writes only dirty blocks to
 *   slot — slot becomes a sparse store. baseline_rdram backstops blocks not
 *   in the chain. Hash funcs + Mode 2 worker exposure use a reconstructor.
 *   Default OFF until validated. */
/* 2026-05-07: User reports visual glitches after ~280 rollbacks in real
 * demo even with sparse OFF (i.e., delta restore + full saves). The
 * Phase A2 validation harness reported 0 byte-mismatches in shorter
 * runs, but real gameplay surfaces issues at longer time horizons —
 * same lesson as feedback_validation_passes_glitches_remain.md applies
 * to delta RESTORE too, not just sparse SAVE. Defaulting delta_restore
 * OFF until the cause is properly understood. The save-side dirty mask
 * compute stays ON (cheap, useful for stats and any future delta work). */
static int kn_user_delta_save_enabled = 1;
static int kn_user_delta_restore_enabled = 0;
static int kn_user_delta_validate_enabled = 0;
/* Phase A3 sparse-save: OFF by default. Validation harness reported 0
 * mismatches in 2-min Playwright runs at anchor_interval=2, but real
 * gameplay surfaced visual glitches the harness didn't catch — the
 * harness only verifies bit-equivalent RDRAM after restore, not the
 * downstream renderer/audio invariants that depend on save-time state.
 * Likely a similar class of issue to the original taint-skip dead end:
 * tainted regions need to be RESTORE-consistent with non-tainted ones,
 * and sparse save + chain-walk reconstruction can leave them in mixed
 * states that pass byte-equality but break GLideN64 / RSP HLE assumptions.
 * Keep the toggle for future experimentation; don't default ON. */
static int kn_user_delta_save_sparse_enabled = 0;

/* Mode 2 apply experiment (2026-05-07). Toggle controlling whether
 * kn_apply_split_state_partial_with_aux skips tainted blocks.
 *
 * 1 = legacy skip-all-tainted (DEFAULT). Preserves audio FIFO timing AND
 *     OS-critical state (thread stacks at 0x20000, OS kernel at 0x40000).
 *     But leaves renderer-relevant bytes inconsistent → vertex buffer
 *     flood + freeze on Mode 2 dispatch.
 *
 * 0 = apply EVERYTHING. Tested 2026-05-07: causes emulator reset because
 *     overwriting OS thread stacks with worker's slightly-different values
 *     corrupts kernel state. Confirms the "narrow apply_skip subset"
 *     approach (Option 3) is the only viable path: skip OS/audio-critical
 *     blocks, apply renderer-relevant blocks. Requires per-block decomp
 *     classification — multi-day work. Toggle stays for future iteration. */
static int kn_user_apply_skip_tainted = 1;

/* Deferred-rollback mode flag (Mode 2 deferred / "true GGPO with worker").
 * When set, kn_pre_tick observes pending_rollback but does NOT execute the
 * rewind+replay branch; main keeps predicting forward while JS dispatches
 * the replay to the shadow worker. The flag is global (not in rb struct)
 * so that kn_rollback_shutdown / kn_rollback_init don't reset it; JS owns
 * the lifecycle (set on dispatch, clear after apply+converge). */
static int rb_deferred_rollback_flag = 0;
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_deferred_rollback(int enable) {
    rb_deferred_rollback_flag = enable ? 1 : 0;
}
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_deferred_rollback(void) {
    return rb_deferred_rollback_flag;
}

static uint32_t kn_fnv1a_stride(uint32_t hash, const uint8_t *data, size_t len, size_t stride) {
    if (!data || stride == 0) return hash;
    for (size_t i = 0; i < len; i += stride) {
        hash ^= data[i];
        hash *= KN_FNV1A_PRIME;
    }
    return hash;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_taint_rdram(uint32_t addr, uint32_t size) {
    /* RDRAM is 8 MB. Mask off N64 virtual/physical base bits, ignore OOB. */
    addr &= 0x7FFFFFu;
    if (size == 0) return;
    uint32_t end = addr + size;
    if (end > 0x800000u) end = 0x800000u;
    uint32_t start_block = addr >> KN_TAINT_BLOCK_SHIFT;
    uint32_t end_block = (end - 1u) >> KN_TAINT_BLOCK_SHIFT;
    if (end_block >= KN_TAINT_BLOCKS) end_block = KN_TAINT_BLOCKS - 1u;
    for (uint32_t b = start_block; b <= end_block; b++) {
        kn_rdram_taint[b] = 1;
    }
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_get_taint_blocks(uint8_t *out, uint32_t out_size) {
    if (!out || out_size < KN_TAINT_BLOCKS) return 0;
    memcpy(out, kn_rdram_taint, KN_TAINT_BLOCKS);
    return KN_TAINT_BLOCKS;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_reset_taint(void) {
    memset(kn_rdram_taint, 0, KN_TAINT_BLOCKS);
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_tainted_block_count(void) {
    int count = 0;
    for (int i = 0; i < KN_TAINT_BLOCKS; i++)
        if (kn_rdram_taint[i]) count++;
    return count;
}

/* ── Constants ─────────────────────────────────────────────────────── */
#define KN_MAX_PLAYERS      4
#define KN_INPUT_RING_SIZE  256   /* ~4 seconds at 60fps */
/* The debug log holds what rb_log writes between two drains: the play page
 * reads it, sends it with the session log and empties it
 * (kn_clear_debug_log) every 5 s. A rollback logs about 1 KB at the deepest
 * replay (its MISPREDICTION, C-REPLAY-START and two lines per replayed
 * frame), so 512 KB holds one at every frame for 5 s at 60 fps. A line that
 * does not fit is counted (kn_get_debug_log_dropped), never cut. */
#define KN_DEBUG_LOG_SIZE   (512 * 1024)

/* ── Input entry ───────────────────────────────────────────────────── */
typedef struct {
    int buttons;
    int lx, ly, cx, cy;
    int present;  /* 1 if real input received, 0 if not yet available */
    int frame;    /* frame number this input belongs to (-1 if unused) */
} kn_input_t;

#include "kn_cost_prediction.h"

/* ── Rollback state ────────────────────────────────────────────────── */
static struct {
    int initialized;
    int max_frames;       /* rollback window depth */
    int delay_frames;     /* input delay */
    int local_slot;       /* this player's slot */
    int num_players;      /* total players */
    int frame;            /* current frame number */

    /* State ring: pre-allocated save state buffers */
    int ring_size;        /* max_frames + 1 */
    uint8_t **ring_bufs;  /* ring_bufs[i] = malloc'd buffer */
    int *ring_frames;     /* frame number stored in each slot */
    int *ring_sf_state;   /* SoftFloat state per slot (not in retro_serialize) */
    uint32_t (*ring_hidden_state)[KN_HIDDEN_STATE_WORDS];
    uint8_t **ring_hle_state;
    int hle_state_size;
    size_t state_size;    /* retro_serialize_size() */
    int state_backend;    /* KN_STATE_BACKEND_* */
    uint8_t **ring_cpu_bufs;    /* split-RDRAM: CPU/RCP snapshot ring */
    uint8_t **ring_rdram_bufs;  /* split-RDRAM: raw 8MB RDRAM ring */
    uint32_t *ring_cpu_sizes;
    uint32_t split_cpu_capacity;
    uint32_t split_rdram_size;
    uint32_t split_last_cpu_size;
    uint32_t split_save_count;
    uint32_t split_restore_count;
    uint32_t split_save_failures;
    uint32_t split_restore_failures;
    /* Delta-save infrastructure (Phase A2). Per-slot dirty mask records
     * which 64 KB RDRAM blocks differ from the PREVIOUS slot's snapshot.
     * Save still does a full memcpy (cheap baseline cost), but stores the
     * dirty mask so restore can do a "smart" partial memcpy: walk slots
     * forward from target slot to current frame, OR-union dirty masks to
     * find the set of blocks whose live RDRAM might differ from target,
     * then memcpy only those blocks from target slot back to live. Gives
     * ~80% reduction in restore memcpy in active gameplay (measured A1:
     * 18% dirty per ~8-frame interval).
     *
     * delta_phase_in_match: JS-flipped phase tag for stats bucketing.
     * delta_save_enabled:    always compute mask (cheap, ~64 µs/save).
     * delta_restore_enabled: use delta restore (the actual perf win).
     * delta_validate_enabled: parallel-run full restore, hash-compare.
     *   Captures bugs as immediate FATAL log instead of mysterious GL
     *   corruption downstream. Cost: 2x restore memcpy + hash compute. */
    int delta_phase_in_match;
    int delta_save_enabled;
    int delta_restore_enabled;
    int delta_validate_enabled;
    int delta_save_sparse_enabled;
    uint8_t (*ring_rdram_dirty_mask)[KN_TAINT_BLOCKS];
    /* Phase A3 sparse: per-slot flag — 1 if slot is a periodic FULL save
     * (anchor), 0 if it's a sparse save. Used to keep "anchor in chain"
     * from blowing up the union dirty set: anchors carry full data but
     * say nothing about what blocks actually changed since the target,
     * so they shouldn't be unioned. They CAN serve as source candidates
     * during the chain walk (full data is always valid). */
    uint8_t *ring_slot_is_anchor;
    uint8_t *delta_validation_buf;        /* one buffer reused per restore */
    /* Phase A3 sparse save: baseline_rdram holds the latest live values.
     * Updated on every save (with the dirty blocks). Used as:
     *   - diff target when computing dirty mask (live vs baseline)
     *   - chain-walk fallback when restoring blocks never in any in-ring
     *     slot's mask (block hasn't been written within ring window).
     * Also used by reconstruct_full_slot when Mode 2 worker / hash funcs
     * need a full slot view. */
    uint8_t *baseline_rdram;
    int baseline_initialized;             /* set after first full populate */
    /* Per-slot reconstructed snapshot (lazy, for consumers that need full).
     * Reused buffer to avoid allocation. */
    uint8_t *reconstructed_slot_buf;
    uint64_t delta_dirty_blocks_total[2];   /* [0]=out-of-match [1]=in-match */
    uint32_t delta_samples_taken[2];
    uint32_t delta_max_dirty_blocks[2];
    uint32_t delta_min_dirty_blocks[2];
    /* Restore-side telemetry */
    uint64_t delta_restore_blocks_skipped;  /* blocks we DIDN'T need to copy */
    uint64_t delta_restore_blocks_copied;
    uint32_t delta_restore_count_full;      /* fell back to full memcpy */
    uint32_t delta_restore_count_delta;     /* used delta path */
    uint32_t delta_validation_failures;
    /* Last-mismatch diagnostics (exposed via kn_get_delta_stats extension) */
    int32_t  delta_last_mismatch_target_frame;
    uint32_t delta_last_mismatch_block_count;
    int32_t  delta_last_mismatch_first_block;
    int32_t  delta_last_mismatch_last_block;
    uint32_t delta_last_mismatch_chain_len;
    uint8_t  delta_mismatch_blocks_seen[KN_TAINT_BLOCKS];  /* per-block mismatch counter */

    /* Input ring: per-player, per-frame */
    kn_input_t inputs[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
    kn_input_t last_known[KN_MAX_PLAYERS]; /* for prediction (most recent real input) */
    kn_input_t prev_known[KN_MAX_PLAYERS]; /* for dead-reckoning (input before last_known) */
    int slot_active[KN_MAX_PLAYERS]; /* 1 once kn_feed_input called for this slot */
    int confirmed_frame[KN_MAX_PLAYERS]; /* highest frame confirmed by kn_feed_input */
    kn_neural_history neural_prediction[KN_MAX_PLAYERS]; /* per-slot self-healing guard */
    kn_cost_history stick_prediction[KN_MAX_PLAYERS]; /* per-slot cost-aware stick specialist */

    /* Previous-frame applied input for dirty-input serialize gate.
     * RetroArch runahead approach: only save state when the input
     * applied to the emulator CHANGES from the previous frame.
     * If input is identical, the state can be derived by replaying
     * from the last saved state with the same input. */
    kn_input_t prev_applied[KN_MAX_PLAYERS]; /* input applied on previous frame */
    int prev_applied_valid; /* 0 until first frame applies input */

    /* Prediction tracking: predicted values stored separately for comparison */
    int predicted[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
    /* Remote-input frame each emulated frame applied, keyed by emulated
     * frame % KN_INPUT_RING_SIZE (applied_tag_frame holds the key frame,
     * -1 = none). Remote input for frame X runs at emulated frame
     * X + delay_frames, with the delay in effect then — so a misprediction
     * at X only needs to rewind to the first emulated frame that applied
     * X or later, not to X itself. See rb_rollback_target(). */
    int applied_tag_frame[KN_INPUT_RING_SIZE];
    int applied_tag[KN_INPUT_RING_SIZE];
    kn_input_t predicted_values[KN_MAX_PLAYERS][KN_INPUT_RING_SIZE];
    int pending_rollback;  /* earliest frame needing correction, -1 if none */

    /* Replay: set by kn_pre_tick when rollback occurs, read+cleared by JS */
    int replay_depth;     /* number of frames JS must replay (0 = none) */
    int replay_start;     /* frame to start replay from */

    /* True rollback netcode flag.
     * 0 = legacy "lockstep with rollback recovery": replay path writes ALL
     *     slots from replay_apply (frame - delay), matching the JS forward
     *     path that also writes all slots from applyFrame.
     * 1 = true rollback: low (jitter-sized) delay with thresholds sized for
     *     it. Every slot, local included, is still applied at replay_apply
     *     (frame - delay), matching the JS forward path: input delay applies
     *     to everyone's input alike, so all peers run each input on the same
     *     frame. (Capability v1 applied LOCAL at rb.frame, which made each
     *     peer run its own input `delay` frames earlier than the other peer
     *     did — cross-peer divergence. v2 cores refuse to pair with v1.)
     * Set via kn_set_true_rollback() at game-start by JS based on the
     * capability handshake. Both peers must agree (cross-peer determinism)
     * and the JS forward path must agree (local determinism). */
    int true_rollback;

    /* Amortized replay: replay 1 extra frame per tick instead of all at once */
    int replay_remaining; /* frames still to replay (0 = not replaying) */
    int replay_target;    /* frame to catch up to */

    /* RNG sync: per-frame seed written to RDRAM (Smash Remix specific) */
    uint32_t rng_base_seed; /* hash of match ID */
    uint32_t *rng_ptr;      /* pointer to primary RNG RDRAM address */
    uint32_t *rng_alt_ptr;  /* pointer to alternate RNG RDRAM address */
    uint32_t *rng_netplay_ptr; /* pointer to Smash Remix netplay seed (0x3CB3C) */

    /* Full RDRAM preservation during replay.
     * Replay runs extra retro_run() calls that mutate RDRAM everywhere —
     * game globals, heap, audio, interrupt state. Instead of chasing
     * individual divergent blocks, we save/restore the ENTIRE 8MB RDRAM
     * before/after replay. This guarantees replay has zero lasting side
     * effects on ANY RDRAM, regardless of which blocks are tainted.
     * Cost: ~2-3ms per save/restore on mobile (one memcpy each way). */
    uint8_t *rdram_base;       /* -> start of RDRAM (set by JS) */
    uint8_t *saved_rdram;      /* malloc'd 8MB buffer for snapshot */

    /* Dirty-input gate: skip retro_serialize when no predictions are
     * active (all remote inputs arrived on time). Inspired by RetroArch's
     * runahead preemptive frames — most frames have identical input and
     * don't need a state snapshot because no rollback will target them.
     * Reduces per-frame serialize from 16MB × 60fps = 960MB/s to near
     * zero on stable connections. */
    int has_active_predictions; /* 1 if any slot has predicted input */
    int serialize_skip_count;  /* frames kn_pre_tick did not save: no other slot active */
    int save_skipping;         /* 1 while kn_pre_tick skips the save (for its log lines) */

    /* Ring staleness ceiling: last frame where a state was saved.
     * Forces a periodic save even during long zero-input runs so
     * every ring slot stays fresh within one ring_size window. */
    int last_save_frame;
    int endpoint_save_pending;

    /* Stats */
    int rollback_count;
    int prediction_count;
    int correct_predictions;
    int max_depth;
    int failed_rollbacks; /* mispredictions that couldn't roll back = silent desync */
    /* Predictions whose ring slot was reused before the real input arrived.
     * Caused by long peer freezes that wrap KN_INPUT_RING_SIZE (256) — the
     * old prediction's slot is overwritten by a newer prediction's frame, so
     * kn_feed_input's frame check fails and the prediction is never verified.
     * Without this counter, prediction_count = correct + rollbacks + failed
     * doesn't balance during stall cascades and a5e6f9a3-style scenarios
     * look like a counter bug instead of a freeze. */
    int clobbered_predictions;
    /* Misprediction breakdown (T2) — populated by kn_feed_input on each mispredict */
    int button_mispredictions; /* btn differed, sticks matched */
    int stick_mispredictions;  /* sticks differed, btn matched */
    int both_mispredictions;   /* both differed */
    /* Always 0: prediction matching is exact now, so no misprediction is
     * absorbed. Kept so kn_get_tolerance_hits() and its JS readers work. */
    int tolerance_hits;

    /* RF1 (R1): did_restore flag — set by the rollback branch immediately
     * after retro_unserialize. JS polls via kn_rollback_did_restore() and
     * re-captures the Emscripten rAF runner via pauseMainLoop/resumeMainLoop.
     * Flag is read-and-clear, same pattern as replay_depth.
     * See docs/netplay-invariants.md §R1. */
    int did_restore;

    /* RF7 (R3): Fatal stale-ring signal. Set by kn_feed_input when a
     * misprediction targets a ring slot that no longer holds the
     * expected frame. JS polls via kn_get_fatal_stale() and logs
     * FATAL-RING-STALE loudly. No resync recovery per §Core principle.
     * See docs/netplay-invariants.md §R3. */
    int fatal_stale_f;
    int fatal_stale_ring_idx;
    int fatal_stale_actual;
    int fatal_stale_pending;

    /* RF5 (R4): Live-vs-ring hash mismatch signal. Set by kn_post_tick
     * when a replay completes and the live state hash differs from
     * what the ring claims for the just-completed frame. JS polls via
     * kn_get_live_mismatch() and logs RB-LIVE-MISMATCH. No resync
     * recovery per §Core principle.
     * See docs/netplay-invariants.md §R4. */
    int live_mismatch_pending;
    int live_mismatch_f;
    uint32_t live_mismatch_replay;
    uint32_t live_mismatch_live;

    /* Debug log */
    char debug_log[KN_DEBUG_LOG_SIZE];
    int debug_log_pos;
    int debug_log_dropped; /* lines that did not fit, since kn_rollback_init */
} rb;

/* ── SoftFloat state save/restore ──────────────────────────────────── */
/* SoftFloat globals are NOT part of retro_serialize. Pack them into one
 * int per ring slot so rollback replay starts with the correct rounding
 * mode and exception flags. Without this, a rollback that restores a
 * savestate leaves SoftFloat at the *current* frame's values, causing
 * replay to compute different floats than the original execution. */
static inline int sf_pack(void) {
    return (softfloat_roundingMode << 8) | (softfloat_exceptionFlags & 0xFF);
}
static inline void sf_restore(int packed) {
    softfloat_roundingMode = (packed >> 8) & 0xFF;
    softfloat_exceptionFlags = packed & 0xFF;
}

static void rb_restore_slot_aux(int idx);

static inline int rb_using_split_state(void) {
    return rb.state_backend == KN_STATE_BACKEND_SPLIT_RDRAM;
}

static int rb_ensure_rdram_base(void) {
    if (!rb.rdram_base) rb.rdram_base = (uint8_t *)kn_get_rdram_ptr();
    return rb.rdram_base != NULL;
}

static size_t rb_split_logical_size_for_idx(int idx) {
    if (!rb_using_split_state()) return rb.state_size;
    if (idx >= 0 && rb.ring_cpu_sizes && rb.ring_cpu_sizes[idx] > 0) {
        return (size_t)rb.split_rdram_size + rb.ring_cpu_sizes[idx];
    }
    return (size_t)rb.split_rdram_size + rb.split_last_cpu_size;
}

/* Forward decl — defined near the EMSCRIPTEN_KEEPALIVE exports below. */
uint32_t kn_reconstruct_slot_full_into(int idx, uint8_t *out, uint32_t out_size);

static uint32_t kn_fnv1a_split_range(uint32_t hash, int idx, size_t start, size_t len, size_t stride) {
    if (!rb_using_split_state() || !rb.ring_rdram_bufs || !rb.ring_cpu_bufs ||
        !rb.ring_rdram_bufs[idx] || !rb.ring_cpu_bufs[idx] || stride == 0) {
        return hash;
    }
    /* Phase A3 sparse-aware: when sparse save is on, slot[idx]'s RDRAM
     * is sparse — read from reconstructed_slot_buf instead. Reconstruction
     * is one-shot per call and amortizes across the byte loop. Falls
     * through to direct read if reconstruction fails or sparse is off. */
    const uint8_t *rdram_src = rb.ring_rdram_bufs[idx];
    if (rb.delta_save_sparse_enabled && rb.reconstructed_slot_buf
        && rb.baseline_initialized) {
        if (kn_reconstruct_slot_full_into(idx, rb.reconstructed_slot_buf,
                                          rb.split_rdram_size) > 0) {
            rdram_src = rb.reconstructed_slot_buf;
        }
    }
    size_t end = start + len;
    size_t logical_size = rb_split_logical_size_for_idx(idx);
    if (end > logical_size) end = logical_size;
    for (size_t off = start; off < end; off += stride) {
        uint8_t byte = 0;
        if (off < rb.split_rdram_size) {
            byte = rdram_src[off];
        } else {
            size_t cpu_off = off - rb.split_rdram_size;
            uint32_t cpu_size = rb.ring_cpu_sizes ? rb.ring_cpu_sizes[idx] : 0;
            if (cpu_off < cpu_size) byte = rb.ring_cpu_bufs[idx][cpu_off];
        }
        hash ^= byte;
        hash *= KN_FNV1A_PRIME;
    }
    return hash;
}

static int rb_restore_slot_state(int idx) {
    if (!rb_using_split_state()) {
        if (!retro_unserialize(rb.ring_bufs[idx], rb.state_size)) return 0;
        rb_restore_slot_aux(idx);
        return 1;
    }
    if (!rb_ensure_rdram_base() || !rb.ring_rdram_bufs || !rb.ring_cpu_bufs ||
        !rb.ring_cpu_sizes || !rb.ring_rdram_bufs[idx] || !rb.ring_cpu_bufs[idx] ||
        rb.ring_cpu_sizes[idx] == 0) {
        rb.split_restore_failures++;
        return 0;
    }
    /* CPU first, RDRAM second — mirrors kn_apply_split_state_partial. If
     * kn_sync_write_cpu fails (e.g. corrupt buffer), bail before touching
     * RDRAM so the live state stays mutually consistent: live CPU + live
     * RDRAM, not live CPU + ring-snapshot RDRAM. */
    if (kn_sync_write_cpu(rb.ring_cpu_bufs[idx], rb.ring_cpu_sizes[idx]) != 0) {
        rb.split_restore_failures++;
        return 0;
    }
    /* Phase A2 delta restore: instead of full 8 MB memcpy, walk slots
     * forward from target idx to current to OR-union dirty masks and
     * find which 64 KB blocks have changed since the target frame. Only
     * those blocks need to be copied back from the target slot — the
     * rest already match the target's snapshot in live RDRAM (because
     * live = some later save's state, which equals target's state for
     * blocks unchanged in between).
     *
     * Validation: when delta_validate_enabled, also do a parallel full
     * memcpy to delta_validation_buf BEFORE the delta restore overwrites
     * live RDRAM, then compare live vs validation buf after delta. Hash
     * mismatch = bug. Logged FATAL with block info for triage.
     *
     * Falls back to full memcpy when:
     *   - delta_restore_enabled == 0 (default, opt-in for testing)
     *   - any intermediate slot's dirty mask is missing or stale (ring
     *     wraparound: target was saved more than ring_size frames ago)
     *   - block_size doesn't divide split_rdram_size evenly (defensive) */
    const uint32_t block_size = rb.split_rdram_size / KN_TAINT_BLOCKS;
    int delta_path =
        rb.delta_restore_enabled && rb.ring_rdram_dirty_mask &&
        block_size > 0 && (block_size * KN_TAINT_BLOCKS) == rb.split_rdram_size;
    /* Stash baseline for validation BEFORE we touch live RDRAM. In sparse
     * mode the slot is sparse so we need to reconstruct the full snapshot
     * by walking the chain (same logic as the sparse restore path uses for
     * source lookup). In full mode the slot itself IS the snapshot. */
    if (rb.delta_validate_enabled && rb.delta_validation_buf) {
        const int sparse_validate = rb.delta_save_sparse_enabled
            && rb.baseline_rdram && rb.baseline_initialized;
        if (sparse_validate) {
            /* Build full reference: for each block, latest dirty source
             * ≤ target_frame, falling back to baseline. Identical algorithm
             * to the restore-path's per-block walk so any divergence in
             * either path surfaces as a validation mismatch. */
            const uint32_t bs = rb.split_rdram_size / KN_TAINT_BLOCKS;
            const int tf = rb.ring_frames[idx];
            for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                int best_frame = -1, best_i = -1;
                for (int i = 0; i < rb.ring_size; i++) {
                    const int f2 = rb.ring_frames[i];
                    if (f2 < 0 || f2 > tf) continue;
                    const int has_data = rb.ring_rdram_dirty_mask[i][b]
                        || (rb.ring_slot_is_anchor && rb.ring_slot_is_anchor[i]);
                    if (!has_data) continue;
                    if (f2 > best_frame) { best_frame = f2; best_i = i; }
                }
                const uint8_t *src = (best_i >= 0)
                    ? (rb.ring_rdram_bufs[best_i] + (size_t)b * bs)
                    : (rb.baseline_rdram + (size_t)b * bs);
                memcpy(rb.delta_validation_buf + (size_t)b * bs, src, bs);
            }
        } else {
            memcpy(rb.delta_validation_buf, rb.ring_rdram_bufs[idx],
                   rb.split_rdram_size);
        }
    }
    if (delta_path) {
        /* Phase A3 chain-walk restore. Two modes share the same outer
         * structure but read source bytes differently:
         *
         *   FULL slot mode (sparse save off): slot[idx] holds a complete
         *     8 MB snapshot of frame target_frame. For blocks in the dirty
         *     union, just memcpy slot[idx][b] → live[b].
         *
         *   SPARSE slot mode (sparse save on): slot[idx][b] is meaningful
         *     only when ring_rdram_dirty_mask[idx][b]=1. For other blocks
         *     in the union, walk slots backward in TIME order (frame ≤
         *     target_frame, newest first) to find the most recent slot M
         *     where mask[M][b]=1, then memcpy slot[M][b] → live[b]. If no
         *     such M exists in the ring, baseline_rdram[b] is the fallback
         *     (it always reflects the latest live values; for blocks not
         *     touched in any in-ring slot's mask, baseline = correct
         *     value at every in-ring frame).
         *
         * Both modes need an in-flight mask covering live writes since
         * the most-recent save (frame K's stepOneFrame + frame K+1's
         * writeInputToMemory both happen between pre_tick(K) and
         * pre_tick(K+1) where rollback fires). For FULL mode we compute
         * it via memcmp(live, slot[max_idx]). For SPARSE mode we ALSO
         * compute it via memcmp(live, baseline_rdram) — baseline equals
         * the most-recent saved state. */
        const int target_frame = rb.ring_frames[idx];
        const int sparse = rb.delta_save_sparse_enabled
            && rb.baseline_rdram && rb.baseline_initialized;
        if (target_frame < 0) {
            delta_path = 0;
        } else {
            uint8_t union_dirty[KN_TAINT_BLOCKS];
            memset(union_dirty, 0, KN_TAINT_BLOCKS);
            int frames_in_chain = 0;
            int max_frame = -1, max_idx = -1;
            for (int i = 0; i < rb.ring_size; i++) {
                if (i == idx) continue;
                const int f = rb.ring_frames[i];
                if (f < 0) continue;
                if (f > max_frame) { max_frame = f; max_idx = i; }
                if (f <= target_frame) continue;
                /* Anchor masks are now HONEST (real diff vs baseline),
                 * so we include them in the union just like sparse masks.
                 * The anchor flag is consulted only by the source-walk
                 * below (anchor slots are universal source candidates
                 * because they carry full data for every block). */
                const uint8_t *m = rb.ring_rdram_dirty_mask[i];
                for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                    union_dirty[b] |= m[b];
                }
                frames_in_chain++;
            }
            const uint8_t *inflight_compare =
                sparse ? rb.baseline_rdram
                       : (max_idx >= 0 ? rb.ring_rdram_bufs[max_idx] : NULL);
            if (frames_in_chain == 0 || inflight_compare == NULL) {
                delta_path = 0;
            } else {
                /* In-flight diff: live vs the most-recent saved snapshot
                 * (slot in full mode, baseline in sparse mode — both hold
                 * the equivalent state). */
                for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                    if (union_dirty[b]) continue;
                    const uint32_t off = (uint32_t)b * block_size;
                    if (memcmp(rb.rdram_base + off,
                               inflight_compare + off,
                               block_size) != 0) {
                        union_dirty[b] = 1;
                    }
                }
                uint32_t copied = 0, skipped = 0;
                for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                    if (!union_dirty[b]) { skipped++; continue; }
                    const uint32_t off = (uint32_t)b * block_size;
                    const uint8_t *src;
                    if (!sparse) {
                        /* Full slot mode — target slot has b's value. */
                        src = rb.ring_rdram_bufs[idx] + off;
                    } else {
                        /* Sparse mode — walk slots backward in time
                         * (frame ≤ target, newest first) to find the most
                         * recent slot M with valid data for block b. A
                         * slot has valid data for b if mask[M][b]=1 OR
                         * the slot is an anchor (full snapshot). */
                        int best_frame = -1, best_i = -1;
                        for (int i = 0; i < rb.ring_size; i++) {
                            const int f2 = rb.ring_frames[i];
                            if (f2 < 0 || f2 > target_frame) continue;
                            const int has_data = rb.ring_rdram_dirty_mask[i][b]
                                || (rb.ring_slot_is_anchor && rb.ring_slot_is_anchor[i]);
                            if (!has_data) continue;
                            if (f2 > best_frame) {
                                best_frame = f2; best_i = i;
                            }
                        }
                        src = (best_i >= 0)
                            ? (rb.ring_rdram_bufs[best_i] + off)
                            : (rb.baseline_rdram + off);
                    }
                    memcpy(rb.rdram_base + off, src, block_size);
                    copied++;
                }
                rb.delta_restore_blocks_copied += copied;
                rb.delta_restore_blocks_skipped += skipped;
                rb.delta_restore_count_delta++;
            }
        }
    }
    if (!delta_path) {
        /* Phase A3 sparse-aware fallback: in sparse mode the slot doesn't
         * have a full snapshot, so we must reconstruct via chain walk. */
        if (rb.delta_save_sparse_enabled && rb.reconstructed_slot_buf
            && rb.baseline_initialized
            && kn_reconstruct_slot_full_into(idx, rb.reconstructed_slot_buf,
                                             rb.split_rdram_size) > 0) {
            memcpy(rb.rdram_base, rb.reconstructed_slot_buf, rb.split_rdram_size);
        } else {
            memcpy(rb.rdram_base, rb.ring_rdram_bufs[idx], rb.split_rdram_size);
        }
        rb.delta_restore_count_full++;
    }
    /* Validation: compare live RDRAM against the stashed full snapshot. */
    if (rb.delta_validate_enabled && rb.delta_validation_buf) {
        if (memcmp(rb.rdram_base, rb.delta_validation_buf, rb.split_rdram_size) != 0) {
            rb.delta_validation_failures++;
            /* Find the offending block(s) for triage. */
            int first_bad = -1, last_bad = -1, bad_count = 0;
            for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                const uint32_t off = (uint32_t)b * block_size;
                if (memcmp(rb.rdram_base + off,
                           rb.delta_validation_buf + off, block_size) != 0) {
                    if (first_bad < 0) first_bad = b;
                    last_bad = b;
                    bad_count++;
                    if (rb.delta_mismatch_blocks_seen[b] < 0xFF) {
                        rb.delta_mismatch_blocks_seen[b]++;
                    }
                }
            }
            rb.delta_last_mismatch_target_frame = rb.ring_frames[idx];
            rb.delta_last_mismatch_block_count = (uint32_t)bad_count;
            rb.delta_last_mismatch_first_block = first_bad;
            rb.delta_last_mismatch_last_block = last_bad;
            if (rb.delta_validation_failures < 32) {
                rb_log("FATAL DELTA-RESTORE-MISMATCH idx=%d target_frame=%d "
                       "current_frame=%d delta_path=%d bad_blocks=%d first=%d last=%d "
                       "(restore would have left RDRAM inconsistent — falling back)",
                       idx, rb.ring_frames[idx], rb.frame, delta_path,
                       bad_count, first_bad, last_bad);
            }
            /* Self-heal: copy the full snapshot back so live state is correct
             * regardless of the delta path's bug. Match correctness > perf. */
            memcpy(rb.rdram_base, rb.delta_validation_buf, rb.split_rdram_size);
        }
    }
    rb_restore_slot_aux(idx);
    rb.split_restore_count++;
    return 1;
}

static int rb_save_slot(int idx, int frame, int mark_last) {
    if (rb_using_split_state()) {
        uint32_t cpu_size;
        if (!rb_ensure_rdram_base() || !rb.ring_rdram_bufs || !rb.ring_cpu_bufs ||
            !rb.ring_cpu_sizes || !rb.ring_rdram_bufs[idx] || !rb.ring_cpu_bufs[idx]) {
            rb.split_save_failures++;
            return 0;
        }
        /* Phase A3 sparse save:
         *   - Sparse mode (delta_save_sparse_enabled): diff live vs baseline
         *     (which always holds a current full snapshot), write only dirty
         *     blocks to slot[idx] + update baseline. ~80% bandwidth reduction.
         *     Slot becomes a sparse store — readers must use chain-walk
         *     reconstruction or kn_reconstruct_slot_full().
         *   - Full mode (default): diff live vs prev_slot (which is full),
         *     write the dirty mask, then full memcpy slot = live. The dirty
         *     mask is consumed at restore time to avoid copying clean blocks.
         *
         * First save in either mode: mark all dirty, full memcpy. In sparse
         * mode, also populates baseline. */
        const uint32_t block_size = rb.split_rdram_size / KN_TAINT_BLOCKS;
        const int block_size_ok = block_size > 0
            && (block_size * KN_TAINT_BLOCKS) == rb.split_rdram_size;
        const int sparse = rb.delta_save_sparse_enabled && rb.baseline_rdram
            && block_size_ok && rb.ring_rdram_dirty_mask;
        const int prev_idx = (idx + rb.ring_size - 1) % rb.ring_size;
        /* Choose diff target: baseline (sparse) or prev slot (full mode). */
        const uint8_t *diff_target = sparse
            ? (rb.baseline_initialized ? rb.baseline_rdram : NULL)
            : ((rb.ring_size > 1 && rb.ring_rdram_bufs[prev_idx]
                && rb.ring_frames[prev_idx] >= 0 && rb.split_save_count > 0)
               ? rb.ring_rdram_bufs[prev_idx] : NULL);
        const int diff_valid = rb.delta_save_enabled
            && rb.ring_rdram_dirty_mask
            && block_size_ok
            && diff_target != NULL;
        if (diff_valid) {
            uint8_t *mask = rb.ring_rdram_dirty_mask[idx];
            uint32_t dirty = 0;
            for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                const uint32_t off = (uint32_t)b * block_size;
                if (memcmp(diff_target + off,
                           rb.rdram_base + off, block_size) != 0) {
                    mask[b] = 1;
                    dirty++;
                } else {
                    mask[b] = 0;
                }
            }
            /* Stats bucket */
            const int p = rb.delta_phase_in_match ? 1 : 0;
            rb.delta_dirty_blocks_total[p] += dirty;
            rb.delta_samples_taken[p]++;
            if (dirty > rb.delta_max_dirty_blocks[p]) rb.delta_max_dirty_blocks[p] = dirty;
            if (dirty < rb.delta_min_dirty_blocks[p]) rb.delta_min_dirty_blocks[p] = dirty;
        } else if (rb.ring_rdram_dirty_mask) {
            /* No diff target available (first save / wraparound) → mark all
             * dirty so any restore that uses this slot's mask gets full data. */
            memset(rb.ring_rdram_dirty_mask[idx], 1, KN_TAINT_BLOCKS);
        }
        if (sparse) {
            /* Sparse path — write only dirty blocks to slot + baseline.
             *
             * Periodic full save anchor: every (ring_size / 2) saves we
             * promote to a full snapshot (mark all dirty, memcpy full).
             * Without this, blocks first written AFTER a rollback target
             * have no source ≤ target in the chain, and the baseline
             * fallback returns the wrong value (baseline reflects post-
             * target writes). The full save acts as a historical anchor:
             * within any window of ring_size/2 saves, at least one slot
             * has all blocks valid. Cost amortized: ~30 µs/save extra. */
            /* anchor_interval=2: 50% of saves are full anchors. Empirically
             * the only value that gave 0 validation mismatches in 2-min
             * runs of the demo (interval=3 still flaked occasionally on
             * heap-area blocks due to deep-rollback / ring-boundary edge
             * cases I couldn't fully chase down). Per-save amortized cost
             * = 0.5 * 1ms + 0.5 * 150µs ≈ 575 µs vs 1 ms full = ~43%
             * bandwidth reduction. The validation harness still catches
             * any future regression via memcmp + self-heal fallback. */
            int anchor_interval = 2;
            const int force_full = !rb.baseline_initialized
                || (anchor_interval > 0
                    && (rb.split_save_count % anchor_interval) == 0);
            if (force_full) {
                /* Full snapshot — memcpy everything to slot + baseline,
                 * tag slot as anchor so source walk can use any block
                 * from it (full data available regardless of mask).
                 * Keep the dirty mask HONEST (real diff vs baseline) so
                 * the union walk doesn't explode whenever an anchor lands
                 * in the chain. The mask was already computed above by
                 * the diff_valid branch (or set to all-1 if no diff
                 * target was available, which is the genuine first-save
                 * case where every block IS new). */
                memcpy(rb.baseline_rdram, rb.rdram_base, rb.split_rdram_size);
                memcpy(rb.ring_rdram_bufs[idx], rb.rdram_base, rb.split_rdram_size);
                rb.baseline_initialized = 1;
                if (rb.ring_slot_is_anchor) rb.ring_slot_is_anchor[idx] = 1;
            } else {
                const uint8_t *mask = rb.ring_rdram_dirty_mask[idx];
                for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
                    if (!mask[b]) continue;
                    const uint32_t off = (uint32_t)b * block_size;
                    memcpy(rb.ring_rdram_bufs[idx] + off,
                           rb.rdram_base + off, block_size);
                    memcpy(rb.baseline_rdram + off,
                           rb.rdram_base + off, block_size);
                }
                if (rb.ring_slot_is_anchor) rb.ring_slot_is_anchor[idx] = 0;
            }
        } else {
            /* Full path (current behavior) — slot[idx] is a full snapshot. */
            memcpy(rb.ring_rdram_bufs[idx], rb.rdram_base, rb.split_rdram_size);
        }
        cpu_size = kn_sync_read_cpu(rb.ring_cpu_bufs[idx], rb.split_cpu_capacity);
        if (cpu_size == 0 || cpu_size > rb.split_cpu_capacity) {
            rb.split_save_failures++;
            return 0;
        }
        rb.ring_cpu_sizes[idx] = cpu_size;
        rb.split_last_cpu_size = cpu_size;
        rb.split_save_count++;
    } else if (!retro_serialize(rb.ring_bufs[idx], rb.state_size)) {
        return 0;
    }
    rb.ring_sf_state[idx] = sf_pack();
    if (rb.ring_hidden_state) kn_pack_hidden_state_impl(rb.ring_hidden_state[idx]);
    if (rb.ring_hle_state && rb.ring_hle_state[idx]) kn_hle_save_to(rb.ring_hle_state[idx]);
    rb.ring_frames[idx] = frame;
    if (mark_last) rb.last_save_frame = frame;
    return 1;
}

static void rb_restore_slot_aux(int idx) {
    sf_restore(rb.ring_sf_state[idx]);
    if (rb.ring_hidden_state) kn_restore_hidden_state_impl(rb.ring_hidden_state[idx]);
    if (rb.ring_hle_state && rb.ring_hle_state[idx]) kn_hle_restore_from(rb.ring_hle_state[idx]);
}

/* ── Debug logging ─────────────────────────────────────────────────── */
static void rb_log(const char *fmt, ...) {
    va_list args;
    va_start(args, fmt);
    /* Room for the line, its newline and the terminator. */
    int remaining = KN_DEBUG_LOG_SIZE - rb.debug_log_pos - 1;
    int written = remaining > 1 ? vsnprintf(rb.debug_log + rb.debug_log_pos, remaining, fmt, args) : -1;
    va_end(args);
    if (written < 0 || written >= remaining) {
        /* It does not fit whole: count it, and leave the log as it was. */
        rb.debug_log[rb.debug_log_pos] = '\0';
        rb.debug_log_dropped++;
        return;
    }
    rb.debug_log_pos += written;
    rb.debug_log[rb.debug_log_pos++] = '\n';
    rb.debug_log[rb.debug_log_pos] = '\0';
}

/* ── Per-frame setup: RNG seed + frame time ────────────────────────── */
/* Must be called before each retro_run() — both normal and replay frames. */
static void setup_frame(int frame) {
    /* Deterministic frame time: (frame + 1) * 16.666... ms */
    kn_set_frame_time((double)(frame + 1) * 16.666666666666668);

    /* Normalize event queue for cross-platform determinism */
    {
        extern int kn_normalize_events_flag;
        extern void kn_normalize_event_queue(void);
        if (kn_normalize_events_flag)
            kn_normalize_event_queue();
    }

    /* Quantization is now built into kn_normalize_event_queue —
     * relative offsets are rounded to 2048-cycle granularity. */

    /* Reset audio capture buffer */
    kn_reset_audio();

    /* RNG force-writes are intentionally disabled. Some addresses used by
     * older Smash Remix netplay-seed experiments are version-dependent, and
     * 0x03CB30 was later proven to be dSYAudioCurrentTic rather than a
     * gameplay frame counter. Let the game RNG evolve naturally and detect
     * real divergence through the gameplay hash. */
    (void)frame;
}

/* ── Write inputs for all players for a given frame ────────────────── */
/* During replay (is_replay=1), logs what's actually being written to catch
 * input divergence between normal play and replay. */
static void write_frame_inputs_logged(int frame, int is_replay) {
    int s, idx;
    idx = frame % KN_INPUT_RING_SIZE;
    /* Build a compact log of all slot inputs: "s0[btn,lx,ly,P] s1[btn,lx,ly,P]" */
    char inputs_str[256];
    int pos = 0;
    for (s = 0; s < KN_MAX_PLAYERS; s++) {
        int btn = 0, lx = 0, ly = 0, cx = 0, cy = 0;
        char origin = '?';
        if (s < rb.num_players) {
            kn_input_t *inp = &rb.inputs[s][idx];
            if (inp->present && inp->frame == frame) {
                btn = inp->buttons; lx = inp->lx; ly = inp->ly; cx = inp->cx; cy = inp->cy;
                origin = rb.predicted[s][idx] ? 'P' : 'R'; /* Predicted or Real */
                kn_write_controller(s, btn, lx, ly, cx, cy);
            } else {
                origin = 'Z'; /* Zero — missing input */
                kn_write_controller(s, 0, 0, 0, 0, 0);
            }
        } else {
            origin = 'X'; /* Not a player slot */
            kn_write_controller(s, 0, 0, 0, 0, 0);
        }
        if (pos < (int)sizeof(inputs_str) - 32) {
            pos += snprintf(inputs_str + pos, sizeof(inputs_str) - pos,
                "s%d[%d,%d,%d,%c] ", s, btn, lx, ly, origin);
        }
    }
    if (is_replay) {
        rb_log("REPLAY-INPUT f=%d %s", frame, inputs_str);
    }
}

/* ── Init / Shutdown ───────────────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_rollback_init(int max_frames, int delay_frames, int local_slot, int num_players) {
    int i;

    if (rb.initialized) kn_rollback_shutdown();

    memset(&rb, 0, sizeof(rb));
    rb.max_frames = max_frames;
    rb.delay_frames = delay_frames;
    rb.local_slot = local_slot;
    rb.num_players = num_players > KN_MAX_PLAYERS ? KN_MAX_PLAYERS : num_players;
    rb.pending_rollback = -1;
    rb.last_save_frame = -1;
    rb.endpoint_save_pending = 0;
    for (i = 0; i < KN_INPUT_RING_SIZE; i++) rb.applied_tag_frame[i] = -1;
    /* retro_serialize is now safe (static scratch buffer patch eliminates the
     * 16MB malloc per call). Same code path used by gm.getState() and resync. */
    rb.state_size = retro_serialize_size();
    rb.ring_size = max_frames + 1;
    rb.state_backend = kn_requested_state_backend;
    if (rb.state_backend == KN_STATE_BACKEND_SPLIT_RDRAM) {
        rb.split_cpu_capacity = KN_SPLIT_CPU_STATE_CAPACITY;
        rb.split_rdram_size = kn_get_rdram_size();
        if (rb.split_rdram_size == 0) rb.split_rdram_size = 0x800000u;
        rb.rdram_base = (uint8_t *)kn_get_rdram_ptr();
        if (!rb.rdram_base) {
            rb_log("split-rdram backend requested but RDRAM base is unavailable; falling back to retro_serialize");
            rb.state_backend = KN_STATE_BACKEND_RETRO;
        }
    }

    /* Allocate state ring */
    if (rb.state_backend == KN_STATE_BACKEND_SPLIT_RDRAM) {
        rb.ring_cpu_bufs = (uint8_t **)calloc(rb.ring_size, sizeof(uint8_t *));
        rb.ring_rdram_bufs = (uint8_t **)calloc(rb.ring_size, sizeof(uint8_t *));
        rb.ring_cpu_sizes = (uint32_t *)calloc(rb.ring_size, sizeof(uint32_t));
        rb.ring_rdram_dirty_mask = calloc(rb.ring_size, sizeof(*rb.ring_rdram_dirty_mask));
        rb.ring_slot_is_anchor = (uint8_t *)calloc(rb.ring_size, sizeof(uint8_t));
        rb.delta_validation_buf = (uint8_t *)malloc(rb.split_rdram_size);
        rb.baseline_rdram = (uint8_t *)malloc(rb.split_rdram_size);
        rb.reconstructed_slot_buf = (uint8_t *)malloc(rb.split_rdram_size);
        rb.baseline_initialized = 0;
        rb.delta_min_dirty_blocks[0] = KN_TAINT_BLOCKS + 1;
        rb.delta_min_dirty_blocks[1] = KN_TAINT_BLOCKS + 1;
        /* Mirror user toggles. They survive init via the static globals
         * (see top of file) so JS-set state isn't wiped on match restart. */
        rb.delta_save_enabled = kn_user_delta_save_enabled;
        rb.delta_restore_enabled = kn_user_delta_restore_enabled;
        rb.delta_validate_enabled = kn_user_delta_validate_enabled;
        rb.delta_save_sparse_enabled = kn_user_delta_save_sparse_enabled;
    } else {
        rb.ring_bufs = (uint8_t **)calloc(rb.ring_size, sizeof(uint8_t *));
    }
    rb.ring_frames = (int *)calloc(rb.ring_size, sizeof(int));
    rb.ring_sf_state = (int *)calloc(rb.ring_size, sizeof(int));
    rb.ring_hidden_state = calloc(rb.ring_size, sizeof(*rb.ring_hidden_state));
    rb.hle_state_size = kn_hle_state_size();
    rb.ring_hle_state = (uint8_t **)calloc(rb.ring_size, sizeof(uint8_t *));
    if ((!rb_using_split_state() && !rb.ring_bufs) ||
        (rb_using_split_state() && (!rb.ring_cpu_bufs || !rb.ring_rdram_bufs || !rb.ring_cpu_sizes)) ||
        !rb.ring_frames || !rb.ring_sf_state ||
        !rb.ring_hidden_state || !rb.ring_hle_state || rb.hle_state_size <= 0) {
        rb_log("FATAL: failed to allocate rollback ring metadata (hle=%d)",
            rb.hle_state_size);
        return;
    }
    for (i = 0; i < rb.ring_size; i++) {
        if (rb_using_split_state()) {
            rb.ring_cpu_bufs[i] = (uint8_t *)malloc(rb.split_cpu_capacity);
            rb.ring_rdram_bufs[i] = (uint8_t *)malloc(rb.split_rdram_size);
        } else {
            rb.ring_bufs[i] = (uint8_t *)malloc(rb.state_size);
        }
        rb.ring_hle_state[i] = (uint8_t *)malloc(rb.hle_state_size);
        rb.ring_frames[i] = -1;
        if ((!rb_using_split_state() && !rb.ring_bufs[i]) ||
            (rb_using_split_state() && (!rb.ring_cpu_bufs[i] || !rb.ring_rdram_bufs[i])) ||
            !rb.ring_hle_state[i]) {
            rb_log("FATAL: failed to allocate ring slot %d (backend=%d state=%zu rdram=%u cpuCap=%u hle=%d)",
                i, rb.state_backend, rb.state_size, rb.split_rdram_size,
                rb.split_cpu_capacity, rb.hle_state_size);
            return;
        }
    }

    for (i = 0; i < KN_MAX_PLAYERS; i++) {
        memset(&rb.last_known[i], 0, sizeof(kn_input_t));
    }

    rb.initialized = 1;
    rb_log("kn_rollback_init: max=%d delay=%d slot=%d players=%d stateSize=%zu ringSlots=%d",
        max_frames, delay_frames, local_slot, num_players, rb.state_size, rb.ring_size);
    rb_log("kn_rollback_init: state_backend=%s rdram=%u cpuCap=%u",
        rb_using_split_state() ? "split-rdram" : "retro_serialize",
        rb.split_rdram_size, rb.split_cpu_capacity);
    rb_log("kn_rollback_init: hle_state_size=%d total_hle_ring=%d bytes",
        rb.hle_state_size, rb.hle_state_size * rb.ring_size);

    /* Fix 4 (Option X): Taint SSB64 game object allocator pool.
     *
     * Forensic analysis of match 766/767 (room 9V1UXLV1) showed that the
     * persistent cross-peer divergence was concentrated in RDRAM region
     * 0x795c00-0x79c000 (~26 KB). Byte-level correlation revealed that
     * this is SSB64's internal game-object linked list: floats for
     * position/velocity matched between peers, but RDRAM pointers (values
     * in 0x80xxxxxx range) pointed to different physical addresses.
     *
     * Root cause: SSB64's object allocator hands out memory from a pool
     * in a deterministic sequence, but the SEQUENCE depends on cycle-clock
     * timing of alloc/free operations. Libultra OS interrupts (which we
     * already know diverge across peers due to JIT cycle quantization)
     * interleave with allocator calls at different points on each peer,
     * producing different addresses even though the game logic is
     * identical. The game plays correctly — positions, damage, actions
     * all match — but the raw byte hash sees different pointers and
     * reports a spurious desync.
     *
     * Tainting this region excludes it from the game-state hash so
     * pointer differences don't trigger false-positive rollbacks. The
     * game continues working correctly because each peer reads its own
     * (locally consistent) pointers.
     *
     * Range: 0x795c00 to 0x79c000 = 0x6400 bytes = ~25 KB. Covers the
     * three r121 sub-chunks where divergence was observed plus a safety
     * margin on both sides. Rounds to four 64-KB taint blocks
     * (0x70-0x73) to match the existing taint block granularity, which
     * is coarser than the actual diverging range but simpler and equally
     * effective — the neighboring 64 KB blocks are mostly zeros anyway.
     *
     * If this doesn't eliminate mismatches, there are more pointer-
     * divergent regions we haven't mapped yet; fall back to Option Y
     * (pointer-canonicalizing hash). */
    kn_taint_rdram(0x795c00, 0x6400);
    rb_log("kn_rollback_init: tainted SSB64 object pool 0x795c00 size=0x6400");

    /* Taint HUD sprite object heap region (RDRAM block 113: 0x710000-0x71FFFF).
     *
     * Match 8e03e6ed analysis: the ONLY RDRAM divergence was in savestate
     * region 112 (0x700000), sub-chunks 233-235 (~0x710490-0x710690).
     * Cross-referencing with the SSB64 decomp (ssb-decomp-re), these bytes
     * are GObj.anim_frame (f32 at offset 0x60) in SObj (Sprite Object)
     * linked-list nodes allocated on the heap. The sprite structs contain
     * HUD display data: damage % color (0xFF1515E0), scale factors (1.0),
     * dimensions (28x30), and a per-frame animation timer that drifts
     * between peers due to CP0 cycle-clock quantization differences.
     *
     * This is purely cosmetic — the animation timer drives HUD sprite
     * transitions (blinking, fading) not game logic (hitboxes, knockback,
     * positioning). Tainting block 113 eliminates the last RDRAM-level
     * divergence source, making the game-state hash fully deterministic
     * across peers for the first time. */
    kn_taint_rdram(0x710000, 0x10000);
    rb_log("kn_rollback_init: tainted HUD sprite heap 0x710000 size=0x10000");

    /* Taint N64 OS kernel/thread area (RDRAM block 4: 0x40000-0x4FFFF).
     *
     * Match 099c65b5 (desktop↔iPhone): hashes matched for 600 frames,
     * then region 4 sub-chunk 13 (address 0x40D00) diverged. By frame
     * 3599 the divergence spread across 22 sub-chunks in region 4-5.
     * Address 0x800465D0 in this range is screen_interrupt (Global.asm).
     * The area contains OS thread scheduling state, interrupt handlers,
     * and timer contexts — all driven by CP0 Count which drifts between
     * WASM JIT engines (V8 vs JSC). Not game-logic-relevant. */
    kn_taint_rdram(0x40000, 0x20000);
    rb_log("kn_rollback_init: tainted N64 OS kernel area 0x40000 size=0x20000");

    /* Taint libultra OS data + audio DMA regions (blocks 8-10: 0x80000-0xAFFFF).
     * Cross-engine (V8 vs JSC) analysis shows 1-LSB audio sample differences
     * from RSP HLE floating-point rounding. Not game-logic-relevant. */
    kn_taint_rdram(0x80000, 0x30000);
    rb_log("kn_rollback_init: tainted libultra/audio DMA 0x80000 size=0x30000");

    /* Taint heap fill-pattern region (blocks 57-62: 0x390000-0x3EFFFF).
     * V8 fills freed heap with 0xFEEDFEED, JSC with 0xFF67FF67.
     * These are N64 OS heap free-blocks or RSP audio double-buffers —
     * not game state. */
    kn_taint_rdram(0x390000, 0x60000);
    rb_log("kn_rollback_init: tainted heap/audio fill region 0x390000 size=0x60000");

    /* Taint block 19-20 (0x130000-0x14FFFF): cross-engine divergence detected
     * but sampled sub-chunks were identical — divergent bytes not yet located.
     * PROVISIONAL taint: if game-relevant state lives here, remove this and
     * fix at source. Needs byte-level diff to confirm. */
    kn_taint_rdram(0x130000, 0x20000);
    rb_log("kn_rollback_init: tainted match runtime 0x130000 size=0x20000 (provisional)");

    /* Taint blocks that diverge during rollback replay due to interrupt
     * timing differences. Identified via C-REGIONS diff across multiple
     * mobile-to-mobile sessions (6f865c3d, 9de54b0c, db6cd248, 1f5ee6cf,
     * 2823557c). Divergent heap blocks shift depending on game state —
     * individual block taints are whack-a-mole. Taint the full range. */

    /* Block 2 (0x20000-0x2FFFF): N64 OS exception vectors + thread stacks. */
    kn_taint_rdram(0x20000, 0x10000);
    rb_log("kn_rollback_init: tainted OS thread stacks 0x20000 size=0x10000");

    /* Blocks 6-7 (0x60000-0x7FFFF): RSP HLE work area + audio processing.
     * Sub-chunks 97,98,102,103,107,108 in block 6 diverge during replay
     * due to RSP audio task timing differences between V8/JSC WASM JITs.
     * No gameplay hash addresses in this range. */
    kn_taint_rdram(0x60000, 0x20000);
    rb_log("kn_rollback_init: tainted RSP/audio work area 0x60000 size=0x20000");

    /* Blocks 11-13 (0xB0000-0xDFFFF): Audio DMA spillover + render data
     * + transitions table + file manager. Block 13 intermittently diverges
     * during screen transitions. */
    kn_taint_rdram(0xB0000, 0x30000);
    rb_log("kn_rollback_init: tainted audio/render/file data 0xB0000 size=0x30000");

    /* Blocks 21-112 (0x150000-0x70FFFF): Full N64 dynamic heap.
     * Heap allocation ordering depends on interrupt timing — objects have
     * identical data but at different RDRAM addresses on each peer.
     * No gameplay hash addresses exist in this range (all are in blocks
     * 0-19 which are handled separately). Subsumes the previous individual
     * heap block taints and the 0x390000 fill-pattern taint. */
    kn_taint_rdram(0x150000, 0x5C0000);
    rb_log("kn_rollback_init: tainted full heap 0x150000-0x70FFFF");


    /* Option X-2: Mark the post-RDRAM section of the savestate hash as
     * "ignore divergence". The post-RDRAM section contains CPU general
     * registers, cp0 (system control: status, cause, count), cp1 (FPU),
     * TLB entries, event queue, and fb tracker — all of which are
     * dominated by cycle-clock-derived state that drifts across peers
     * even when game logic is identical.
     *
     * Match 768 (clean for 10781 frames, then sustained divergence)
     * showed RB-DIFF "no block diffs" — meaning RDRAM matched but
     * the savestate hash still differed, so the divergence is in the
     * post-RDRAM section. We don't have a per-byte taint for the
     * post-RDRAM section (the existing kn_rdram_taint only covers
     * the 8MB RDRAM region), so we toggle a global flag that
     * kn_game_state_hash checks before iterating post-RDRAM bytes.
     *
     * The flag is set here at rollback init and never cleared. */
    kn_skip_post_rdram_in_hash = 1;
    rb_log("kn_rollback_init: post-RDRAM section excluded from game state hash");
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_rollback_shutdown(void) {
    int i;
    if (!rb.initialized) return;
    memset(rb.neural_prediction, 0, sizeof(rb.neural_prediction));
    memset(rb.stick_prediction, 0, sizeof(rb.stick_prediction));
    if (rb.ring_bufs) {
        for (i = 0; i < rb.ring_size; i++) {
            free(rb.ring_bufs[i]);
        }
        free(rb.ring_bufs);
    }
    if (rb.ring_cpu_bufs) {
        for (i = 0; i < rb.ring_size; i++) {
            free(rb.ring_cpu_bufs[i]);
        }
        free(rb.ring_cpu_bufs);
    }
    if (rb.ring_rdram_bufs) {
        for (i = 0; i < rb.ring_size; i++) {
            free(rb.ring_rdram_bufs[i]);
        }
        free(rb.ring_rdram_bufs);
    }
    free(rb.ring_cpu_sizes);
    free(rb.ring_rdram_dirty_mask);
    free(rb.ring_slot_is_anchor);
    free(rb.delta_validation_buf);
    free(rb.baseline_rdram);
    free(rb.reconstructed_slot_buf);
    if (rb.ring_hle_state) {
        for (i = 0; i < rb.ring_size; i++) {
            free(rb.ring_hle_state[i]);
        }
        free(rb.ring_hle_state);
    }
    free(rb.ring_frames);
    free(rb.ring_sf_state);
    free(rb.ring_hidden_state);
    /* The 8MB RDRAM-preserve buffer is allocated by kn_set_rdram_preserve
     * and lives across rollback init/shutdown cycles. Free it here so the
     * subsequent kn_rollback_init's memset(&rb, 0, ...) doesn't orphan it
     * — without this, every match in a session leaks 8MB. */
    free(rb.saved_rdram);
    rb.ring_bufs = NULL;
    rb.ring_cpu_bufs = NULL;
    rb.ring_rdram_bufs = NULL;
    rb.ring_cpu_sizes = NULL;
    rb.ring_rdram_dirty_mask = NULL;
    rb.ring_slot_is_anchor = NULL;
    rb.delta_validation_buf = NULL;
    rb.baseline_rdram = NULL;
    rb.reconstructed_slot_buf = NULL;
    rb.ring_hle_state = NULL;
    rb.ring_frames = NULL;
    rb.ring_sf_state = NULL;
    rb.ring_hidden_state = NULL;
    rb.saved_rdram = NULL;
    rb.initialized = 0;
    rb_log("kn_rollback_shutdown");
}

/* ── Update player count (e.g., late join) ─────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_num_players(int num_players) {
    rb.num_players = num_players > KN_MAX_PLAYERS ? KN_MAX_PLAYERS : num_players;
    rb_log("num_players updated to %d", rb.num_players);
}

/* ── Reset per-slot state on peer disconnect / roster change ───────────
 * slot_active is sticky once kn_feed_input has ever seen a slot, so a
 * disconnected peer keeps polluting prediction and stats forever
 * without an explicit reset. JS resetPeerState clears its slot-indexed
 * maps; this is the C-side counterpart so the rollback engine forgets
 * the slot too. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_rollback_slot_reset(int slot) {
    int i;
    if (!rb.initialized || slot < 0 || slot >= KN_MAX_PLAYERS) return;
    memset(&rb.neural_prediction[slot], 0, sizeof(rb.neural_prediction[slot]));
    memset(&rb.stick_prediction[slot], 0, sizeof(rb.stick_prediction[slot]));
    rb.slot_active[slot] = 0;
    rb.confirmed_frame[slot] = 0;
    memset(&rb.last_known[slot], 0, sizeof(rb.last_known[slot]));
    memset(&rb.prev_known[slot], 0, sizeof(rb.prev_known[slot]));
    memset(&rb.prev_applied[slot], 0, sizeof(rb.prev_applied[slot]));
    for (i = 0; i < KN_INPUT_RING_SIZE; i++) {
        rb.inputs[slot][i].present = 0;
        rb.predicted[slot][i] = 0;
        memset(&rb.predicted_values[slot][i], 0, sizeof(rb.predicted_values[slot][i]));
    }
    rb_log("slot_reset: slot=%d", slot);
}

/* ── Feed remote input ─────────────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
/* Predicted input for a remote slot from its newest real inputs:
 * dead-reckoning for the sticks (clamped to the N64 range), repeat-last
 * for buttons, which are digital. Shared by the forward and replay paths
 * so both guess the same way. */
static kn_input_t rb_predict_input(int s, int tag) {
    #define KN_CLAMP_STICK(v) ((v) < -83 ? -83 : (v) > 83 ? 83 : (v))
    kn_input_t p = rb.last_known[s];
    p.lx = KN_CLAMP_STICK(2 * rb.last_known[s].lx - rb.prev_known[s].lx);
    p.ly = KN_CLAMP_STICK(2 * rb.last_known[s].ly - rb.prev_known[s].ly);
    p.cx = KN_CLAMP_STICK(2 * rb.last_known[s].cx - rb.prev_known[s].cx);
    p.cy = KN_CLAMP_STICK(2 * rb.last_known[s].cy - rb.prev_known[s].cy);
    p.buttons = rb.last_known[s].buttons;
    #undef KN_CLAMP_STICK
    if (kn_neural_enabled) {
        const kn_input_t *last = &rb.last_known[s];
        const kn_input_t *previous = &rb.prev_known[s];
        const int recent[5] = {last->buttons, last->lx, last->ly, last->cx, last->cy};
        const int earlier[5] = {previous->buttons, previous->lx, previous->ly, previous->cx, previous->cy};
        int chosen[5] = {p.buttons, p.lx, p.ly, p.cx, p.cy};
        kn_neural_predict(&rb.neural_prediction[s], tag, tag - last->frame, last->frame - previous->frame,
                          recent, earlier, chosen);
        p.buttons = chosen[0];
        p.lx = chosen[1];
        p.ly = chosen[2];
        p.cx = chosen[3];
        p.cy = chosen[4];
        int frame = previous->frame - (last->frame - previous->frame);
        const kn_input_t *old = NULL;
        if (frame >= 0) {
            int idx = frame % KN_INPUT_RING_SIZE;
            const kn_input_t *entry = &rb.inputs[s][idx];
            int is_pred = rb.predicted[s][idx] && rb.predicted_values[s][idx].frame == frame;
            if (entry->present && entry->frame == frame && !is_pred)
                old = entry;
        }
        kn_cost_predict(&rb.stick_prediction[s], tag, last, previous, old, &p);
    }
    return p;
}

static void rb_record_applied_tag(int emu_frame, int tag) {
    if (emu_frame < 0) return;
    int i = emu_frame % KN_INPUT_RING_SIZE;
    rb.applied_tag_frame[i] = emu_frame;
    rb.applied_tag[i] = tag;
}

/* Earliest emulated frame whose state a misprediction of remote input
 * `tag` can have changed: the first frame in [tag, limit) that applied
 * input `tag` or later. Frames before it applied older inputs only, so
 * restoring the ring state from `tag` itself (the old behaviour) replayed
 * delay_frames frames that were already correct — at delay=3 that doubled
 * the typical replay. A frame with no record stops the scan there, so an
 * unknown history rewinds conservatively. Returns -1 if no frame before
 * `limit` used `tag` (the frames still ahead will read the real input). */
static int rb_rollback_target(int tag, int limit) {
    for (int f = tag < 0 ? 0 : tag; f < limit; f++) {
        int i = f % KN_INPUT_RING_SIZE;
        if (rb.applied_tag_frame[i] != f || rb.applied_tag[i] >= tag) return f;
    }
    return -1;
}

int kn_feed_input(int slot, int frame, int buttons, int lx, int ly, int cx, int cy) {
    int misprediction = 0;
    if (!rb.initialized || slot < 0 || slot >= KN_MAX_PLAYERS) return 0;

    int idx = frame % KN_INPUT_RING_SIZE;
    kn_input_t real_input = {buttons, lx, ly, cx, cy, 1, frame};

    /* Check if this corrects a prediction.
     * Validate the predicted_values entry has the right frame — the ring
     * buffer at idx may contain stale predictions from 256 frames ago. */
    if (rb.predicted[slot][idx] && rb.predicted_values[slot][idx].frame == frame) {
        kn_input_t *pred = &rb.predicted_values[slot][idx];
        if (kn_neural_enabled) {
            int late = rb.frame - frame;
            int cost = late < 1 ? 1 : late > 7 ? 7 : late;
            const int actual_words[5] = {buttons, lx, ly, cx, cy};
            kn_neural_observe(&rb.neural_prediction[slot], frame, cost, actual_words);
            kn_cost_observe(&rb.stick_prediction[slot], frame, cost, &real_input);
        }
        /* Exact prediction match. A predicted stick value that differs from
         * the real one by any amount leaves different game state on the
         * peer that predicted it (SSB64 stores raw stick bytes, and walk
         * speed, air drift and DI all scale with them), so every
         * difference must roll back. This replaced a zone tolerance that
         * accepted differences up to 11 units without a rollback and let
         * peers drift. Local stick jitter is filtered at the source instead
         * (dead-band in netplay-rollback.js), so held sticks repeat exact
         * values and predict correctly. */
        int exact_match = (pred->buttons == buttons) && pred->lx == lx && pred->ly == ly
                          && pred->cx == cx && pred->cy == cy;
        rb.predicted[slot][idx] = 0;

        if (exact_match) {
            rb.correct_predictions++;
        } else if (frame < rb.frame) {
            /* T1/T2: categorize the misprediction for logging + aggregate stats */
            int btn_xor = pred->buttons ^ buttons;
            int lx_d = lx - pred->lx;
            int ly_d = ly - pred->ly;
            int cx_d = cx - pred->cx;
            int cy_d = cy - pred->cy;
            int stick_diff = (lx_d | ly_d | cx_d | cy_d) != 0;
            if (btn_xor && stick_diff)      rb.both_mispredictions++;
            else if (btn_xor)               rb.button_mispredictions++;
            else if (stick_diff)            rb.stick_mispredictions++;

            /* Fix 1: Visible rollback depth cap.
             *
             * rb.max_frames (the ring size) is large (12-20) to tolerate
             * real network jitter. Rollbacks deeper than ~7 frames (~117ms)
             * become perceptible but the cap also has to be high enough to
             * actually correct real mispredictions on jittery networks.
             *
             * History of this constant:
             *   - First shipped at 3 (commit d317925) → too tight, broke
             *     determinism on high-RTT networks (depth-4+ mispredictions
             *     were silently dropped, peers diverged in match 34d3299e)
             *   - Bumped to 7 (this commit) → matches Fightcade's default
             *     rollback window. ~117ms of visible rewind is at the edge
             *     of perception but absorbs most network jitter spikes.
             *
             * Mispredictions deeper than this are still silently dropped
             * (failedRollbacks++), so on truly bad networks the game will
             * still tolerate drift instead of snapping — but at the
             * expense of visible state divergence. Tuning this value is
             * a trade between "snap feel" and "desync resistance". */
            /* Dynamic cap: delay_frames + 4 ensures rollback can always
             * correct mispredictions at the apply frame. With delay=11,
             * a misprediction has depth=11 at minimum — the old hardcoded
             * cap of 7 silently dropped every single rollback.
             *
             * True rollback netcode (rb.true_rollback=1): rollback depth is
             * determined by network RTT/2 + jitter, NOT by delay_frames any
             * more. With delay=1 and 80ms RTT, depth still runs 5-7 frames
             * per the demo's measured distribution. The +4 margin was sized
             * for delay≥4; under true rollback we bump to +10 (capped at
             * KN_MAX_VISIBLE_ROLLBACK_DEPTH=12) so the same headroom exists
             * across the new low-delay range without dropping mispredicts. */
            #ifndef KN_MAX_VISIBLE_ROLLBACK_DEPTH
            /* 7 = matches Skullgirls / Mortal Kombat 11; one frame
             * tighter than GGPO's default of 8. Capping deeper means
             * shorter perceptible freeze windows during replay (depth
             * × 16.67ms / burst), at the cost of silently dropping
             * mispredictions deeper than 7 (DEEP-MISPREDICT-SKIP).
             * The demo pairs this with an RTT slider capped at 110 ms
             * (see RTT_SLIDER_MAX in demo.js) so spike-driven depth
             * stays under the cap across the entire slider range —
             * past ~110 ms RTT the depth math (latency_frames + spike
             * frames) crosses 7 and rollbacks would silently drop. */
            #define KN_MAX_VISIBLE_ROLLBACK_DEPTH 7
            #endif
            int visible_rb_max;
            if (rb.true_rollback) {
                int proposed = rb.delay_frames + 10;
                visible_rb_max = (proposed < KN_MAX_VISIBLE_ROLLBACK_DEPTH)
                               ? proposed
                               : KN_MAX_VISIBLE_ROLLBACK_DEPTH;
            } else {
                visible_rb_max = rb.delay_frames + 4;
            }
            int rb_target = rb_rollback_target(frame, rb.frame);
            int depth = rb.frame - rb_target;
            if (rb_target < 0) {
                /* No frame before rb.frame applied this input yet (it
                 * arrived during a replay that hasn't reached it); the
                 * replay will read the real value. */
                rb_log("MISPREDICTION-NO-REWIND slot=%d f=%d myF=%d", slot, frame, rb.frame);
            } else if (depth > visible_rb_max) {
                /* Too deep to rewind invisibly — accept drift */
                rb.failed_rollbacks++;
                rb_log("DEEP-MISPREDICT-SKIP slot=%d f=%d target=%d myF=%d depth=%d (cap=%d delay=%d) btn_xor=0x%x lx_d=%d ly_d=%d cx_d=%d cy_d=%d",
                    slot, frame, rb_target, rb.frame, depth, visible_rb_max, rb.delay_frames, btn_xor, lx_d, ly_d, cx_d, cy_d);
            } else if (depth <= rb.max_frames) {
                int ring_idx = rb_target % rb.ring_size;
                if (rb.ring_frames[ring_idx] == rb_target) {
                    if (rb.pending_rollback < 0 || rb_target < rb.pending_rollback) {
                        rb.pending_rollback = rb_target;
                        rb_log("MISPREDICTION slot=%d f=%d target=%d myF=%d depth=%d btn_xor=0x%x lx_d=%d ly_d=%d cx_d=%d cy_d=%d",
                            slot, frame, rb_target, rb.frame, depth, btn_xor, lx_d, ly_d, cx_d, cy_d);
                    }
                    misprediction = 1;
                } else {
                    /* R3 VIOLATION: state for this frame was overwritten.
                     * With every-frame saves this should never happen. */
                    rb.failed_rollbacks++;
                    rb.fatal_stale_f = rb_target;
                    rb.fatal_stale_ring_idx = ring_idx;
                    rb.fatal_stale_actual = rb.ring_frames[ring_idx];
                    rb.fatal_stale_pending = 1;
                    rb_log("FATAL-RING-STALE slot=%d f=%d myF=%d depth=%d ring[%d]=%d btn_xor=0x%x lx_d=%d ly_d=%d cx_d=%d cy_d=%d",
                        slot, frame, rb.frame, depth, ring_idx, rb.ring_frames[ring_idx], btn_xor, lx_d, ly_d, cx_d, cy_d);
                }
            } else {
                /* SILENT DESYNC: misprediction too old to roll back */
                rb.failed_rollbacks++;
                rb_log("FAILED-ROLLBACK slot=%d f=%d myF=%d depth=%d (exceeds max=%d) btn_xor=0x%x lx_d=%d ly_d=%d cx_d=%d cy_d=%d",
                    slot, frame, rb.frame, depth, rb.max_frames, btn_xor, lx_d, ly_d, cx_d, cy_d);
            }
        }
    }

    /* Store real input. Always write the frame-indexed ring so late inputs
     * can still correct old predictions, but update dead-reckoning history
     * only monotonically. DataChannel callbacks can deliver older frames
     * after newer ones (unordered transport, artificial jitter, reconnect
     * backlog). Letting an old frame rewrite last_known makes future
     * predictions depend on callback race order instead of input frame order. */
    rb.inputs[slot][idx] = real_input;
    if (!rb.slot_active[slot]) {
        rb.prev_known[slot] = real_input;
        rb.last_known[slot] = real_input;
        rb.slot_active[slot] = 1;
    } else if (frame > rb.last_known[slot].frame) {
        rb.prev_known[slot] = rb.last_known[slot];
        rb.last_known[slot] = real_input;
    } else if (frame == rb.last_known[slot].frame) {
        rb.last_known[slot] = real_input;
    }
    if (frame > rb.confirmed_frame[slot])
        rb.confirmed_frame[slot] = frame;
    return misprediction;
}

/* ── Pre-tick: save state, store input, predict ──────────────────── */
/* Returns: >= 0 = current frame (normal), < -1 = rollback occurred,
 * replay needed from frame (-return - 2) to current frame.
 * e.g., return -5 means replay 3 frames starting from (current - 3). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_pre_tick(int buttons, int lx, int ly, int cx, int cy, int frame_adv) {
    int s, idx, apply_frame;
    if (!rb.initialized) return -1;

    if (rb.endpoint_save_pending && rb.replay_remaining == 0) {
        int endpoint_idx = rb.frame % rb.ring_size;
        rb_save_slot(endpoint_idx, rb.frame, 1);
        rb.endpoint_save_pending = 0;
        rb_log("C-REPLAY-ENDPOINT-SAVED-DEFERRED f=%d save_idx=%d",
            rb.frame, endpoint_idx);
    }

    /* ── Pacing gate: if JS says we're too far ahead, maintain ring and skip ──
     * frame_adv >= 0 means JS computed a valid frame advantage.
     *
     * Legacy (rb.true_rollback=0): visible_rb_max=delay+4, pacing=delay+2.
     *   The +2 margin keeps the throttle slightly ahead of the rollback
     *   tolerance so a late misprediction can still rewind cleanly.
     * True rollback: pacing=delay+8 — purely a safety net for runaway
     *   frame advantage (e.g. peer disconnected). NOT margin-coupled to
     *   the misprediction-handler cap (KN_MAX_VISIBLE_ROLLBACK_DEPTH=7),
     *   because the cap is intentionally tight and the natural RTT/2
     *   frame_adv at 100+ ms RTT routinely exceeds it. Rollbacks deeper
     *   than the cap are silently dropped (DEEP-MISPREDICT-SKIP) instead
     *   of forcing a throttle. */
    int pacing_threshold;
    if (rb.true_rollback) {
        /* True rollback: pacing only fires as a safety net for runaway
         * frame advantage — it's NOT tied to the visible-rollback cap.
         * The previous formula min(delay+8, KN_MAX_VISIBLE_ROLLBACK_DEPTH-2)
         * was a margin-below-cap safeguard, but with the cap tightened to
         * 7 to match Skullgirls/MK11, that margin collapses to 5 — which
         * is below the natural RTT/2 frame_adv at 100+ ms RTT. Keeping
         * them coupled would make the engine throttle constantly on any
         * cross-state network. Decouple: pacing fires at delay+8 (a
         * generous safety net), rollbacks beyond cap silently drop into
         * DEEP-MISPREDICT-SKIP as documented. */
        pacing_threshold = rb.delay_frames + 8;
    } else {
        pacing_threshold = rb.delay_frames + 2;
    }
    if (frame_adv >= 0 && frame_adv >= pacing_threshold &&
        rb.pending_rollback < 0 && rb.replay_remaining == 0) {
        int ring_needs_save = 0;
        if (rb.last_save_frame < 0 ||
            (rb.frame - rb.last_save_frame) >= rb.ring_size / 2) {
            ring_needs_save = 1;
        }
        if (!ring_needs_save && rb.frame > rb.max_frames) {
            int oldest_window_frame = rb.frame - rb.max_frames;
            int oldest_idx = oldest_window_frame % rb.ring_size;
            if (rb.ring_frames[oldest_idx] != oldest_window_frame) {
                ring_needs_save = 1;
            }
        }
        if (ring_needs_save) {
            int save_idx = rb.frame % rb.ring_size;
            rb_save_slot(save_idx, rb.frame, 1);
        }
        return 3; /* ring maintained, skip frame advance */
    }

    /* ── Deferred-rollback bypass ──
     * When kn_set_deferred_rollback(1) was called by JS, the engine
     * leaves pending_rollback set BUT does not execute the rewind+replay
     * branch. JS reads pending_rollback via kn_peek_pending_rollback,
     * dispatches the replay to the shadow worker, and lets main continue
     * predicting forward. When the worker reply lands, JS applies the
     * corrected state via kn_apply_split_state_partial_with_aux (which
     * clears pending_rollback) and runs a local fast-forward replay to
     * converge from the apply frame to where main was when the apply
     * landed.
     *
     * If pending_rollback is set but deferred mode is on AND we're already
     * mid-replay (replay_remaining > 0), do NOT skip — finish the current
     * replay first. New cascade rollbacks during a deferred dispatch
     * should be handled synchronously by JS turning deferred mode OFF
     * before pre_tick fires (see _workerCoprocPending check). */
    if (rb_deferred_rollback_flag && rb.pending_rollback >= 0 && rb.replay_remaining == 0) {
        rb_log("C-PRETICK-DEFERRED pending=%d frame=%d (skipping rewind; JS will apply via worker)",
            rb.pending_rollback, rb.frame);
        /* Fall through to normal forward processing below. pending_rollback
         * stays set so kn_peek_pending_rollback returns it. */
    } else
    /* ── Handle pending rollback: restore state, start amortized catch-up ──
     *
     * P3: Preempt an active replay if a newer (earlier-frame) misprediction
     * arrives — e.g., a slow packet finally delivered for a frame before the
     * current replay window's start. Continuing the stale replay would waste
     * frames on known-wrong state. We discard replay_remaining and restart
     * from the earlier frame; retro_unserialize fully overwrites emulator
     * state, so no bookkeeping is needed to "undo" the partial replay. */
    if (rb.pending_rollback >= 0 &&
        (rb.replay_remaining == 0 || rb.pending_rollback < rb.replay_start)) {
        int rb_frame = rb.pending_rollback;
        int depth = rb.frame - rb_frame;
        int ring_idx = rb_frame % rb.ring_size;
        if (rb.replay_remaining > 0) {
            /* Preempting an active replay — restore full RDRAM to pre-replay
             * values FIRST, so the partial replay's mutations don't
             * contaminate the next save. */
            if (rb.rdram_base && rb.saved_rdram)
                memcpy(rb.rdram_base, rb.saved_rdram, 0x800000);
            rb_log("C-REPLAY-PREEMPT old_start=%d old_remaining=%d new_start=%d",
                rb.replay_start, rb.replay_remaining, rb_frame);
            rb.replay_remaining = 0;
        }
        rb.pending_rollback = -1;

        if (rb.ring_frames[ring_idx] == rb_frame && depth > 0 && depth <= rb.max_frames) {
            /* Save full RDRAM BEFORE state restore. These are the "real"
             * values that both peers agree on. Replay will mutate them,
             * but we restore the entire 8MB after replay ends. */
            if (rb.rdram_base && rb.saved_rdram)
                memcpy(rb.saved_rdram, rb.rdram_base, 0x800000);

            if (!rb_restore_slot_state(ring_idx)) {
                rb.failed_rollbacks++;
                rb_log("RESTORE-FAILED f=%d ring[%d]=%d depth=%d backend=%d (failed_rollbacks=%d)",
                    rb_frame, ring_idx, rb.ring_frames[ring_idx], depth,
                    rb.state_backend, rb.failed_rollbacks);
                return 0;
            }
            /* R1: retro_unserialize invalidates the Emscripten rAF runner
             * captured by JS's overrideRAF interceptor. JS must re-capture
             * it via pauseMainLoop/resumeMainLoop before the next
             * stepOneFrame call, or the replay runs as silent no-ops.
             * The split-RDRAM backend does not call retro_unserialize, so it
             * deliberately skips the runner refresh.
             * See docs/netplay-invariants.md §R1. */
            rb.did_restore = rb_using_split_state() ? 0 : 1;
            rb.rollback_count++;
            if (depth > rb.max_depth) rb.max_depth = depth;
            rb.replay_remaining = depth;
            rb.replay_target = rb.frame;
            KN_HASH_ON_REPLAY_ENTER(rb_frame);
            rb.frame = rb_frame;
            rb.replay_depth = depth;
            rb.replay_start = rb_frame;
            rb_log("C-REPLAY-START f=%d depth=%d target=%d replay_remaining=%d replay_depth=%d",
                rb_frame, depth, rb.replay_target, rb.replay_remaining, rb.replay_depth);
        } else {
            /* Restore impossible — treat as silent desync so P4 resync path triggers */
            rb.failed_rollbacks++;
            rb_log("RESTORE-FAILED f=%d ring[%d]=%d depth=%d (failed_rollbacks=%d)",
                rb_frame, ring_idx, rb.ring_frames[ring_idx], depth, rb.failed_rollbacks);
        }
    }

    /* Defensive: if rollback just restored state (did_restore=1) but
     * replay_remaining is unexpectedly 0, something corrupted it between
     * the assignment at line ~801 and the check below. Re-derive from
     * frame position so the replay executes instead of being silently
     * skipped (which causes the first replay frame to run as a normal
     * tick with wrong inputs → permanent desync).
     * If this fires, log loudly for root cause investigation. */
    if (rb.did_restore && rb.replay_remaining <= 0 &&
        rb.replay_target > rb.frame) {
        int expected = rb.replay_target - rb.frame;
        rb_log("REPLAY-REMAINING-FIXUP was=%d expected=%d frame=%d target=%d",
            rb.replay_remaining, expected, rb.frame, rb.replay_target);
        rb.replay_remaining = expected;
        rb.replay_depth = expected; /* re-expose to JS */
    }

    /* ── Amortized catch-up: prepare 1 replay frame, JS will step it ──
     * During catch-up, C writes inputs + saves state, then returns 2.
     * JS handles the actual emulator step via stepOneFrame() — same code
     * path as normal play. This is the only way to guarantee bit-identical
     * execution between normal play and replay. */
    if (rb.replay_remaining > 0) {
        /* Replay a frame with the remote input frame it applied the first
         * time. Recomputing from the current delay would re-run frames from
         * before a delay change (the demo flips 1 <-> 4 on every rollback
         * ON/OFF toggle) with different inputs than they originally used. */
        int replay_apply = rb.frame - rb.delay_frames;
        {
            int ti = rb.frame % KN_INPUT_RING_SIZE;
            if (rb.applied_tag_frame[ti] == rb.frame) replay_apply = rb.applied_tag[ti];
        }
        int save_idx = rb.frame % rb.ring_size;
        rb_record_applied_tag(rb.frame, replay_apply);

        /* Save state for this frame BEFORE stepping.
         * R5 diagnostic: log the replay frame details. */
        rb_log("C-REPLAY-FRAME f=%d remaining=%d apply=%d save_idx=%d",
            rb.frame, rb.replay_remaining, replay_apply, save_idx);
        rb_save_slot(save_idx, rb.frame, 0);

        /* Write inputs for this replay frame (logged for divergence detection).
         *
         * True rollback (rb.true_rollback=1): mirror the JS forward-tick split
         * in netplay-rollback.js. LOCAL is applied at rb.frame (current);
         * REMOTE is applied at replay_apply (delayed, from C ring or predicted).
         * If we wrote ALL slots from replay_apply during replay while the
         * forward path wrote local-at-current, replay would simulate with a
         * stale local input the original frame never used → R4 LIVE-MISMATCH
         * fires every replay frame → silent state divergence.
         *
         * Legacy (rb.true_rollback=0): all slots from replay_apply, matching
         * the legacy JS forward path that also writes all slots from applyFrame.
         */
        if (rb.true_rollback) {
            int s;
            int local_idx = rb.frame % KN_INPUT_RING_SIZE;
            char inputs_str[256];
            int pos = 0;
            /* LOCAL at replay_apply, like every other slot */
            (void)local_idx;
            kn_input_t *li = replay_apply >= 0
                ? &rb.inputs[rb.local_slot][replay_apply % KN_INPUT_RING_SIZE] : NULL;
            int li_present = (li && li->present && li->frame == replay_apply);
            if (li_present) {
                kn_write_controller(rb.local_slot, li->buttons, li->lx, li->ly, li->cx, li->cy);
            } else {
                kn_write_controller(rb.local_slot, 0, 0, 0, 0, 0);
            }
            if (pos < (int)sizeof(inputs_str) - 32) {
                pos += snprintf(inputs_str + pos, sizeof(inputs_str) - pos,
                    "L%d@%d[%d,%d,%d,%c] ", rb.local_slot, replay_apply,
                    li_present ? li->buttons : 0,
                    li_present ? li->lx : 0,
                    li_present ? li->ly : 0,
                    li_present ? 'L' : 'Z');
            }
            /* REMOTE at replay_apply */
            for (s = 0; s < KN_MAX_PLAYERS; s++) {
                if (s == rb.local_slot) continue;
                int btn = 0, lx = 0, ly = 0, cx = 0, cy = 0;
                char origin = '?';
                if (s < rb.num_players && replay_apply >= 0) {
                    int idx = replay_apply % KN_INPUT_RING_SIZE;
                    kn_input_t *inp = &rb.inputs[s][idx];
                    /* Input still unconfirmed: re-predict from the newest
                     * real input instead of replaying the stale forward-pass
                     * guess. A rollback happens because a newer real input
                     * arrived; replaying the old guess for the frames still
                     * in flight made each of their arrivals mispredict again,
                     * so one input change became a chain of rollbacks. The
                     * new guess is stored as the prediction, so later
                     * arrivals are checked against what this replay ran. */
                    int unconfirmed = (inp->present && inp->frame == replay_apply && rb.predicted[s][idx]);
                    int missing = !(inp->present && inp->frame == replay_apply);
                    if (rb.slot_active[s] && (unconfirmed || missing)) {
                        kn_input_t pred_input = rb_predict_input(s, replay_apply);
                        if (missing) rb.prediction_count++;
                        *inp = pred_input;
                        inp->present = 1;
                        inp->frame = replay_apply;
                        rb.predicted[s][idx] = 1;
                        rb.predicted_values[s][idx] = pred_input;
                        rb.predicted_values[s][idx].frame = replay_apply;
                    }
                    if (inp->present && inp->frame == replay_apply) {
                        btn = inp->buttons; lx = inp->lx; ly = inp->ly; cx = inp->cx; cy = inp->cy;
                        origin = rb.predicted[s][idx] ? 'P' : 'R';
                        kn_write_controller(s, btn, lx, ly, cx, cy);
                    } else {
                        origin = 'Z';
                        kn_write_controller(s, 0, 0, 0, 0, 0);
                    }
                } else {
                    origin = (s < rb.num_players) ? 'Z' : 'X';
                    kn_write_controller(s, 0, 0, 0, 0, 0);
                }
                if (pos < (int)sizeof(inputs_str) - 32) {
                    pos += snprintf(inputs_str + pos, sizeof(inputs_str) - pos,
                        "R%d@%d[%d,%d,%d,%c] ", s, replay_apply, btn, lx, ly, origin);
                }
            }
            rb_log("REPLAY-INPUT-TR f=%d %s", rb.frame, inputs_str);
        } else if (replay_apply >= 0) {
            write_frame_inputs_logged(replay_apply, 1);
        } else {
            int s;
            for (s = 0; s < KN_MAX_PLAYERS; s++)
                kn_write_controller(s, 0, 0, 0, 0, 0);
        }

        /* Pre-frame setup (frame time, event queue normalization, audio
         * reset, RNG sync) is handled by JS stepOneFrame() — the same code
         * path as normal play. Calling setup_frame() HERE would double-call
         * normalize/reset and introduce ordering differences between replay
         * and normal play, causing progressive state divergence.
         *
         * JS will call stepOneFrame() which goes through the rAF/runner
         * pipeline — bit-identical to normal play. Then JS calls
         * kn_post_tick which advances rb.frame and decrements replay_remaining. */
        return 2; /* 2 = JS should step the emulator for a replay frame */
    }

    /* ── Store local input ── */
    {
        int local_idx = rb.frame % KN_INPUT_RING_SIZE;
        rb.inputs[rb.local_slot][local_idx].buttons = buttons;
        rb.inputs[rb.local_slot][local_idx].lx = lx;
        rb.inputs[rb.local_slot][local_idx].ly = ly;
        rb.inputs[rb.local_slot][local_idx].cx = cx;
        rb.inputs[rb.local_slot][local_idx].cy = cy;
        rb.inputs[rb.local_slot][local_idx].present = 1;
        rb.inputs[rb.local_slot][local_idx].frame = rb.frame;
    }

    /* ── Check remote inputs for apply frame ── */
    apply_frame = rb.frame - rb.delay_frames;
    rb_record_applied_tag(rb.frame, apply_frame);
    rb.has_active_predictions = 0;
    if (apply_frame >= 0) {
        for (s = 0; s < rb.num_players; s++) {
            if (s == rb.local_slot) continue;
            /* Skip empty slots — num_players is always 4 (KN_MAX_PLAYERS)
             * for slot mapping, but only occupied slots send input. Without
             * this check, empty slots are "predicted" every frame, setting
             * has_active_predictions=1 and defeating the serialize skip.
             * A slot is considered empty if kn_feed_input has NEVER been
             * called for it (last_known stays zeroed from calloc). We
             * detect this by checking if last_known has ever been written
             * via a flag set by kn_feed_input. */
            if (!rb.slot_active[s]) continue;
            idx = apply_frame % KN_INPUT_RING_SIZE;
            /* Guard against stale ring entries: the present flag from a
             * previous cycle (256 frames ago) can still be set. Verify
             * the stored frame number matches apply_frame. */
            /* Check if this slot's input needs prediction. A slot needs
             * prediction if the input is missing OR if a prior tick already
             * predicted it (present=1 but predicted[]=1). In both cases,
             * kn_feed_input may later arrive with a different value,
             * triggering a misprediction — so we need state in the ring. */
            int needs_prediction = !rb.inputs[s][idx].present
                                || rb.inputs[s][idx].frame != apply_frame
                                || rb.predicted[s][idx];
            if (needs_prediction && (!rb.inputs[s][idx].present || rb.inputs[s][idx].frame != apply_frame)) {
                /* Predict: dead-reckoning for stick, repeat-last for buttons.
                 * Extrapolate stick position based on velocity between the
                 * two most recent real inputs. Buttons are binary so
                 * repeat-last is optimal (you're either pressing or not).
                 *
                 * Clamped to N64 stick range [-83, 83] to prevent
                 * extrapolation from producing out-of-range values. */
                kn_input_t pred_input = rb_predict_input(s, apply_frame);
                /* Detect ring-wrap: this slot was previously predicted for a
                 * different (older) frame whose real input never arrived to
                 * verify it. The old prediction will never be checked once we
                 * overwrite the slot here. Track it so the books balance:
                 * prediction_count = correct + rollbacks + failed + clobbered.
                 * Doesn't change determinism — purely diagnostic. */
                if (rb.predicted[s][idx] && rb.predicted_values[s][idx].frame != apply_frame) {
                    rb.clobbered_predictions++;
                }
                rb.inputs[s][idx] = pred_input;
                rb.inputs[s][idx].present = 1;
                rb.inputs[s][idx].frame = apply_frame;
                rb.predicted[s][idx] = 1;
                rb.predicted_values[s][idx] = pred_input;
                rb.predicted_values[s][idx].frame = apply_frame;
                rb.prediction_count++;
                rb.has_active_predictions = 1;
            } else if (needs_prediction) {
                /* Input is present but was predicted on a prior tick.
                 * Still counts as active prediction for serialize gate. */
                rb.has_active_predictions = 1;
            }
        }
    }

    /* ── Save state for current frame ──
     * Every frame, while another player's slot is active.
     *
     * A dirty-input gate once skipped saves when inputs didn't change and
     * left ring gaps: FATAL-RING-STALE at f=23410, 4 mispredictions that
     * couldn't be rolled back, characters diverged. A frame a rollback can
     * go back to is always saved since.
     *
     * A rollback goes back to a frame only for an input that frame's
     * kn_pre_tick predicted (kn_feed_input checks predicted[slot][tag];
     * rb_rollback_target finds the frame that applied the tag), and this
     * kn_pre_tick predicts only an active slot (above). So while no slot but
     * this page's own is active, no rollback can come back to this frame:
     * a page alone in a match (at a delay of 0), or one whose other players
     * all left (kn_rollback_slot_reset). Its save, 3-6 ms of a 16.6 ms frame,
     * is skipped. The first input kn_feed_input takes for another slot makes
     * it active, and the next kn_pre_tick saves again; a player who joins a
     * solo match arrives after the re-arm (kn_rollback_init), which starts
     * the ring over anyway. specs/solo_save.qnt, noTargetLostToTheGate: no
     * rollback misses a frame the every-frame ring has. A switch from JS's
     * roster instead loses one (solo_save_roster): a player's first input can
     * come before the roster that lists them.
     *
     * A skipped save forgets the sparse save mode's baseline, as kn_set_frame
     * does: the first save after the stretch is whole, not diffed against a
     * copy older than the frame before it (everyCopyIsWhole). */
    {
        int other_active = 0;
        for (s = 0; s < KN_MAX_PLAYERS; s++) {
            if (s != rb.local_slot && rb.slot_active[s]) { other_active = 1; break; }
        }
        if (!other_active) {
            if (!rb.save_skipping)
                rb_log("SAVE-SKIP from f=%d: no other slot is active", rb.frame);
            rb.save_skipping = 1;
            rb.serialize_skip_count++;
            rb.baseline_initialized = 0;
        } else {
            int save_idx = rb.frame % rb.ring_size;
            if (rb.save_skipping) {
                rb_log("SAVE-RESUME f=%d (%d skipped in all)", rb.frame, rb.serialize_skip_count);
                rb.save_skipping = 0;
            }
            if (rb.last_save_frame != rb.frame) {
                rb_save_slot(save_idx, rb.frame, 1);
            }
        }
    }

    /* Input writing is done by JS using kn_get_input + writeInputToMemory */
    /* R5 diagnostic: log if replay_depth is nonzero at normal-tick return.
     * This should never happen — if replay_depth was set, replay_remaining
     * should also be > 0 and we'd return 2 above. If this fires, something
     * corrupted replay_remaining without clearing replay_depth. */
    if (rb.replay_depth > 0) {
        rb_log("R5-DIAG return=0 but replay_depth=%d replay_remaining=%d "
               "pending_rb=%d did_restore=%d frame=%d target=%d",
               rb.replay_depth, rb.replay_remaining,
               rb.pending_rollback, rb.did_restore,
               rb.frame, rb.replay_target);
        rb.replay_depth = 0; /* Clear stale value so JS doesn't false-positive */
    }
    return 0; /* 0 = normal tick, JS should do stepOneFrame */
}

/* ── Gameplay address table (used by kn_post_tick stash + kn_gameplay_hash) ── */

#include "kn_gameplay_addrs.h"

/* Definition. Declaration is in the header (kn_gameplay_addrs.h).
 *
 * The array body below is the existing 41-entry table moved out of
 * static-declaration form into extern-linkage form. Every entry, every
 * comment, every cautionary block is preserved verbatim — the only
 * substitutions are named-constant macros for the entries that have
 * named constants in the header.
 *
 * Verbatim preservation rule:
 *   - All cautionary comments (PRIOR STATE BROKE FOR 9 MONTHS, REMOVED
 *     2026-04-24 audio-tic block, fighter-manager counters explanation,
 *     CSS state header) are kept exactly as they were in kn_rollback.c.
 *   - Only the numeric literals listed in the substitution map below are
 *     replaced with named constants from kn_gameplay_addrs.h.
 *   - The 32 CSS entries (0x13BAD0..0x13BD44) keep their raw hex literals
 *     because they are individual struct offsets, not header constants.
 *
 * Substitution map (apply only to entries that match exactly):
 *     0xA4AD0            → KN_ADDR_SCENE_CURR
 *     { 0xA4EF8, 32 }    → { KN_ADDR_VS_BATTLE_HEADER, KN_SIZE_VS_BATTLE_HEADER }
 *     0xA4F23            → KN_ADDR_PLAYER_STOCKS_BASE + 0*KN_PLAYER_STRIDE
 *     0xA4F97            → KN_ADDR_PLAYER_STOCKS_BASE + 1*KN_PLAYER_STRIDE
 *     0xA500B            → KN_ADDR_PLAYER_STOCKS_BASE + 2*KN_PLAYER_STRIDE
 *     0xA507F            → KN_ADDR_PLAYER_STOCKS_BASE + 3*KN_PLAYER_STRIDE
 *     0x03B940           → KN_ADDR_SY_UTILS_RANDOM_SEED
 *     0x130D90           → KN_ADDR_FT_PLAYERS_NUM
 *     0x130D94           → KN_ADDR_FT_MOTION_COUNT
 */
const kn_gameplay_addr_t kn_gameplay_addrs[] = {
    /* ── Screen + VS match state ────────────────────────────────────
     * Addresses cross-verified 2026-04-23 against smash64r decomp
     * source (lib/ssb-decomp-re/src/sc/scmanager.c + sctypes.h).
     *
     * PRIOR STATE BROKE FOR 9 MONTHS: old table sampled
     * gSCManagerTransferBattleState at 0x800A4D08 (a SCRATCH buffer
     * used only during scene transitions) instead of
     * gSCManagerVSBattleState at 0x800A4EF8 (the live VS state). The
     * transfer buffer is non-deterministic cross-peer because it holds
     * whatever fragment was copied during the last scene transition,
     * which depends on unsynchronized audio-HLE/RDMA timing. Result:
     * RB-CHECK mismatch fired f=149+ on every match, sending the
     * rollback engine into thousands of spurious replays and masking
     * actual determinism status with noise.
     *
     * CORRECTION (2026-11): the labels above are the wrong way round. A
     * normal VS match runs from the transfer struct at 0x800A4D08
     * (gSCManagerBattleState points at it; a RAM dump of a match shows its
     * game_status 1 and live stock counts). gSCManagerVSBattleState at
     * 0x800A4EF8 is used for sudden death and is dormant otherwise, which
     * is why the mismatches stopped: from then on this hash compared a
     * struct that does not change, and could not see a stock count that
     * differed between peers.
     *
     * The entries below read the live struct again, and the other one
     * as well. The mismatches from
     * f=149 that the note above reports did not come back: two-player runs
     * compare this hash on every frame, menus included, and the PR that
     * made this change lists them. One-byte entries are also read at the
     * right byte now (kn_gameplay_addr_offset), which they were not then.
     * See kn_gameplay_addrs.h.
     *
     * The old "P1-P4 stock count" entries also used offset 0x2B within
     * the player struct. In SCPlayerData, offset 0x2B is the LSB of
     * the undocumented u32 `unk_pblock_0x28` field, NOT stock_count
     * (which is at offset 0xB). So those entries hashed unknown
     * undocumented data that may or may not even be initialized.
     *
     * The old "fighter struct" entries at 0x80130D8C etc pointed to
     * sFTManagerPartsAllocBuf and sc1pstageclear symbols — there is
     * no fixed-address per-player fighter struct in SSB64 (live
     * fighters are pooled GObjs). Those entries are removed entirely;
     * SCPlayerData.stock_count is our only cross-peer-deterministic
     * per-player fixed-address signal. Fine-grained live damage
     * tracking would require walking the GObj pool.
     */
    { KN_ADDR_SCENE_CURR, 1 },   /* gSCManagerSceneData.scene_curr */

    /* The live battle state's header (32 bytes) covers
     * game_type, gkind, is_team_battle, game_rules, pl_count,
     * cp_count, time_limit, stocks, handicap, is_team_attack,
     * is_stage_select, damage_ratio, item_toggles, is_reset_players,
     * game_status, time_remain, time_passed, item_appearance_rate,
     * and is_show_score/is_not_teamshadows bitfields. */
    { KN_ADDR_LIVE_BATTLE_HEADER, KN_SIZE_VS_BATTLE_HEADER },

    /* The live battle state's players[N].stock_count
     *   base 0xA4D08 + players offset 0x20 + player index * 0x74
     *   + stock_count offset 0xB within SCPlayerData. */
    { KN_ADDR_LIVE_PLAYER_STOCKS_BASE + 0*KN_PLAYER_STRIDE, 1 },   /* P1 stock_count */
    { KN_ADDR_LIVE_PLAYER_STOCKS_BASE + 1*KN_PLAYER_STRIDE, 1 },   /* P2 stock_count */
    { KN_ADDR_LIVE_PLAYER_STOCKS_BASE + 2*KN_PLAYER_STRIDE, 1 },   /* P3 stock_count */
    { KN_ADDR_LIVE_PLAYER_STOCKS_BASE + 3*KN_PLAYER_STRIDE, 1 },   /* P4 stock_count */

    /* The copy the game uses for sudden death, same layout. It was all
     * this table read of the battle state until 2026-11, and two peers
     * never differed on it in a healthy match, so keeping it costs nothing
     * and keeps a sudden death covered. */
    { KN_ADDR_SUDDEN_DEATH_BATTLE_HEADER, KN_SIZE_VS_BATTLE_HEADER },
    { KN_ADDR_SUDDEN_DEATH_PLAYER_STOCKS_BASE + 0*KN_PLAYER_STRIDE, 1 },
    { KN_ADDR_SUDDEN_DEATH_PLAYER_STOCKS_BASE + 1*KN_PLAYER_STRIDE, 1 },
    { KN_ADDR_SUDDEN_DEATH_PLAYER_STOCKS_BASE + 2*KN_PLAYER_STRIDE, 1 },
    { KN_ADDR_SUDDEN_DEATH_PLAYER_STOCKS_BASE + 3*KN_PLAYER_STRIDE, 1 },
    /* RNG seed — sample the REAL game RNG so cross-peer divergence at
     * char-pick time surfaces via RB-CHECK. Prior table sampled 0x05B940
     * which was thought to be the seed but is actually gSYAudioHeapBuffer
     * (offset +0x14670). sSYUtilsRandomSeed is at 0x03B940 per decomp
     * (lib/ssb-decomp-re/src/sys/utils.c:13). sRandomSeed1/2 at 0x03D320
     * / 0x03D324 were briefly included but are audio-library LCG state
     * (lib/ssb-decomp-re/src/libultra/n_audio/n_env.c:109-110) — NOT game
     * RNG, cross-peer non-deterministic because audio HLE is non-deterministic.
     * Removed so they don't make the gameplay hash permanently noisy. */
    { KN_ADDR_SY_UTILS_RANDOM_SEED, 4 },  /* sSYUtilsRandomSeed (primary LCG) */

    /* ── CSS (Character Select Screen) state ──────────────────────────
     * VS CSS_PLAYER_STRUCT at N64 0x8013BA88, 0xBC bytes per player.
     * These fields determine which character each player picks. If any
     * diverge between peers, the match will desync on stage/char. */

    /* P1 CSS state (base 0x8013BA88 → RDRAM 0x13BA88) */
    { 0x13BAD0, 4 },  /* P1 css char_id (+0x48) */
    { 0x13BADC, 4 },  /* P1 css cursor_state (+0x54) */
    { 0x13BAE0, 4 },  /* P1 css selected_flag (+0x58) */
    { 0x13BAE4, 4 },  /* P1 css is_recalling (+0x5C) */
    { 0x13BB04, 4 },  /* P1 css state_0x7C (+0x7C) */
    { 0x13BB08, 4 },  /* P1 css held_token (+0x80) */
    { 0x13BB0C, 4 },  /* P1 css panel_state (+0x84, 0=HMN) */
    { 0x13BB10, 4 },  /* P1 css selected_flag_2 (+0x88) */
    /* P2 CSS state (base 0x8013BB44 → RDRAM 0x13BB44) */
    { 0x13BB8C, 4 },  /* P2 css char_id (+0x48) */
    { 0x13BB98, 4 },  /* P2 css cursor_state (+0x54) */
    { 0x13BB9C, 4 },  /* P2 css selected_flag (+0x58) */
    { 0x13BBA0, 4 },  /* P2 css is_recalling (+0x5C) */
    { 0x13BBC0, 4 },  /* P2 css state_0x7C (+0x7C) */
    { 0x13BBC4, 4 },  /* P2 css held_token (+0x80) */
    { 0x13BBC8, 4 },  /* P2 css panel_state (+0x84, 0=HMN) */
    { 0x13BBCC, 4 },  /* P2 css selected_flag_2 (+0x88) */
    /* P3 CSS state (base 0x8013BC00 → RDRAM 0x13BC00) */
    { 0x13BC48, 4 },  /* P3 css char_id (+0x48) */
    { 0x13BC54, 4 },  /* P3 css cursor_state (+0x54) */
    { 0x13BC58, 4 },  /* P3 css selected_flag (+0x58) */
    { 0x13BC5C, 4 },  /* P3 css is_recalling (+0x5C) */
    { 0x13BC7C, 4 },  /* P3 css state_0x7C (+0x7C) */
    { 0x13BC80, 4 },  /* P3 css held_token (+0x80) */
    { 0x13BC84, 4 },  /* P3 css panel_state (+0x84, 0=HMN) */
    { 0x13BC88, 4 },  /* P3 css selected_flag_2 (+0x88) */
    /* P4 CSS state (base 0x8013BCBC → RDRAM 0x13BCBC) */
    { 0x13BD04, 4 },  /* P4 css char_id (+0x48) */
    { 0x13BD10, 4 },  /* P4 css cursor_state (+0x54) */
    { 0x13BD14, 4 },  /* P4 css selected_flag (+0x58) */
    { 0x13BD18, 4 },  /* P4 css is_recalling (+0x5C) */
    { 0x13BD38, 4 },  /* P4 css state_0x7C (+0x7C) */
    { 0x13BD3C, 4 },  /* P4 css held_token (+0x80) */
    { 0x13BD40, 4 },  /* P4 css panel_state (+0x84, 0=HMN) */
    { 0x13BD44, 4 },  /* P4 css selected_flag_2 (+0x88) */

    /* ── RNG-related frame counters ──────────────────────────────────
     * These affect RNG advancement (get_random_int_safe_ uses fc%64)
     * and CSS→SSS transition seeding (random_fix_). */
    /* REMOVED 2026-04-24: both of these were mislabeled.
     *   0x03CB30 is actually dSYAudioCurrentTic (audio tic counter,
     *     src/sys/audio.c:85) — wall-clock driven, cross-JIT non-
     *     deterministic. Linker map confirms:
     *       0x000000008003cb30 dSYAudioCurrentTic
     *   0x03B6E4 is actually dSYTaskmanUpdateCount (scheduler counter,
     *     src/sys/taskman.c) — same problem, drifts cross-JIT due to
     *     V8 vs JSC VI-interrupt delivery cadence.
     *       0x000000008003b6e4 dSYTaskmanUpdateCount
     * These are SYSTEM-LEVEL counters, not game-logic state, and should
     * never have been in gameplay_hash. They polluted every cross-peer
     * comparison and produced phantom RB-CHECK mismatches that sent
     * the root-cause hunt chasing emulator-timing ghosts for hours.
     * See memory: project_c_rollback_working.md and the 2026-04-24
     * desync-dump analysis (/tmp/rdram-*-desync-gf3127.bin diff). */

    /* ── Fighter manager counters ────────────────────────────────────
     * These increment on fighter motion/stat events. Prior cross-peer
     * diagnostics (2026-04-23) proved these diverge first when cross-
     * JIT state drift occurs: host hits 46 events while guest hits 44
     * at the same game-frame, producing visible fighter-state desync
     * (positions, animations) that wasn't caught by the existing
     * gameplay hash because these live in block 19 which is tainted
     * for audio-heap reasons. Including them here as explicit addresses
     * means the gameplay hash directly reflects fighter-state parity. */
    { KN_ADDR_FT_PLAYERS_NUM, 4 },  /* gFTManagerPlayersNum (u32) */
    { KN_ADDR_FT_MOTION_COUNT, 4 },  /* gFTManagerMotionCount (u16) + gFTManagerStatUpdateCount (u16) packed */
};
const size_t kn_gameplay_addr_count = sizeof(kn_gameplay_addrs) / sizeof(kn_gameplay_addrs[0]);

/* Backward-compat for callers that used the legacy macro form. */
#define KN_GAMEPLAY_ADDR_COUNT kn_gameplay_addr_count

/* Where table entry `a` lives in an RDRAM image. RDRAM is stored as
 * host-order (little-endian) 32-bit words, so the single N64 byte at
 * address A is at offset A ^ 3; a 4-byte-aligned run of whole words is
 * where its address says. Until this, the five one-byte entries (the scene
 * and the four stock counts) were read at A itself, the byte three places
 * along in the same word: the hash never covered a stock count or the
 * scene. tests/rb-two-player.mjs with DESYNC_GUEST=1 changes one stock
 * count on one peer and found this hash still equal on both. */
static inline size_t kn_gameplay_addr_offset(size_t a) {
    size_t off = kn_gameplay_addrs[a].rdram_offset;
    return kn_gameplay_addrs[a].size == 1 ? (off ^ (size_t)3) : off;
}
/* Total bytes across all gameplay addresses (209 bytes as of writing).
 * Used for the stack-allocated stash buffer in kn_post_tick. Padded
 * to 256 for alignment and headroom if addresses are added. */
#define KN_GAMEPLAY_STASH_SIZE 256

/* ── Post-tick: advance frame counter, decrement replay if catching up ── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_post_tick(void) {
    if (!rb.initialized) return -1;
    rb.frame++;
    /* Refresh field-granular hashes and append to history rings.
     * No-op if RDRAM not yet bound. Cheap (~8 small FNV hashes per frame). */
    KN_HASH_REGISTRY_POST_TICK(rb.frame, rb.replay_remaining > 0);
    if (rb.replay_remaining > 0) {
        rb.replay_remaining--;
        if (rb.replay_remaining == 0) {
            rb.replay_depth = 0; /* Clear so JS R5 check doesn't false-positive */
            /* The replay just produced the canonical state at rb.frame
             * (pre-frame state for the next live tick). Save it at the start
             * of the next kn_pre_tick, matching the normal save timing and
             * avoiding an extra post-render retro_serialize in WebKit. */
            rb.endpoint_save_pending = 1;
            KN_HASH_REGISTRY_POST_TICK(rb.frame, 0);
            rb_log("C-REPLAY-ENDPOINT-SAVE-DEFERRED f=%d", rb.frame);
            KN_HASH_ON_REPLAY_EXIT(rb.frame);
            rb_log("C-REPLAY-DONE f=%d", rb.frame);
        }
    }
    return rb.frame;
}

/* ── Configure RNG sync for C-level replay ─────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_rng_sync(uint32_t base_seed, uint32_t *rng_ptr, uint32_t *rng_alt_ptr) {
    rb.rng_base_seed = base_seed;
    rb.rng_ptr = rng_ptr;
    rb.rng_alt_ptr = rng_alt_ptr;
    rb_log("RNG sync configured: seed=0x%08x ptr=%p alt=%p", base_seed, rng_ptr, rng_alt_ptr);
}

/* ── Configure Smash Remix netplay seed pointer ────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_rng_netplay_ptr(uint32_t *ptr) {
    rb.rng_netplay_ptr = ptr;
    rb_log("RNG netplay ptr configured: %p", ptr);
}

/* ── Configure RDRAM preservation for replay (SSB64 / Smash Remix) ── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_rdram_preserve(uint8_t *rdram_base) {
    rb.rdram_base = rdram_base;
    if (rb.saved_rdram) free(rb.saved_rdram);
    rb.saved_rdram = (uint8_t *)malloc(0x800000); /* 8MB */
    rb_log("rdram preserve: base=%p buf=%p (8MB)", rdram_base, rb.saved_rdram);
}

/* ── Query: pending rollback frame (legacy — use kn_get_replay_depth) */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_pending_rollback(void) {
    int f = rb.pending_rollback;
    rb.pending_rollback = -1;
    return f;
}

/* ── Query: pending rollback frame (non-clearing peek) ─────────────────
 * Mirrors kn_get_pending_rollback but does NOT clear rb.pending_rollback.
 * Used by JS prediction-pause gate to decide whether to stall before
 * kn_pre_tick — the clearing variant would swallow the replay before
 * pre_tick's consumer at line 933 can see it.
 */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_peek_pending_rollback(void) {
    return rb.pending_rollback;
}

/* ── Query: replay depth after kn_pre_tick ─────────────────────────── */
/* Returns the number of frames the replay in progress has to run (0 = none).
 * A pure read of rb.replay_depth: calling it changes nothing. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_replay_depth(void) {
    return rb.replay_depth;
}

/* ── Query: did the rollback branch just restore state? ───────────────
 * Returns 1 (and clears flag) if a rollback restore happened since the
 * last call. JS uses this to trigger pauseMainLoop/resumeMainLoop so the
 * rAF runner is re-captured before the next stepOneFrame. Per R1:
 * retro_unserialize invalidates _pendingRunner in JS. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_rollback_did_restore(void) {
    int v = rb.did_restore;
    rb.did_restore = 0;
    return v;
}

/* ── RF7 (R3): Returns 1 (and clears flag) if kn_feed_input just
 * detected a stale ring slot. Writes frame, ring_idx, actual-frame-
 * in-slot to out params for the JS FATAL-RING-STALE log. Per §Core
 * principle: JS logs and continues; no resync recovery. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_fatal_stale(int *out_f, int *out_idx, int *out_actual) {
    if (!rb.fatal_stale_pending) return 0;
    if (out_f) *out_f = rb.fatal_stale_f;
    if (out_idx) *out_idx = rb.fatal_stale_ring_idx;
    if (out_actual) *out_actual = rb.fatal_stale_actual;
    rb.fatal_stale_pending = 0;
    return 1;
}

/* ── RF5 (R4): Returns 1 (and clears flag) if post-replay live-state
 * hash mismatch was detected. Writes frame, ring hash, live hash to
 * out params. Per §Core principle: JS logs and continues; no resync
 * recovery. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_live_mismatch(int *out_f, uint32_t *out_ring, uint32_t *out_live) {
    if (!rb.live_mismatch_pending) return 0;
    if (out_f) *out_f = rb.live_mismatch_f;
    if (out_ring) *out_ring = rb.live_mismatch_replay;
    if (out_live) *out_live = rb.live_mismatch_live;
    rb.live_mismatch_pending = 0;
    return 1;
}

/* ── Query: replay start frame ─────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_replay_start(void) {
    return rb.replay_start;
}

/* ── Query: get state buffer for a frame ───────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint8_t* kn_get_state_for_frame(int frame) {
    if (!rb.initialized) return NULL;
    int ring_idx = frame % rb.ring_size;
    if (rb.ring_frames[ring_idx] != frame) return NULL;
    if (rb_using_split_state()) return NULL;
    return rb.ring_bufs[ring_idx];
}

/* ── Restore state for a frame ─────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_restore_frame(int frame) {
    if (!rb.initialized) return 0;
    int ring_idx = frame % rb.ring_size;
    if (rb.ring_frames[ring_idx] != frame) return 0;
    return rb_restore_slot_state(ring_idx);
}

/* ── Query: get state size ─────────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_state_size(void) {
    return (int)rb.state_size;
}

/* ── Query: get input for a slot/frame ─────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_input(int slot, int frame, int *out_buttons,
                 int *out_lx, int *out_ly, int *out_cx, int *out_cy) {
    if (!rb.initialized || slot < 0 || slot >= KN_MAX_PLAYERS) return 0;
    if (!out_buttons || !out_lx || !out_ly || !out_cx || !out_cy) return 0;
    int idx = frame % KN_INPUT_RING_SIZE;
    kn_input_t *inp = &rb.inputs[slot][idx];
    if (!inp->present || inp->frame != frame) return 0;
    *out_buttons = inp->buttons;
    *out_lx = inp->lx;
    *out_ly = inp->ly;
    *out_cx = inp->cx;
    *out_cy = inp->cy;
    return 1;
}

/* ── Full state hash: hash the saved state for a specific frame ──── */
/* If frame == -1, hashes the most recently saved state. Otherwise hashes
 * the state saved for that specific frame from the ring buffer. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_full_state_hash(int frame) {
    if (!rb.initialized || rb.frame == 0) return 0;
    int target = (frame < 0) ? (rb.frame - 1) : frame;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return 0;
    uint32_t hash = KN_FNV1A_OFFSET;
    if (rb_using_split_state()) {
        hash = kn_fnv1a_split_range(hash, idx, 0, rb_split_logical_size_for_idx(idx), 64);
        return hash;
    }
    const uint8_t *p = rb.ring_bufs[idx];
    hash = kn_fnv1a_stride(hash, p, rb.state_size, 64);
    return hash;
}

/* ── Game-state hash (Level 2 taint-filtered) ───────────────────────
 * Hashes the saved state buffer for a frame, but SKIPS 64 KB RDRAM blocks
 * that have been flagged as tainted by non-deterministic subsystems (RSP
 * HLE audio, GLideN64 framebuffer copybacks, etc). This is what RB-CHECK
 * uses — it cares about game-logic determinism, not audio/video transient
 * bytes. CPU state, cp0, cp1, TLB, pif, sp_mem, event queue, fb tracker
 * are all still included (they're outside the RDRAM region in the save
 * buffer and are hashed normally). Falls back to full hash if the RDRAM
 * offset hasn't been recorded yet (safety — shouldn't happen in practice). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_game_state_hash(int frame) {
    if (!rb.initialized || rb.frame == 0) return 0;
    int target = (frame < 0) ? (rb.frame - 1) : frame;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return 0;
    if (rb_using_split_state()) {
        uint32_t hash = KN_FNV1A_OFFSET;
        if (!rb.ring_rdram_bufs || !rb.ring_rdram_bufs[idx]) return 0;
        /* Phase A3 sparse-aware: reconstruct slot bytes if sparse mode on. */
        const uint8_t *rdram_src = rb.ring_rdram_bufs[idx];
        if (rb.delta_save_sparse_enabled && rb.reconstructed_slot_buf
            && rb.baseline_initialized) {
            if (kn_reconstruct_slot_full_into(idx, rb.reconstructed_slot_buf,
                                              rb.split_rdram_size) > 0) {
                rdram_src = rb.reconstructed_slot_buf;
            }
        }
        for (uint32_t block = 0; block < KN_TAINT_BLOCKS; block++) {
            size_t block_start = ((size_t)block << KN_TAINT_BLOCK_SHIFT);
            if (block_start >= rb.split_rdram_size) break;
            if (kn_rdram_taint[block]) continue;
            size_t block_end = block_start + ((size_t)1 << KN_TAINT_BLOCK_SHIFT);
            if (block_end > rb.split_rdram_size) block_end = rb.split_rdram_size;
            hash = kn_fnv1a_stride(hash, rdram_src + block_start, block_end - block_start, 16);
        }
        if (!kn_skip_post_rdram_in_hash) {
            size_t cpu_size = rb.ring_cpu_sizes ? rb.ring_cpu_sizes[idx] : 0;
            hash = kn_fnv1a_stride(hash, rb.ring_cpu_bufs[idx], cpu_size, 16);
        }
        return hash;
    }
    if (kn_rdram_offset_in_state == 0) return kn_full_state_hash(frame);

    const uint8_t *p = rb.ring_bufs[idx];
    const size_t rdram_start = kn_rdram_offset_in_state;
    const size_t rdram_end = rdram_start + 0x800000u;  /* 8 MB */
    uint32_t hash = KN_FNV1A_OFFSET;

    /* Pre-RDRAM: headers + registers + DMA regs.
     * When rollback is active (kn_skip_post_rdram_in_hash), skip this
     * section — it contains cycle-clock-derived register state (CP0 Count
     * residuals in header) that drifts harmlessly across WASM JIT engines.
     * The gameplay_hash addresses the detection gap. */
    if (!kn_skip_post_rdram_in_hash) {
        size_t pre_len = rdram_start < rb.state_size ? rdram_start : rb.state_size;
        hash = kn_fnv1a_stride(hash, p, pre_len, 16);
    }

    /* RDRAM: skip tainted 64 KB blocks, checking taint once per block. */
    size_t actual_rdram_end = rdram_end < rb.state_size ? rdram_end : rb.state_size;
    for (uint32_t block = 0; block < KN_TAINT_BLOCKS; block++) {
        size_t block_start = rdram_start + ((size_t)block << KN_TAINT_BLOCK_SHIFT);
        if (block_start >= actual_rdram_end) break;
        if (kn_rdram_taint[block]) continue;
        size_t block_end = block_start + ((size_t)1 << KN_TAINT_BLOCK_SHIFT);
        if (block_end > actual_rdram_end) block_end = actual_rdram_end;
        hash = kn_fnv1a_stride(hash, p + block_start, block_end - block_start, 16);
    }

    /* Post-RDRAM: SP mem, PIF, TLB LUT, cp0/cp1/cp2, event queue, fb state.
     * Option X-2: gated by kn_skip_post_rdram_in_hash. When the rollback
     * engine is active, this section is excluded entirely from the hash
     * because cycle-clock-derived state drifts harmlessly across peers. */
    if (!kn_skip_post_rdram_in_hash) {
        hash = kn_fnv1a_stride(hash, p + actual_rdram_end, rb.state_size - actual_rdram_end, 16);
    }

    return hash;
}

/* ── Gameplay hash — precise game-relevant RDRAM addresses ─────────
 * Hashes ONLY specific gameplay-relevant RDRAM addresses from a saved
 * state in the ring buffer: damage %, stocks, timer, RNG seeds, screen
 * state, character IDs. Immune to non-deterministic audio/video/heap
 * noise. This is the authoritative desync detection hash for rollback.
 *
 * ROM-SPECIFIC: These addresses are for SSB64 US v1.0 / Smash Remix.
 * Other ROMs would need their own address tables.
 *
 * NOTE: kn_gameplay_addrs[] and KN_GAMEPLAY_ADDR_COUNT are defined
 * earlier (before kn_post_tick) so the gameplay stash logic can use them. */

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_gameplay_hash(int frame) {
    if (!rb.initialized || rb.frame == 0) return 0;
    if (!rb_using_split_state() && kn_rdram_offset_in_state == 0) return 0;
    int target = (frame < 0) ? (rb.frame - 1) : frame;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return 0;

    const uint8_t *state = rb_using_split_state() ? rb.ring_rdram_bufs[idx] : rb.ring_bufs[idx];
    size_t state_base = rb_using_split_state() ? 0 : kn_rdram_offset_in_state;
    size_t state_limit = rb_using_split_state() ? rb.split_rdram_size : rb.state_size;
    if (!state) return 0;
    uint32_t hash = KN_FNV1A_OFFSET;

    for (size_t a = 0; a < KN_GAMEPLAY_ADDR_COUNT; a++) {
        size_t off = state_base + kn_gameplay_addr_offset(a);
        uint32_t sz = kn_gameplay_addrs[a].size;
        if (off + sz > state_limit) continue; /* bounds check */
        hash = kn_fnv1a_stride(hash, state + off, sz, 1);
    }
    return hash;
}

/* ── Live gameplay hash (RF5, R4) ──────────────────────────────────
 * Fresh retro_serialize + gameplay hash of the CURRENT live emulator
 * state, bypassing the ring buffer. Used by kn_post_tick to verify
 * that after a replay completes, the live state matches what the ring
 * claims. If they differ, the replay introduced drift and we log
 * RB-LIVE-MISMATCH.
 *
 * Uses a static scratch buffer reused across calls to avoid malloc
 * pressure. Expected cost: one retro_serialize (~1-2ms) per call.
 * Called at most once per rollback completion (rollbacks are rare),
 * so total overhead is negligible. Also exported for V1 integrity
 * harness use. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_live_gameplay_hash(void) {
    static uint8_t *scratch = NULL;
    static size_t scratch_capacity = 0;

    if (!rb.initialized) return 0;
    if (rb_using_split_state()) {
        if (!rb_ensure_rdram_base()) return 0;
        uint32_t hash = KN_FNV1A_OFFSET;
        for (int a = 0; a < (int)KN_GAMEPLAY_ADDR_COUNT; a++) {
            size_t off = kn_gameplay_addr_offset((size_t)a);
            uint32_t sz = kn_gameplay_addrs[a].size;
            if (off + sz > rb.split_rdram_size) continue;
            hash = kn_fnv1a_stride(hash, rb.rdram_base + off, sz, 1);
        }
        return hash;
    }
    if (kn_rdram_offset_in_state == 0) return 0;

    size_t state_size = rb.state_size;
    if (scratch_capacity < state_size) {
        free(scratch);
        scratch = (uint8_t *)malloc(state_size);
        if (!scratch) {
            scratch_capacity = 0;
            return 0;
        }
        scratch_capacity = state_size;
    }

    if (!retro_serialize(scratch, state_size)) return 0;

    /* Same address-list loop as kn_gameplay_hash but over scratch. */
    uint32_t hash = KN_FNV1A_OFFSET;
    for (int a = 0; a < (int)KN_GAMEPLAY_ADDR_COUNT; a++) {
        size_t off = kn_rdram_offset_in_state + kn_gameplay_addr_offset((size_t)a);
        uint32_t sz = kn_gameplay_addrs[a].size;
        if (off + sz > state_size) continue;
        hash = kn_fnv1a_stride(hash, scratch + off, sz, 1);
    }
    return hash;
}

/* ── Get pointer to last saved state (for byte-level comparison) ──── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint8_t* kn_get_last_state(void) {
    if (!rb.initialized || rb.frame == 0) return NULL;
    int target = rb.frame - 1;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return NULL;
    if (rb_using_split_state()) return NULL;
    return rb.ring_bufs[idx];
}

/* ── Per-region hashes of last saved state ──────────────────────────
 * Splits the state buffer into N equal-sized regions and hashes each.
 * Lets JS compare regions to pinpoint exactly where divergence is.
 * Writes count uint32 hashes into out_hashes. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_state_region_hashes(uint32_t *out_hashes, int count) {
    if (!rb.initialized || rb.frame == 0 || !out_hashes || count <= 0) return 0;
    int target = rb.frame - 1;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return 0;
    if (rb_using_split_state()) {
        size_t logical_size = rb_split_logical_size_for_idx(idx);
        size_t region_size = logical_size / count;
        for (int r = 0; r < count; r++) {
            size_t start = r * region_size;
            size_t end = (r == count - 1) ? logical_size : (r + 1) * region_size;
            uint32_t hash = kn_fnv1a_split_range(KN_FNV1A_OFFSET, idx, start, end - start, 16);
            out_hashes[r] = hash;
        }
        return count;
    }
    const uint8_t *p = rb.ring_bufs[idx];
    size_t region_size = rb.state_size / count;
    for (int r = 0; r < count; r++) {
        uint32_t hash = KN_FNV1A_OFFSET;
        const uint8_t *rp = p + (r * region_size);
        size_t end = (r == count - 1) ? rb.state_size : (r + 1) * region_size;
        size_t len = end - (r * region_size);
        hash = kn_fnv1a_stride(hash, rp, len, 16);  /* sample every 16th byte */
        out_hashes[r] = hash;
    }
    return count;
}

/* ── Per-region hashes for a SPECIFIC frame's saved state ───────────────
 * RB-CHECK fires for past frames (typically rb.frame - 3 to rb.frame - 1),
 * so we need a frame-specific variant — kn_state_region_hashes only hashes
 * the most recent frame, which is wrong for cross-peer mismatch diagnosis.
 *
 * Returns count on success, 0 on failure (no buffer for that frame).
 * Same hashing scheme as kn_state_region_hashes — equal-size regions,
 * 16-byte stride sampling, 32-bit FNV-1a per region. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_state_region_hashes_frame(int frame, uint32_t *out_hashes, int count) {
    if (!rb.initialized || !out_hashes || count <= 0) return 0;
    int idx = frame % rb.ring_size;
    if (rb.ring_frames[idx] != frame) return 0;
    if (rb_using_split_state()) {
        size_t logical_size = rb_split_logical_size_for_idx(idx);
        size_t region_size = logical_size / count;
        for (int r = 0; r < count; r++) {
            size_t start = r * region_size;
            size_t end = (r == count - 1) ? logical_size : (r + 1) * region_size;
            uint32_t hash = kn_fnv1a_split_range(KN_FNV1A_OFFSET, idx, start, end - start, 16);
            out_hashes[r] = hash;
        }
        return count;
    }
    const uint8_t *p = rb.ring_bufs[idx];
    size_t region_size = rb.state_size / count;
    for (int r = 0; r < count; r++) {
        uint32_t hash = KN_FNV1A_OFFSET;
        const uint8_t *rp = p + (r * region_size);
        size_t end = (r == count - 1) ? rb.state_size : (r + 1) * region_size;
        size_t len = end - (r * region_size);
        hash = kn_fnv1a_stride(hash, rp, len, 16);
        out_hashes[r] = hash;
    }
    return count;
}

/* ── State buffer layout introspection ─────────────────────────────────
 * Lets JS map region indices back to RDRAM-vs-non-RDRAM and compute
 * approximate byte offsets for divergence diagnosis. Returns the byte
 * offset of the RDRAM region inside the savestate buffer (0 if unknown
 * yet — set lazily by savestates_save_m64p on first save). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_rdram_offset_in_state(void) {
    return (int)kn_rdram_offset_in_state;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_state_buffer_size(void) {
    if (rb_using_split_state()) return (int)rb_split_logical_size_for_idx(-1);
    return (int)rb.state_size;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_state_backend(int backend) {
    if (rb.initialized) {
        rb_log("kn_set_state_backend ignored after init: requested=%d active=%d",
            backend, rb.state_backend);
        return;
    }
    kn_requested_state_backend = (backend == KN_STATE_BACKEND_SPLIT_RDRAM)
        ? KN_STATE_BACKEND_SPLIT_RDRAM
        : KN_STATE_BACKEND_RETRO;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_state_backend(void) {
    return rb.initialized ? rb.state_backend : kn_requested_state_backend;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_split_state_stats(uint32_t *out, int count) {
    if (!out || count < 8) return 0;
    out[0] = (uint32_t)(rb.initialized ? rb.state_backend : kn_requested_state_backend);
    out[1] = rb.split_save_count;
    out[2] = rb.split_restore_count;
    out[3] = rb.split_save_failures;
    out[4] = rb.split_restore_failures;
    out[5] = rb.split_last_cpu_size;
    out[6] = rb.split_rdram_size;
    out[7] = rb.split_cpu_capacity;
    return 8;
}

/* Phase A1 diagnostic: JS flips this on game-start / off on game-end so
 * dirty-block measurements separate match gameplay from menus/loading. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_delta_phase(int in_match) {
    rb.delta_phase_in_match = in_match ? 1 : 0;
}

/* Phase A3: rebuild a full slot snapshot via chain walk into a caller-
 * supplied buffer. Used by Mode 2 worker exposure (kn_get_split_state_for_shadow)
 * and any consumer that needs slot bytes in full-snapshot form when sparse
 * save is on. Cost: 8 MB worth of per-block copies (chain walk dominated
 * by memcpy bandwidth). Returns 0 on failure (slot empty / split-state
 * disabled / sparse not initialized). Returns split_rdram_size on success. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_reconstruct_slot_full_into(int idx, uint8_t *out, uint32_t out_size) {
    if (!rb.initialized || !rb_using_split_state() || !out) return 0;
    if (idx < 0 || idx >= rb.ring_size) return 0;
    if (!rb.ring_rdram_bufs || !rb.ring_rdram_bufs[idx]) return 0;
    if (out_size < rb.split_rdram_size) return 0;
    if (rb.ring_frames[idx] < 0) return 0;
    if (!rb.delta_save_sparse_enabled) {
        /* Slot is full snapshot — direct copy. */
        memcpy(out, rb.ring_rdram_bufs[idx], rb.split_rdram_size);
        return rb.split_rdram_size;
    }
    /* Sparse: walk per block. */
    if (!rb.baseline_rdram || !rb.baseline_initialized) return 0;
    if (!rb.ring_rdram_dirty_mask) return 0;
    const uint32_t bs = rb.split_rdram_size / KN_TAINT_BLOCKS;
    if (bs == 0 || (bs * KN_TAINT_BLOCKS) != rb.split_rdram_size) return 0;
    const int tf = rb.ring_frames[idx];
    for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
        int best_frame = -1, best_i = -1;
        for (int i = 0; i < rb.ring_size; i++) {
            const int f2 = rb.ring_frames[i];
            if (f2 < 0 || f2 > tf) continue;
            const int has_data = rb.ring_rdram_dirty_mask[i][b]
                || (rb.ring_slot_is_anchor && rb.ring_slot_is_anchor[i]);
            if (!has_data) continue;
            if (f2 > best_frame) { best_frame = f2; best_i = i; }
        }
        const uint8_t *src = (best_i >= 0)
            ? (rb.ring_rdram_bufs[best_i] + (size_t)b * bs)
            : (rb.baseline_rdram + (size_t)b * bs);
        memcpy(out + (size_t)b * bs, src, bs);
    }
    return rb.split_rdram_size;
}

/* Phase A2: enable/disable delta restore + validation harness.
 * Setters update both the user-toggle global AND the rb mirror so
 * the hot path sees the change immediately. Init copies the global
 * back into rb on the next kn_rollback_init. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_delta_restore(int enabled) {
    kn_user_delta_restore_enabled = enabled ? 1 : 0;
    rb.delta_restore_enabled = kn_user_delta_restore_enabled;
}

/* Phase A3 setter: toggle sparse save. Switching ON invalidates the
 * baseline AND clears all ring slots — sparse-mode chain walk treats
 * every slot as sparse (uses mask to know which blocks have valid data)
 * but pre-toggle slots were full snapshots with non-meaningful masks.
 * Mixing them gives the wrong result for blocks where mask[old_slot][b]=0
 * but old_slot's bytes for b are actually valid. Cleanest: drop the old
 * slots entirely. Any in-flight rollback that targets an old frame will
 * fail to find its target and the engine falls through to other recovery
 * paths. Switching OFF reverts to legacy save behavior; existing sparse
 * slots stay valid because the next save will populate them as full
 * snapshots (full mode always memcpy's the full live RDRAM). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_delta_save_sparse(int enabled) {
    const int prev = rb.delta_save_sparse_enabled;
    kn_user_delta_save_sparse_enabled = enabled ? 1 : 0;
    rb.delta_save_sparse_enabled = kn_user_delta_save_sparse_enabled;
    if (!prev && rb.delta_save_sparse_enabled) {
        rb.baseline_initialized = 0;
        if (rb.ring_frames) {
            for (int i = 0; i < rb.ring_size; i++) rb.ring_frames[i] = -1;
        }
        if (rb.ring_slot_is_anchor) {
            memset(rb.ring_slot_is_anchor, 0, rb.ring_size);
        }
        rb.last_save_frame = -1;
    }
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_save_sparse(void) {
    return kn_user_delta_save_sparse_enabled;
}

/* Mode 2 apply experiment toggle. 0 = apply everything (default),
 * 1 = skip tainted blocks (legacy, preserves audio timing). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_apply_skip_tainted(int enabled) {
    kn_user_apply_skip_tainted = enabled ? 1 : 0;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_apply_skip_tainted(void) {
    return kn_user_apply_skip_tainted;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_restore(void) {
    return kn_user_delta_restore_enabled;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_delta_validate(int enabled) {
    kn_user_delta_validate_enabled = enabled ? 1 : 0;
    rb.delta_validate_enabled = kn_user_delta_validate_enabled;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_validate(void) {
    return kn_user_delta_validate_enabled;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_phase(void) {
    return rb.delta_phase_in_match;
}

/* Returns 24 stat words:
 *   [0..7]   = out-of-match save-side stats
 *   [8..15]  = in-match save-side stats
 *   [16..23] = restore-side + flag stats
 * Save bucket layout (indices [0..7] / [8..15]):
 *   +0: samples_taken
 *   +1: dirty_blocks_total (low 32 bits)
 *   +2: dirty_blocks_total (high 32 bits)
 *   +3: max_dirty_blocks (out of KN_TAINT_BLOCKS=128)
 *   +4: min_dirty_blocks (UINT32_MAX/sentinel if no samples)
 *   +5: KN_TAINT_BLOCKS (= block count denominator)
 *   +6: rdram_block_size (KB per block)
 *   +7: 0 (reserved)
 * Restore bucket [16..23]:
 *   +0: delta_restore_count_delta
 *   +1: delta_restore_count_full
 *   +2: delta_restore_blocks_copied (low 32)
 *   +3: delta_restore_blocks_copied (high 32)
 *   +4: delta_restore_blocks_skipped (low 32)
 *   +5: delta_restore_blocks_skipped (high 32)
 *   +6: delta_validation_failures
 *   +7: flags = (save<<0) | (restore<<1) | (validate<<2)
 * Per-bucket avg_dirty% = (dirty_blocks_total / samples_taken) / KN_TAINT_BLOCKS. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_stats(uint32_t *out, int count) {
    if (!out || count < 24) return 0;
    const uint32_t block_kb = rb.split_rdram_size > 0
        ? (rb.split_rdram_size / KN_TAINT_BLOCKS) / 1024u
        : 0u;
    for (int p = 0; p < 2; p++) {
        const int base = p * 8;
        out[base + 0] = rb.delta_samples_taken[p];
        out[base + 1] = (uint32_t)(rb.delta_dirty_blocks_total[p] & 0xFFFFFFFFu);
        out[base + 2] = (uint32_t)(rb.delta_dirty_blocks_total[p] >> 32);
        out[base + 3] = rb.delta_max_dirty_blocks[p];
        out[base + 4] = rb.delta_min_dirty_blocks[p];
        out[base + 5] = (uint32_t)KN_TAINT_BLOCKS;
        out[base + 6] = block_kb;
        out[base + 7] = 0;
    }
    out[16] = rb.delta_restore_count_delta;
    out[17] = rb.delta_restore_count_full;
    out[18] = (uint32_t)(rb.delta_restore_blocks_copied & 0xFFFFFFFFu);
    out[19] = (uint32_t)(rb.delta_restore_blocks_copied >> 32);
    out[20] = (uint32_t)(rb.delta_restore_blocks_skipped & 0xFFFFFFFFu);
    out[21] = (uint32_t)(rb.delta_restore_blocks_skipped >> 32);
    out[22] = rb.delta_validation_failures;
    out[23] = (uint32_t)(
        (rb.delta_save_enabled ? 1 : 0) |
        ((rb.delta_restore_enabled ? 1 : 0) << 1) |
        ((rb.delta_validate_enabled ? 1 : 0) << 2));
    return 24;
}

/* Per-block mismatch histogram. out[b] = times block b was found
 * mismatched in any validation failure. KN_TAINT_BLOCKS bytes total.
 * Lets JS pinpoint which RDRAM regions delta restore mishandles. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_mismatch_histogram(uint8_t *out, int count) {
    if (!out || count < KN_TAINT_BLOCKS) return 0;
    memcpy(out, rb.delta_mismatch_blocks_seen, KN_TAINT_BLOCKS);
    return KN_TAINT_BLOCKS;
}

/* Last-mismatch metadata. out[0]=target_frame, [1]=block_count,
 * [2]=first_block, [3]=last_block. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delta_last_mismatch(int32_t *out, int count) {
    if (!out || count < 4) return 0;
    out[0] = rb.delta_last_mismatch_target_frame;
    out[1] = (int32_t)rb.delta_last_mismatch_block_count;
    out[2] = rb.delta_last_mismatch_first_block;
    out[3] = rb.delta_last_mismatch_last_block;
    return 4;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_split_state_for_shadow(int frame, uint32_t *out, int count) {
    if (!rb.initialized || !rb_using_split_state() || !out || count < 9) return 0;
    int target = (frame < 0) ? (rb.frame - 1) : frame;
    if (target < 0 || rb.ring_size <= 0) return 0;
    int idx = target % rb.ring_size;
    if (rb.ring_frames[idx] != target) return 0;
    if (!rb.ring_rdram_bufs || !rb.ring_cpu_bufs || !rb.ring_cpu_sizes ||
        !rb.ring_rdram_bufs[idx] || !rb.ring_cpu_bufs[idx] || rb.ring_cpu_sizes[idx] == 0) {
        return 0;
    }
    /* Phase A3: when sparse save is on, the slot's RDRAM buffer is sparse.
     * Reconstruct a full snapshot into reconstructed_slot_buf and expose
     * THAT pointer instead — the worker reads as if from a regular slot. */
    const uint8_t *rdram_ptr = rb.ring_rdram_bufs[idx];
    if (rb.delta_save_sparse_enabled && rb.reconstructed_slot_buf
        && rb.baseline_initialized) {
        if (kn_reconstruct_slot_full_into(idx, rb.reconstructed_slot_buf,
                                          rb.split_rdram_size) > 0) {
            rdram_ptr = rb.reconstructed_slot_buf;
        }
    }
    out[0] = (uint32_t)(uintptr_t)rdram_ptr;
    out[1] = rb.split_rdram_size;
    out[2] = (uint32_t)(uintptr_t)rb.ring_cpu_bufs[idx];
    out[3] = rb.ring_cpu_sizes[idx];
    out[4] = (uint32_t)(uintptr_t)(rb.ring_hidden_state ? rb.ring_hidden_state[idx] : NULL);
    out[5] = rb.ring_hidden_state ? (uint32_t)(KN_HIDDEN_STATE_WORDS * sizeof(uint32_t)) : 0;
    out[6] = (uint32_t)(uintptr_t)((rb.ring_hle_state && rb.ring_hle_state[idx]) ? rb.ring_hle_state[idx] : NULL);
    out[7] = (rb.ring_hle_state && rb.ring_hle_state[idx] && rb.hle_state_size > 0) ? (uint32_t)rb.hle_state_size : 0;
    out[8] = (uint32_t)target;
    if (count >= 10) {
        out[9] = (uint32_t)rb.ring_sf_state[idx];
        return 10;
    }
    return 9;
}

/* ── Selective state adoption (worker-as-replay-coprocessor) ───────────
 *
 * Loads a split-state snapshot produced by another instance (typically
 * the shadow worker via kn_get_split_state_for_shadow), but copies only
 * the deterministic RDRAM blocks — those NOT marked tainted in this
 * instance's kn_rdram_taint map. Tainted blocks (renderer/audio/kernel
 * spillover that legitimately differs between workers running different
 * RDP plugins) are left as-is so the local renderer's pending GL state
 * stays consistent with its own framebuffer regions.
 *
 * CPU state is loaded in full because it's deterministic across renderer
 * choices (R4300 + RSP register state, scheduler state, etc. — none of
 * the rendering plugins touch CPU state).
 *
 * The aux-aware entry point also restores the per-slot sidecars that
 * rb_restore_slot_state() restores on the local replay path: SoftFloat,
 * hidden Remix state, and HLE state. Worker coproc must use that entry
 * point; CPU/RDRAM alone is not a complete rollback state.
 *
 * Returns 0 on success, negative error codes on failure:
 *   -1: rollback engine not initialized
 *   -2: not using split-rdram backend (this function is split-state only)
 *   -3: kn_sync_write_cpu rejected the CPU buffer
 *   -4: RDRAM buffer size mismatch (caller's size != engine's split_rdram_size)
 *   -5: rdram_base unavailable (rb_ensure_rdram_base failed)
 *   -6: KN_TAINT_BLOCKS does not evenly divide split_rdram_size — refuse
 *       the apply rather than do a full memcpy that would clobber renderer-
 *       private blocks. JS recovers via local replay.
 *   -7: hidden-state sidecar missing or wrong size
 *   -8: HLE-state sidecar missing or wrong size
 *
 * After success, rb.frame is set to `frame` and rb.did_restore is raised
 * so JS can call _refreshRunnerAfterRollbackRestore to re-capture the
 * Emscripten rAF runner (retro_unserialize equivalent invalidation).
 */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_apply_split_state_partial_with_aux(
    const uint8_t *cpu_bytes, uint32_t cpu_size,
    const uint8_t *rdram_bytes, uint32_t rdram_size,
    int frame,
    int softfloat_state,
    const uint32_t *hidden_state, uint32_t hidden_size,
    const uint8_t *hle_state, uint32_t hle_size
) {
    if (!rb.initialized) return -1;
    if (!rb_using_split_state()) return -2;
    if (!cpu_bytes || cpu_size == 0) return -3;
    if (!rdram_bytes || rdram_size == 0) return -4;
    if (rdram_size != rb.split_rdram_size) return -4;
    if (!rb_ensure_rdram_base() || !rb.rdram_base) return -5;
    if (!hidden_state || hidden_size != (uint32_t)(KN_HIDDEN_STATE_WORDS * sizeof(uint32_t))) {
        rb_log("FATAL kn_apply_split_state_partial_with_aux: hidden sidecar invalid ptr=%p size=%u expected=%u",
            (const void *)hidden_state, hidden_size, (uint32_t)(KN_HIDDEN_STATE_WORDS * sizeof(uint32_t)));
        return -7;
    }
    if (!hle_state || hle_size == 0 || rb.hle_state_size <= 0 || hle_size != (uint32_t)rb.hle_state_size) {
        rb_log("FATAL kn_apply_split_state_partial_with_aux: hle sidecar invalid ptr=%p size=%u expected=%d",
            (const void *)hle_state, hle_size, rb.hle_state_size);
        return -8;
    }

    /* RDRAM: copy only non-tainted blocks. KN_TAINT_BLOCKS divides the
     * 8 MB RDRAM into 128 × 64 KB blocks; the taint map flags blocks
     * touched by audio/RSP/renderer code that legitimately diverges
     * across worker/main. Blocks NOT flagged are deterministic game
     * state and SHOULD be adopted. */
    const uint32_t block_size = rdram_size / KN_TAINT_BLOCKS;
    if (block_size == 0 || (block_size * KN_TAINT_BLOCKS) != rdram_size) {
        /* split_rdram_size MUST divide evenly into KN_TAINT_BLOCKS or the
         * taint map can't address per-block ranges. A full memcpy here
         * would clobber renderer-private blocks (e.g. GLideN64's pending
         * GL state) with the worker's ANGRYLION bytes — exactly the
         * corruption split-state exists to prevent. Refuse the apply so
         * JS can fall back to local replay (_coprocRecover). */
        rb_log("FATAL kn_apply_split_state_partial_with_aux: rdram_size=%u not divisible by KN_TAINT_BLOCKS=%d (block_size=%u) — refusing apply",
            rdram_size, (int)KN_TAINT_BLOCKS, block_size);
        return -6;
    }

    /* CPU state: full adoption. Worker's CPU state at frame F is bit-
     * identical to what main's would be at the same frame (verified
     * by gp/game hash matches in the determinism check). Validate all
     * sidecars and taint geometry first so error returns do not leave a
     * half-applied state behind. */
    if (kn_sync_write_cpu(cpu_bytes, cpu_size) != 0) return -3;
    if (kn_user_apply_skip_tainted) {
        /* Legacy: skip tainted blocks (preserves main's audio FIFO timing
         * but leaves renderer-relevant bytes inconsistent). */
        for (int b = 0; b < KN_TAINT_BLOCKS; b++) {
            if (kn_rdram_taint[b]) continue;
            const uint32_t offset = (uint32_t)b * block_size;
            memcpy(rb.rdram_base + offset, rdram_bytes + offset, block_size);
        }
    } else {
        /* Experimental (default): apply EVERYTHING from worker's reply.
         * Renderer state stays consistent. Audio may pop briefly. */
        memcpy(rb.rdram_base, rdram_bytes, rdram_size);
    }
    sf_restore(softfloat_state);
    if (rb.ring_hidden_state) kn_restore_hidden_state_impl(hidden_state);
    if (rb.ring_hle_state) kn_hle_restore_from(hle_state);

    memset(rb.neural_prediction, 0, sizeof(rb.neural_prediction));
    memset(rb.stick_prediction, 0, sizeof(rb.stick_prediction));
    rb.frame = frame;
    rb.did_restore = 1;
    /* Clear any in-flight rollback state. The caller (worker
     * coprocessor) just delivered the corrected state at `frame`, so
     * any pending_rollback or replay_remaining values from earlier
     * pre_tick calls on this instance are stale. */
    rb.pending_rollback = -1;
    rb.replay_remaining = 0;
    rb.replay_depth = 0;
    /* Phase A3: external state apply invalidates baseline_rdram (we
     * don't know what just got written) — force re-init on next save. */
    rb.baseline_initialized = 0;
    rb_log("kn_apply_split_state_partial_with_aux: frame=%d cpu_size=%u rdram_size=%u hidden=%u hle=%u sf=0x%x tainted_blocks_skipped=%d",
        frame, cpu_size, rdram_size, hidden_size, hle_size, softfloat_state, kn_get_tainted_block_count());
    return 0;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_apply_split_state_partial(
    const uint8_t *cpu_bytes, uint32_t cpu_size,
    const uint8_t *rdram_bytes, uint32_t rdram_size,
    int frame
) {
    (void)cpu_bytes;
    (void)cpu_size;
    (void)rdram_bytes;
    (void)rdram_size;
    (void)frame;
    rb_log("kn_apply_split_state_partial: refused legacy CPU/RDRAM-only apply; use kn_apply_split_state_partial_with_aux");
    return -7;
}

/* Clear pending rollback / active replay without applying any state.
 * Used by the worker-coprocessor JS path: when main detects catchingUp
 * and decides to delegate the replay to the worker, it calls this to
 * tell the C engine "stop trying to do the replay yourself; corrected
 * state will arrive shortly via kn_apply_split_state_partial_with_aux."
 *
 * Without this, the next kn_pre_tick re-enters the replay branch
 * because replay_remaining > 0, which would cause main to do the work
 * we're trying to off-load to the worker. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_clear_replay_state(void) {
    const int old_pending = rb.pending_rollback;
    const int old_remaining = rb.replay_remaining;
    const int old_depth = rb.replay_depth;
    rb.pending_rollback = -1;
    rb.replay_remaining = 0;
    rb.replay_depth = 0;
    rb_log("kn_clear_replay_state: cleared (was pending_rollback=%d replay_remaining=%d replay_depth=%d)",
        old_pending, old_remaining, old_depth);
}

/* Save the current emulator state into the ring at rb.frame.
 *
 * Used by the shadow worker after its replay loop completes. The loop
 * runs depth iterations of pre_tick + step + post_tick, ending with
 * rb.frame = targetFrame and the live state = "entering-targetFrame"
 * (i.e., post-frame-(targetFrame-1)). Pre_tick saves BEFORE stepping,
 * so the most recently saved ring slot is targetFrame-1; the slot at
 * targetFrame has not yet been written.
 *
 * Without this call, kn_get_split_state_for_shadow can only return
 * state-entering-(targetFrame-1) — main applies that and the next
 * stepOneFrame paints frame targetFrame-1, which is the SAME frame the
 * user already saw before the rollback. Calling kn_save_endpoint_state
 * after the loop populates ring[targetFrame] = state-entering-target,
 * so the next stepOneFrame in main paints frame targetFrame for the
 * first time — eliminating the one-frame skip in the visible output.
 *
 * Returns 0 on success, -1 if not initialized.
 */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_save_endpoint_state(void) {
    if (!rb.initialized) return -1;
    if (rb.ring_size <= 0) return -2;
    int idx = rb.frame % rb.ring_size;
    int rc = rb_save_slot(idx, rb.frame, 1);
    rb_log("kn_save_endpoint_state: frame=%d idx=%d rc=%d", rb.frame, idx, rc);
    return rc == 1 ? 0 : -3;
}

/* ── Stat getters ──────────────────────────────────────────────────── */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_frame(void) { return rb.frame; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_frame(int frame) {
    if (rb.replay_remaining != 0 || rb.pending_rollback >= 0) {
        rb_log("kn_set_frame rejected during replay/rollback: requested=%d frame=%d replay_remaining=%d pending_rollback=%d",
            frame, rb.frame, rb.replay_remaining, rb.pending_rollback);
        return;
    }
    memset(rb.neural_prediction, 0, sizeof(rb.neural_prediction));
    memset(rb.stick_prediction, 0, sizeof(rb.stick_prediction));
    rb.frame = frame;
    /* The live state is no longer the one last saved: a resync has just
     * loaded the host's state for `frame` (the page calls this on every
     * state it loads, the frame changed or not), and the page may already
     * have saved `frame` itself. kn_pre_tick saves a frame only when
     * last_save_frame differs from it, so keeping the old value here left
     * the page's own copy of `frame` in the ring when the resync landed
     * exactly one frame behind it, and a rollback to `frame` restored that
     * copy (specs/ring_after_resync.qnt, everyRerunFrameIsTheHosts). For
     * the same reason the sparse save mode's baseline is not the copy filed
     * before `frame`: the next save is whole, as after the worker's state
     * apply (kn_apply_split_state_partial_with_aux; everyCopyIsWhole). */
    rb.last_save_frame = -1;
    rb.baseline_initialized = 0;
    rb_log("kn_set_frame: %d", frame);
}


#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_rollback_count(void) { return rb.rollback_count; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_prediction_count(void) { return rb.prediction_count; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_correct_predictions(void) { return rb.correct_predictions; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_max_depth(void) { return rb.max_depth; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_failed_rollbacks(void) { return rb.failed_rollbacks; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_clobbered_predictions(void) { return rb.clobbered_predictions; }

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_serialize_skip_count(void) { return rb.serialize_skip_count; }

/* T2: Misprediction breakdown by input category.
 * Writes 3 ints to out: [button_only, stick_only, both]. Returns 3. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_mispred_breakdown(int *out, int out_count) {
    if (!out || out_count < 3) return 0;
    out[0] = rb.button_mispredictions;
    out[1] = rb.stick_mispredictions;
    out[2] = rb.both_mispredictions;
    return 3;
}

/* Experiment A: tolerance hit counter. How often the stick-tolerance
 * window absorbed what would have been a rollback. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_tolerance_hits(void) { return rb.tolerance_hits; }

/* True rollback netcode capability. Always 1 in builds shipped with the
 * split-input replay path (kn_pre_tick replay branch reads rb.true_rollback
 * to decide whether to write local at rb.frame vs replay_apply). JS reads
 * this to fill the cross-peer capability handshake; old cores without this
 * export report undefined → treated as 0 → cross-peer mismatch refusal. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_true_rollback_capability(void) { return 2; }

/* Set the true-rollback flag at game-start. JS pushes the negotiated value
 * (capability bit AND'd with the URL/localStorage opt-out flag) so the C
 * replay path matches the JS forward path. Mismatched modes between JS and
 * C produce silent state divergence on every replay. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_set_true_rollback(int enable) {
    rb.true_rollback = enable ? 1 : 0;
    rb_log("kn_set_true_rollback %d", rb.true_rollback);
}

/* Update rb.delay_frames at runtime so JS can size the prediction window
 * to RTT/2 + jitter when the network slider moves mid-match. When delay
 * covers the actual round-trip lag, peer inputs always arrive in front of
 * the apply frame and the engine never has to roll back — eliminating
 * the visible replay pauses at high RTT.
 *
 * Safety: refuse during an active replay (rb.replay_remaining > 0). The
 * apply_frame = rb.frame - rb.delay_frames calculation is in flight and
 * shifting delay would corrupt the replay's frame math. JS callers should
 * gate on kn_get_replay_depth() == 0 before invoking. Returns the actual
 * delay that took effect (old value if rejected, new value on success).
 *
 * Range: clamped to [1, 16]. The ring buffer was sized at init for
 * delay+10, so this update path doesn't reallocate the ring — values
 * higher than init_delay+ring_max may push apply_frame outside the
 * available history. We still cap so callers can't accidentally request
 * absurd delays; the JS-level cap (LOCKSTEP_MAX_DELAY=9 / ROLLBACK_MAX=12)
 * is the user-facing limit. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_set_delay_frames(int new_delay) {
    if (rb.replay_remaining > 0) {
        rb_log("kn_set_delay_frames %d rejected (replay in progress, remaining=%d)",
            new_delay, rb.replay_remaining);
        return rb.delay_frames;
    }
    if (new_delay < 1) new_delay = 1;
    // Cap at 20 — covers ~528 ms RTT (delay*16.67=333ms minus 1f safety
    // = ~316 ms = RTT/2 + jitter envelope). Above that the ring would
    // need to grow further than init reserved.
    if (new_delay > 20) new_delay = 20;
    if (new_delay == rb.delay_frames) return rb.delay_frames;
    int old_delay = rb.delay_frames;
    rb.delay_frames = new_delay;
    rb_log("kn_set_delay_frames %d -> %d (frame=%d)", old_delay, new_delay, rb.frame);
    return rb.delay_frames;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_delay_frames(void) {
    return rb.delay_frames;
}

/* Get SoftFloat globals packed: high byte = roundingMode, low byte = exceptionFlags */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_softfloat_state(void) {
    return ((softfloat_roundingMode & 0xFF) << 8) | (softfloat_exceptionFlags & 0xFF);
}

/* Diagnostic: hash of hidden state sources NOT in retro_serialize.
 * Defined in main.c via build patch (needs access to g_dev internals). */
extern uint32_t kn_get_hidden_state_fingerprint_impl(void);

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t kn_get_hidden_state_fingerprint(void) {
    return kn_get_hidden_state_fingerprint_impl();
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
const char* kn_get_debug_log(void) { return rb.debug_log; }

/* The page has read and sent the log: start it over, so it only has to hold
 * what is logged until the next drain. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void kn_clear_debug_log(void) {
    rb.debug_log_pos = 0;
    rb.debug_log[0] = '\0';
}

/* Lines rb_log dropped since kn_rollback_init because the log was full. */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_get_debug_log_dropped(void) { return rb.debug_log_dropped; }

/* ── Determinism self-test ─────────────────────────────────────────── */
/* NOTE: This test cannot call retro_run() from C in ASYNC mode.
 * Self-test is now driven by JS — this stub returns -2 (unsupported). */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_rollback_self_test(void) {
    return -2; /* JS-driven self-test needed */
}

/* ── Replay determinism self-test ──────────────────────────────────
 * Tests whether (save → N×run → hash) is byte-identical when repeated
 * from the same starting state. This is the core invariant rollback
 * replay relies on — if it doesn't hold, every misprediction introduces
 * permanent drift.
 *
 * Procedure:
 *   1. retro_serialize → state buffer A
 *   2. retro_run × n_frames → hash B
 *   3. retro_unserialize ← state buffer A
 *   4. retro_run × n_frames → hash B'
 *   5. Compare B vs B'
 *
 * Returns:
 *    1  → DETERMINISTIC (B == B')
 *    0  → NON-DETERMINISTIC (B != B')
 *   -1  → out of memory
 *   -2  → retro_serialize failed
 *   -3  → retro_unserialize failed
 *
 * Hashes are written to out_hashes[0]=B, out_hashes[1]=B'.
 *
 * Sets kn_headless during the test so presentation (buffer swap /
 * video_cb) is suspended and the canvas doesn't flash n_frames worth of
 * scratch-buffer replay output. GLideN64 still issues its normal GL
 * calls on every retro_run() here (kn_headless never skips those — see
 * #43), so this does not, and never did, insulate real GL state from
 * the test; it only keeps the result off the canvas. The EJS main loop
 * should be paused around this call (set EJS_PAUSED true) so the canvas
 * isn't rendering frames mid-test. */
extern int kn_headless;
extern void kn_set_headless(int enable);

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int kn_replay_self_test(int n_frames, uint32_t *out_hashes) {
    static uint8_t *scratch_a = NULL;
    static uint8_t *scratch_b = NULL;
    static size_t scratch_capacity = 0;

    size_t state_size = retro_serialize_size();
    if (state_size == 0) return -1;

    if (scratch_capacity < state_size) {
        free(scratch_a);
        free(scratch_b);
        scratch_a = (uint8_t *)malloc(state_size);
        scratch_b = (uint8_t *)malloc(state_size);
        scratch_capacity = state_size;
        if (!scratch_a || !scratch_b) {
            scratch_capacity = 0;
            return -1;
        }
    }

    int prev_headless = kn_headless;
    kn_set_headless(1);

    /* Save A */
    if (!retro_serialize(scratch_a, state_size)) {
        kn_set_headless(prev_headless);
        return -2;
    }

    /* Run N frames forward */
    for (int i = 0; i < n_frames; i++) retro_run();

    /* Hash B */
    if (!retro_serialize(scratch_b, state_size)) {
        kn_set_headless(prev_headless);
        return -2;
    }
    uint32_t hash_b = kn_fnv1a_stride(KN_FNV1A_OFFSET, scratch_b, state_size, 16);

    /* Restore A */
    if (!retro_unserialize(scratch_a, state_size)) {
        kn_set_headless(prev_headless);
        return -3;
    }

    /* Run N frames forward AGAIN */
    for (int i = 0; i < n_frames; i++) retro_run();

    /* Hash B' */
    if (!retro_serialize(scratch_b, state_size)) {
        kn_set_headless(prev_headless);
        return -2;
    }
    uint32_t hash_bprime = kn_fnv1a_stride(KN_FNV1A_OFFSET, scratch_b, state_size, 16);

    kn_set_headless(prev_headless);

    if (out_hashes) {
        out_hashes[0] = hash_b;
        out_hashes[1] = hash_bprime;
    }

    return (hash_b == hash_bprime) ? 1 : 0;
}
