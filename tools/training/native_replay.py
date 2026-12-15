"""Deterministic v2 C11 offline replay harness (zero server/ dependencies).

Compiles `core/{kn_rollback.c,kn_neural_predictor.c,kn_snapshot.c,kn_page_hash.c,
kn_telemetry_watch.c,kn_host_null_video.c}` into a shared library via `cc -std=c11`
and executes exact oracle-verified rollback replay for baseline vs candidate models.
"""

from __future__ import annotations

import ctypes
import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from tools.training.evaluate import GameEvaluationMetrics, ReplayCounts

if TYPE_CHECKING:
    from tools.training.dataset import JoinedReplayMatch, N64Input

REPO_ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = REPO_ROOT / "core"

CORE_SOURCES = (
    "kn_rollback.c",
    "kn_neural_predictor.c",
    "kn_snapshot.c",
    "kn_page_hash.c",
    "kn_telemetry_watch.c",
    "kn_host_null_video.c",
)

V2_REPLAY_SHIM_C = r"""
#include "kn_core_abi.h"
#include "kn_neural_predictor.h"
#include "kn_rollback.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern kn_core_vtbl_t kn_null_video_create_vtbl(void);
extern void kn_null_video_destroy_vtbl(kn_core_vtbl_t *vtbl);

typedef struct {
  uint32_t rollbacks;
  uint32_t replay_steps;
  uint32_t deep_rollbacks;
  uint32_t maximum_depth;
  uint32_t mispredictions;
  uint32_t failed;
  uint32_t final_rdram_hash;
  uint32_t final_cpu_hash;
  uint32_t oracle_rdram_hash;
  uint32_t oracle_cpu_hash;
  uint32_t mismatches;
  int32_t default_on;
  int32_t weights_loaded;
} kn_v2_replay_stats_t;

int kn_v2_replay_default_on(void) {
  return kn_neural_predictor_default_on();
}

int kn_v2_replay_weight_words(void) {
  return KN_NEURAL_WEIGHT_WORDS;
}

static kn_input_t read_input(const int32_t *inputs, int f, int p, int num_players, int n_frames) {
  kn_input_t out = {0, 0, 0, 0, 0};
  if (f < 0 || f >= n_frames || p < 0 || p >= num_players) return out;
  const int32_t *ptr = inputs + ((size_t)f * (size_t)num_players + (size_t)p) * 5u;
  out.buttons = (uint16_t)(ptr[0] & 0xffff);
  out.lx = (int8_t)ptr[1];
  out.ly = (int8_t)ptr[2];
  out.cx = (int8_t)ptr[3];
  out.cy = (int8_t)ptr[4];
  return out;
}

typedef struct {
  int arrive_tick;
  int frame;
  int player;
} kn_arrival_ev_t;

static int cmp_arrival_ev(const void *a, const void *b) {
  const kn_arrival_ev_t *ea = (const kn_arrival_ev_t *)a;
  const kn_arrival_ev_t *eb = (const kn_arrival_ev_t *)b;
  if (ea->arrive_tick != eb->arrive_tick) return ea->arrive_tick < eb->arrive_tick ? -1 : 1;
  if (ea->frame != eb->frame) return ea->frame < eb->frame ? -1 : 1;
  return ea->player < eb->player ? -1 : (ea->player > eb->player ? 1 : 0);
}

int kn_v2_replay_run_schedule(
    int num_players,
    int local_slot,
    int delay_frames,
    const char *rom_sha256,
    int n_frames,
    const int32_t *inputs,
    const int32_t *arrive_frames,
    int neural_enabled,
    const int32_t *weights_or_null,
    kn_v2_replay_stats_t *out_stats) {
  if (!out_stats || !inputs || !arrive_frames || n_frames <= delay_frames) return -1;
  if (num_players < 1 || num_players > KN_MAX_PLAYERS) return -1;
  if (local_slot < 0 || local_slot >= num_players) return -1;
  memset(out_stats, 0, sizeof(*out_stats));

  kn_core_vtbl_t nv_oracle = kn_null_video_create_vtbl();
  kn_rb_engine_t oracle;
  if (!kn_rb_init(&oracle, nv_oracle, 1u, local_slot, num_players, delay_frames, rom_sha256, false)) {
    kn_null_video_destroy_vtbl(&nv_oracle);
    return -2;
  }
  kn_rb_set_neural_enabled(&oracle, false);

  kn_input_t neutral = {0, 0, 0, 0, 0};
  for (int f = 0; f <= n_frames; f += 1) {
    int target = f + delay_frames;
    if (target < n_frames) {
      for (int p = 0; p < num_players; p += 1) {
        if (p == local_slot) continue;
        kn_rb_feed_input(&oracle, p, target, read_input(inputs, target, p, num_players, n_frames));
      }
    }
    if (f == n_frames) {
      for (int p = 0; p < num_players; p += 1) {
        if (p == local_slot) continue;
        kn_rb_feed_input(&oracle, p, n_frames, neutral);
      }
    }
    kn_input_t loc = target < n_frames ? read_input(inputs, target, local_slot, num_players, n_frames) : neutral;
    if (kn_rb_step(&oracle, loc) < 0) {
      kn_rb_destroy(&oracle);
      kn_null_video_destroy_vtbl(&nv_oracle);
      return -3;
    }
  }
  const kn_page_checkpoint_t *ocp = kn_rb_sample_confirmed_hash(&oracle, oracle.current_frame);
  if (!ocp) {
    kn_rb_destroy(&oracle);
    kn_null_video_destroy_vtbl(&nv_oracle);
    return -4;
  }
  out_stats->oracle_rdram_hash = ocp->rdram_hash;
  out_stats->oracle_cpu_hash = ocp->cpu_hash;
  kn_rb_destroy(&oracle);
  kn_null_video_destroy_vtbl(&nv_oracle);

  kn_core_vtbl_t nv = kn_null_video_create_vtbl();
  kn_rb_engine_t eng;
  if (!kn_rb_init(&eng, nv, 1u, local_slot, num_players, delay_frames, rom_sha256, false)) {
    kn_null_video_destroy_vtbl(&nv);
    return -5;
  }
  out_stats->default_on = kn_neural_predictor_is_enabled(&eng.neural_predictor) ? 1 : 0;
  if (neural_enabled && weights_or_null != NULL) {
    out_stats->weights_loaded = kn_rb_load_neural_weights(&eng, weights_or_null, KN_NEURAL_WEIGHT_WORDS) ? 1 : 0;
    if (!out_stats->weights_loaded) {
      kn_rb_destroy(&eng);
      kn_null_video_destroy_vtbl(&nv);
      return -6;
    }
  } else {
    kn_rb_set_neural_enabled(&eng, neural_enabled != 0);
  }

  size_t max_events = (size_t)(n_frames - delay_frames) * (size_t)num_players;
  kn_arrival_ev_t *events = max_events > 0u ? (kn_arrival_ev_t *)calloc(max_events, sizeof(*events)) : NULL;
  if (max_events > 0u && !events) {
    kn_rb_destroy(&eng);
    kn_null_video_destroy_vtbl(&nv);
    return -7;
  }
  size_t n_events = 0u;
  int max_arrive = n_frames;
  for (int f = delay_frames; f < n_frames; f += 1) {
    for (int p = 0; p < num_players; p += 1) {
      if (p == local_slot) continue;
      int arr = arrive_frames[(size_t)f * (size_t)num_players + (size_t)p];
      if (arr > max_arrive) max_arrive = arr;
      events[n_events++] = (kn_arrival_ev_t){arr, f, p};
    }
  }
  if (n_events > 1u) qsort(events, n_events, sizeof(*events), cmp_arrival_ev);

  size_t ev_idx = 0u;
  int max_ticks = max_arrive + n_frames * 4 + 512;
  uint32_t deep_rb = 0u;
  uint32_t failed = 0u;
  for (int tick = 0; tick < max_ticks; tick += 1) {
    while (ev_idx < n_events && events[ev_idx].arrive_tick <= tick) {
      int p = events[ev_idx].player;
      int nf = events[ev_idx].frame;
      kn_rb_feed_input(&eng, p, nf, read_input(inputs, nf, p, num_players, n_frames));
      ev_idx += 1u;
    }
    bool all_fed = (ev_idx >= n_events);

    if (eng.current_frame < n_frames) {
      int target = eng.current_frame + delay_frames;
      kn_input_t loc = target < n_frames ? read_input(inputs, target, local_slot, num_players, n_frames) : neutral;
      uint32_t prev_rb = eng.rollback_count;
      uint32_t prev_rep = eng.replay_frames;
      int rc = kn_rb_step(&eng, loc);
      if (eng.rollback_count > prev_rb && (eng.replay_frames - prev_rep) >= 4u) deep_rb += 1u;
      if (rc == KN_RB_STALLED_TIMEOUT || (rc < 0 && rc != KN_RB_STALLED_EDGE)) {
        failed += 1u;
        break;
      }
    } else if (all_fed) {
      for (int p = 0; p < num_players; p += 1) {
        if (p == local_slot) continue;
        kn_rb_feed_input(&eng, p, n_frames, neutral);
      }
      uint32_t prev_rb = eng.rollback_count;
      uint32_t prev_rep = eng.replay_frames;
      int rc = kn_rb_step(&eng, neutral);
      if (eng.rollback_count > prev_rb && (eng.replay_frames - prev_rep) >= 4u) deep_rb += 1u;
      if (rc < 0) failed += 1u;
      break;
    }
  }
  free(events);

  const kn_page_checkpoint_t *cp = kn_rb_sample_confirmed_hash(&eng, eng.current_frame);
  out_stats->rollbacks = eng.rollback_count;
  out_stats->replay_steps = eng.replay_frames;
  out_stats->deep_rollbacks = deep_rb;
  out_stats->maximum_depth = eng.max_rollback_depth;
  out_stats->mispredictions = eng.mispredict_count;
  out_stats->failed = failed + (eng.current_frame != n_frames + 1 ? 1u : 0u);
  if (cp) {
    out_stats->final_rdram_hash = cp->rdram_hash;
    out_stats->final_cpu_hash = cp->cpu_hash;
  } else {
    out_stats->failed += 1u;
  }
  if (out_stats->final_rdram_hash != out_stats->oracle_rdram_hash ||
      out_stats->final_cpu_hash != out_stats->oracle_cpu_hash) {
    out_stats->mismatches = 1u;
  }

  kn_rb_destroy(&eng);
  kn_null_video_destroy_vtbl(&nv);
  return 0;
}
"""


class _ReplayStatsC(ctypes.Structure):
    _fields_ = [
        ("rollbacks", ctypes.c_uint32),
        ("replay_steps", ctypes.c_uint32),
        ("deep_rollbacks", ctypes.c_uint32),
        ("maximum_depth", ctypes.c_uint32),
        ("mispredictions", ctypes.c_uint32),
        ("failed", ctypes.c_uint32),
        ("final_rdram_hash", ctypes.c_uint32),
        ("final_cpu_hash", ctypes.c_uint32),
        ("oracle_rdram_hash", ctypes.c_uint32),
        ("oracle_cpu_hash", ctypes.c_uint32),
        ("mismatches", ctypes.c_uint32),
        ("default_on", ctypes.c_int32),
        ("weights_loaded", ctypes.c_int32),
    ]


@dataclass(frozen=True)
class NativeReplayResult:
    counts: ReplayCounts
    mispredictions: int
    mismatches: int
    final_rdram_hash: int
    final_cpu_hash: int
    oracle_rdram_hash: int
    oracle_cpu_hash: int
    default_on: bool
    weights_loaded: bool


def build_v2_replay_library(output_path: Path, core_dir: Path = CORE_DIR) -> Path:
    """Compile v2 core C11 sources + replay shim into a shared library."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="kn_v2_replay_src_") as tmp:
        shim_c = Path(tmp) / "kn_v2_replay_shim.c"
        shim_c.write_text(V2_REPLAY_SHIM_C, encoding="utf-8")
        cc = os.environ.get("CC", "cc")
        cmd = [
            cc,
            "-std=c11",
            "-O2",
            "-fPIC",
            "-shared",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-I",
            str(core_dir),
            *(str(core_dir / name) for name in CORE_SOURCES),
            str(shim_c),
            "-o",
            str(output_path),
        ]
        subprocess.run(cmd, check=True)
    return output_path


class NativeReplayV2:
    """Deterministic v2 C11 rollback replay runner backed by `core/`."""

    def __init__(self, library_path: Path | None = None, core_dir: Path = CORE_DIR) -> None:
        self._temp_dir: tempfile.TemporaryDirectory[str] | None = None
        if library_path is None:
            self._temp_dir = tempfile.TemporaryDirectory(prefix="kn_v2_replay_lib_")
            ext = ".dylib" if sys.platform == "darwin" else ".so"
            library_path = Path(self._temp_dir.name) / f"libkn_v2_replay{ext}"
            build_v2_replay_library(library_path, core_dir=core_dir)
        self._lib_path = library_path
        self._lib = ctypes.CDLL(str(library_path.resolve()))
        self._lib.kn_v2_replay_default_on.argtypes = []
        self._lib.kn_v2_replay_default_on.restype = ctypes.c_int
        self._lib.kn_v2_replay_weight_words.argtypes = []
        self._lib.kn_v2_replay_weight_words.restype = ctypes.c_int
        self._lib.kn_v2_replay_run_schedule.argtypes = [
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int32),
            ctypes.POINTER(ctypes.c_int32),
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int32),
            ctypes.POINTER(_ReplayStatsC),
        ]
        self._lib.kn_v2_replay_run_schedule.restype = ctypes.c_int

    def close(self) -> None:
        if self._temp_dir is not None:
            self._temp_dir.cleanup()
            self._temp_dir = None

    def __enter__(self) -> NativeReplayV2:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def default_on(self) -> bool:
        return self._lib.kn_v2_replay_default_on() == 1

    def weight_words(self) -> int:
        return int(self._lib.kn_v2_replay_weight_words())

    def run_schedule(
        self,
        frames: list[tuple[N64Input, ...]] | tuple[tuple[N64Input, ...], ...],
        arrive_frames: list[tuple[int, ...]] | tuple[tuple[int, ...], ...],
        *,
        delay: int = 2,
        num_players: int = 2,
        local_slot: int = 0,
        rom_sha256: str = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d",
        neural_enabled: bool = True,
        weights: list[int] | tuple[int, ...] | None = None,
    ) -> NativeReplayResult:
        n_frames = len(frames)
        if n_frames != len(arrive_frames) or n_frames <= delay:
            raise ValueError("frames and arrive_frames must have equal length > delay")

        flat_in = (ctypes.c_int32 * (n_frames * num_players * 5))()
        flat_arr = (ctypes.c_int32 * (n_frames * num_players))()
        for f in range(n_frames):
            for p in range(num_players):
                inp = frames[f][p]
                base = (f * num_players + p) * 5
                flat_in[base + 0] = inp.buttons
                flat_in[base + 1] = inp.lx
                flat_in[base + 2] = inp.ly
                flat_in[base + 3] = inp.cx
                flat_in[base + 4] = inp.cy
                flat_arr[f * num_players + p] = arrive_frames[f][p]

        w_ptr = None
        if weights is not None:
            expected = self.weight_words()
            if len(weights) != expected:
                raise ValueError(f"Expected {expected} neural weights, got {len(weights)}")
            w_arr = (ctypes.c_int32 * expected)(*weights)
            w_ptr = ctypes.cast(w_arr, ctypes.POINTER(ctypes.c_int32))

        stats = _ReplayStatsC()
        rc = self._lib.kn_v2_replay_run_schedule(
            num_players,
            local_slot,
            delay,
            rom_sha256.encode("ascii"),
            n_frames,
            flat_in,
            flat_arr,
            1 if neural_enabled else 0,
            w_ptr,
            ctypes.byref(stats),
        )
        if rc != 0:
            raise RuntimeError(f"kn_v2_replay_run_schedule failed with code {rc}")

        return NativeReplayResult(
            counts=ReplayCounts(
                rollbacks=int(stats.rollbacks),
                replay_steps=int(stats.replay_steps),
                deep_rollbacks=int(stats.deep_rollbacks),
                maximum_depth=int(stats.maximum_depth),
                failed=int(stats.failed),
            ),
            mispredictions=int(stats.mispredictions),
            mismatches=int(stats.mismatches),
            final_rdram_hash=int(stats.final_rdram_hash),
            final_cpu_hash=int(stats.final_cpu_hash),
            oracle_rdram_hash=int(stats.oracle_rdram_hash),
            oracle_cpu_hash=int(stats.oracle_cpu_hash),
            default_on=stats.default_on == 1,
            weights_loaded=stats.weights_loaded == 1,
        )


def evaluate_joined_matches(
    native: NativeReplayV2,
    matches: list[JoinedReplayMatch] | tuple[JoinedReplayMatch, ...],
    *,
    weights: list[int] | tuple[int, ...],
) -> dict[str, GameEvaluationMetrics]:
    """Evaluate baseline (repeat-last) vs candidate weights per game using `NativeReplayV2`."""
    grouped: dict[str, list[JoinedReplayMatch]] = {}
    for m in matches:
        grouped.setdefault(m.game_id, []).append(m)

    metrics: dict[str, GameEvaluationMetrics] = {}
    for game_id, game_matches in grouped.items():
        b_rb = b_steps = b_deep = b_max = b_fail = 0
        c_rb = c_steps = c_deep = c_max = c_fail = 0
        scored = mismatches = 0
        for m in game_matches:
            base = native.run_schedule(
                m.frames,
                m.arrive_frames,
                delay=m.delay,
                num_players=m.player_count,
                local_slot=m.receiver_slot,
                rom_sha256=m.rom_sha256,
                neural_enabled=False,
                weights=None,
            )
            cand = native.run_schedule(
                m.frames,
                m.arrive_frames,
                delay=m.delay,
                num_players=m.player_count,
                local_slot=m.receiver_slot,
                rom_sha256=m.rom_sha256,
                neural_enabled=True,
                weights=weights,
            )
            b_rb += base.counts.rollbacks
            b_steps += base.counts.replay_steps
            b_deep += base.counts.deep_rollbacks
            b_max = max(b_max, base.counts.maximum_depth)
            b_fail += base.counts.failed
            c_rb += cand.counts.rollbacks
            c_steps += cand.counts.replay_steps
            c_deep += cand.counts.deep_rollbacks
            c_max = max(c_max, cand.counts.maximum_depth)
            c_fail += cand.counts.failed
            scored += max(0, len(m.frames) - m.delay)
            mismatches += base.mismatches + cand.mismatches

        metrics[game_id] = GameEvaluationMetrics(
            baseline=ReplayCounts(b_rb, b_steps, b_deep, b_max, b_fail),
            candidate=ReplayCounts(c_rb, c_steps, c_deep, c_max, c_fail),
            scored_frames=scored,
            mismatches=mismatches,
        )
    return metrics
