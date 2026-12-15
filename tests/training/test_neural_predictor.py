"""Contract & end-to-end tests for v2 offline neural predictor training (`C-TRAINING-OFFLINE-SCHEMA`)."""

from __future__ import annotations

import ast
import base64
import hashlib
import json
import os
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools.benchmark_neural_predictor import load_model_weights
from tools.training.dataset import (
    KrecFrameRecord,
    KrecHashCheckpoint,
    N64Input,
    ProdProfile,
    TrainingArrivalSample,
    choose_training_mix,
    encode_krec_v2,
    extract_records_from_krec,
    extract_records_from_manifest,
    extract_records_from_samples,
    join_krec_to_replay_match,
    load_v2_dataset_bundle,
    load_v2_dataset_dir,
    parse_krec_v2,
    profile_from_real_records,
    split_matches_by_contributor,
)
from tools.training.evaluate import (
    GameEvaluationMetrics,
    ReplayCounts,
    qualify_offline_candidate,
)
from tools.training.native_replay import NativeReplayV2, evaluate_joined_matches
from tools.training.train_qualification import evaluate_offline_qualification
from tools.training.train_predictor import (
    NEURAL_BYTES,
    NEURAL_WORDS,
    main as train_main,
    run_native_trainer,
    verify_promotion_gate,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = REPO_ROOT / "core"
MODEL_PATH = REPO_ROOT / "web" / "static" / "neural_predictor_model.json"

SHA_CORE = "a" * 64
SSB64_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d"
REMIX_SHA = "7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403"


def _make_krec_header(lifecycle: str = "training", *, consented: bool = True, cold_boot: bool = True) -> dict:
    return {
        "schemaVersion": 2,
        "lifecycle": lifecycle,
        "matchId": "match-v2-training-1",
        "attemptId": 1,
        "coreBuildId": SHA_CORE,
        "romSha256": SSB64_SHA,
        "sessionSaveHash": None,
        "delay": 2,
        "playerCount": 2,
        "coldBoot": cold_boot,
        "allPlayersConsented": consented,
        "createdAtIso": "2026-12-14T22:00:00Z",
    }


def _make_sample_records_and_arrivals(n_frames: int = 80) -> tuple[list[KrecFrameRecord], list[TrainingArrivalSample]]:
    records: list[KrecFrameRecord] = []
    arrivals: list[TrainingArrivalSample] = []
    for f in range(n_frames):
        inp0 = N64Input(1 if (f // 6) % 2 else 0, 80 if f % 10 < 5 else 0, 0, 0, 0)
        inp1 = N64Input(2 if (f // 5) % 2 else 0, 0, -80 if f % 8 < 4 else 0, 0, 0)
        records.append(KrecFrameRecord(frame=f, slot=0, input=inp0))
        records.append(KrecFrameRecord(frame=f, slot=1, input=inp1))
        if f >= 2:
            arrivals.append(
                TrainingArrivalSample(
                    slot=1,
                    frame=f,
                    input=inp1,
                    received_at_ms=1700000000000 + f * 16,
                    emulated_frame_at_arrival=f + (1 if f % 3 == 0 else 0),
                )
            )
    return records, arrivals


class V2NeuralPredictorTests(unittest.TestCase):
    def test_zero_server_or_pydantic_imports_in_v2_training(self) -> None:
        targets = [
            *sorted((REPO_ROOT / "tools" / "training").glob("*.py")),
            REPO_ROOT / "tools" / "train_neural_predictor.py",
            REPO_ROOT / "tools" / "benchmark_neural_predictor.py",
        ]
        self.assertGreaterEqual(len(targets), 6)
        forbidden_roots = {"server", "src", "pydantic", "sqlalchemy"}
        for path in targets:
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("server/config/neural_predictor_model.json", text, msg=f"stale server model path in {path}")
            self.assertNotIn("build/kn_rollback", text, msg=f"stale v1 rollback ref in {path}")
            tree = ast.parse(text, filename=str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root = alias.name.split(".")[0]
                        self.assertNotIn(root, forbidden_roots, msg=f"forbidden import {alias.name} in {path}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    root = node.module.split(".")[0]
                    self.assertNotIn(root, forbidden_roots, msg=f"forbidden import {node.module} in {path}")

    def test_core_c11_neural_predictor_default_on_cstick_guard_and_fail_closed(self) -> None:
        driver_c = r"""
#include "kn_core_abi.h"
#include "kn_neural_predictor.h"
#include <assert.h>
#include <string.h>

static void build_action_weights(int32_t out[KN_NEURAL_WEIGHT_WORDS], int winning_action) {
  memset(out, 0, sizeof(int32_t) * KN_NEURAL_WEIGHT_WORDS);
  int hw_len = KN_NEURAL_HIDDEN * KN_NEURAL_FEATURES;
  int hb_off = hw_len;
  int aw_off = hb_off + KN_NEURAL_HIDDEN;
  int ab_off = aw_off + KN_NEURAL_ACTIONS * KN_NEURAL_HIDDEN;
  out[0] = 32;
  out[hb_off + 0] = 25600;
  out[aw_off + winning_action * KN_NEURAL_HIDDEN + 0] = 40;
  out[ab_off + winning_action] = KN_NEURAL_SCORE_MARGIN + 200;
}

int main(void) {
  assert(KN_NEURAL_PREDICTOR_DEFAULT_ON == 1);
  assert(KN_NEURAL_WEIGHT_WORDS == 692);
  assert(kn_neural_predictor_default_on() == 1);

  kn_neural_predictor_t pred;
  kn_neural_predictor_init(&pred);
  assert(kn_neural_predictor_is_enabled(&pred));
  assert(!kn_neural_predictor_has_weights(&pred));

  /* Unloaded weights -> repeat last_real_input */
  kn_input_t prev = {0x8000u, 20, -10, 0, 0};
  kn_input_t last = {0x8000u, 60, -30, 0, 0};
  kn_neural_predictor_observe(&pred, 1, 10, prev);
  kn_neural_predictor_observe(&pred, 1, 11, last);
  kn_input_t fb = kn_neural_predictor_eval(&pred, 1, 12, last);
  assert(fb.buttons == last.buttons && fb.lx == last.lx && fb.ly == last.ly);

  /* Action 18 = release buttons + center main stick */
  int32_t weights[KN_NEURAL_WEIGHT_WORDS];
  build_action_weights(weights, 18);
  assert(kn_neural_predictor_load_weights(&pred, weights, KN_NEURAL_WEIGHT_WORDS));
  kn_input_t out = kn_neural_predictor_eval(&pred, 1, 12, last);
  assert(out.buttons == 0u && out.lx == 0 && out.ly == 0);

  /* Disable fallback -> repeat last_real_input */
  kn_neural_predictor_set_enabled(&pred, false);
  kn_input_t dis = kn_neural_predictor_eval(&pred, 1, 12, last);
  assert(dis.buttons == last.buttons && dis.lx == last.lx);
  kn_neural_predictor_set_enabled(&pred, true);

  /* C-stick hold guard: action 8 (center C-stick) must NOT center a steady held C-stick */
  build_action_weights(weights, 8);
  assert(kn_neural_predictor_load_weights(&pred, weights, KN_NEURAL_WEIGHT_WORDS));
  kn_input_t held_c = {0u, 0, 0, 80, 0};
  kn_neural_predictor_observe(&pred, 1, 12, held_c);
  kn_neural_predictor_observe(&pred, 1, 13, held_c);
  kn_input_t guarded = kn_neural_predictor_eval(&pred, 1, 14, held_c);
  assert(guarded.cx == 80 && guarded.cy == 0);

  /* Wrong word count or out-of-range int16 fails closed */
  assert(!kn_neural_predictor_load_weights(&pred, weights, KN_NEURAL_WEIGHT_WORDS - 1));
  assert(!kn_neural_predictor_has_weights(&pred));
  weights[0] = 40000;
  assert(!kn_neural_predictor_load_weights(&pred, weights, KN_NEURAL_WEIGHT_WORDS));
  assert(!kn_neural_predictor_has_weights(&pred));
  return 0;
}
"""
        with tempfile.TemporaryDirectory(prefix="kn_test_c_pred_") as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "test_pred.c"
            exe = tmp_path / "test_pred"
            src.write_text(driver_c, encoding="utf-8")
            subprocess.run(
                [
                    os.environ.get("CC", "cc"),
                    "-std=c11",
                    "-Wall",
                    "-Wextra",
                    "-Werror",
                    "-I",
                    str(CORE_DIR),
                    str(CORE_DIR / "kn_neural_predictor.c"),
                    str(src),
                    "-o",
                    str(exe),
                ],
                check=True,
            )
            subprocess.run([str(exe)], check=True)

    def test_committed_static_model_decode_sha256_and_tamper_rejection(self) -> None:
        artifact, weights = load_model_weights(MODEL_PATH)
        self.assertEqual(artifact["weights_count"], NEURAL_WORDS)
        self.assertEqual(len(weights), NEURAL_WORDS)
        raw = base64.b64decode(artifact["model_b64"], validate=True)
        self.assertEqual(len(raw), NEURAL_BYTES)
        self.assertEqual(hashlib.sha256(raw).hexdigest(), artifact["sha256"])

        # K4 negative control: tampered SHA-256 must fail closed
        with tempfile.TemporaryDirectory(prefix="kn_bad_model_") as tmp:
            bad = dict(artifact)
            bad["sha256"] = "0" * 64
            bad_path = Path(tmp) / "bad.json"
            bad_path.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "SHA-256 mismatch"):
                load_model_weights(bad_path)

            # K4 negative control: truncated weights rejected by NativeReplayV2
            with NativeReplayV2() as native:
                frames = [(N64Input(0, 0, 0, 0, 0), N64Input(0, 0, 0, 0, 0))] * 16
                arrives = [(max(0, f - 2), max(0, f - 2)) for f in range(16)]
                with self.assertRaisesRegex(ValueError, "692"):
                    native.run_schedule(frames, arrives, delay=2, weights=weights[:-1])

    def test_dataset_krec_and_manifest_join_and_diagnostics_gate(self) -> None:
        records, arrivals = _make_sample_records_and_arrivals(80)
        checkpoints = [KrecHashCheckpoint(frame=30, rdram_hash=0x12345678, cpu_hash=0xABCDEF01)]

        raw = encode_krec_v2(_make_krec_header("training"), records, checkpoints, arrivals, compress=True)
        decoded = parse_krec_v2(raw)
        self.assertEqual(decoded.header["lifecycle"], "training")
        self.assertEqual(len(decoded.records), len(records))
        self.assertEqual(len(decoded.checkpoints), 1)
        self.assertEqual(len(decoded.arrival_samples), len(arrivals))

        extracted = extract_records_from_krec(decoded)
        self.assertGreater(len(extracted), 40)

        # D15: diagnostics/ .krec must NEVER be used for ML training
        diag_raw = encode_krec_v2(_make_krec_header("diagnostics", consented=False), records, checkpoints, arrivals)
        diag_decoded = parse_krec_v2(diag_raw)
        with self.assertRaisesRegex(ValueError, "diagnostics/"):
            extract_records_from_krec(diag_decoded)

        # TrainingChunkManifest schema validation + arrival join
        manifest = {
            "schemaVersion": 2,
            "matchId": "m-manifest-1",
            "attemptId": 0,
            "segment": "seg-001",
            "slot": 0,
            "romSha256": REMIX_SHA,
            "contributorIds": ["contrib-a", "contrib-b"],
            "samples": [
                {
                    "slot": s.slot,
                    "frame": s.frame,
                    "input": list(s.input.as_tuple()),
                    "receivedAtMs": s.received_at_ms,
                    "emulatedFrameAtArrival": s.emulated_frame_at_arrival,
                }
                for s in arrivals
            ],
        }
        m_recs = extract_records_from_manifest(manifest)
        self.assertEqual(len(m_recs), len(extracted))

        # Invalid manifest rejected via validate_schemas.py
        bad_manifest = dict(manifest, slot=9)
        with self.assertRaisesRegex(ValueError, "Invalid TrainingChunkManifest"):
            extract_records_from_manifest(bad_manifest)

        # Directory loader requires trusted contributor metadata, skips diagnostics, and keeps contributors disjoint
        with tempfile.TemporaryDirectory(prefix="kn_ds_") as tmp:
            ds_dir = Path(tmp)
            (ds_dir / "diag.krec").write_bytes(diag_raw)
            (ds_dir / "train_a.krec.gz").write_bytes(raw)
            with self.assertRaisesRegex(ValueError, "contributorIds"):
                load_v2_dataset_dir(ds_dir)

            (ds_dir / "train_a.meta.json").write_text(
                json.dumps({"contributorIds": ["contrib-c", "contrib-d"]}), encoding="utf-8"
            )
            (ds_dir / "manifest_b.json").write_text(json.dumps(manifest), encoding="utf-8")
            tr, te, count = load_v2_dataset_dir(ds_dir)
            self.assertEqual(count, 2)
            self.assertGreater(len(tr), 0)
            self.assertGreater(len(te), 0)

            # Different matchIds played by a shared contributor stay on the same side (never split across train & held-out)
            shared_dir = Path(tmp) / "shared_contrib"
            shared_dir.mkdir()
            for idx in range(2):
                h = _make_krec_header("training")
                h["matchId"] = f"distinct-match-{idx}"
                (shared_dir / f"m{idx}.krec").write_bytes(encode_krec_v2(h, records, checkpoints, arrivals))
                (shared_dir / f"m{idx}.meta.json").write_text(
                    json.dumps({"contributorIds": ["shared-player", f"partner-{idx}"]}), encoding="utf-8"
                )
            s_tr, s_te, s_matches, s_count = load_v2_dataset_bundle(shared_dir)
            self.assertEqual(s_count, 2)
            self.assertGreater(len(s_tr), 0)
            self.assertEqual(s_te, [])
            self.assertEqual(s_matches, [])

        # Prediction-frame target alignment: frame 22 pairs known <22 history (19, 18 -> age=3) with frame 22 truth
        delayed_samples = [
            TrainingArrivalSample(1, f, N64Input(f, 0, 0, 0, 0), 1000 + f * 16, f + 3)
            for f in range(18, 25)
        ]
        author_map = {(f, 1): N64Input(f, 0, 0, 0, 0) for f in range(18, 25)}
        rows = extract_records_from_samples(delayed_samples, author_map, warmup_frames=22)
        by_target_btn = {r[12]: r for r in rows}
        self.assertIn(22, by_target_btn)
        # At pred_f=22, arrived by tick 22 are frames 18 (tick 21) and 19 (tick 22) -> age=3, gap=1, last_btn=19
        self.assertEqual(by_target_btn[22][:3], (3, 1, 19))

    def test_native_replay_evaluate_and_k4_mutant(self) -> None:
        _, weights = load_model_weights(MODEL_PATH)
        records_a, arrivals_a = _make_sample_records_and_arrivals(90)
        krec_a = parse_krec_v2(encode_krec_v2(_make_krec_header("training"), records_a, [], arrivals_a))
        match_a = join_krec_to_replay_match(krec_a, contributor_ids=("p1", "p2"))

        remix_header = _make_krec_header("training")
        remix_header["matchId"] = "match-v2-training-2"
        remix_header["romSha256"] = REMIX_SHA
        krec_b = parse_krec_v2(encode_krec_v2(remix_header, records_a, [], arrivals_a))
        match_b = join_krec_to_replay_match(krec_b, contributor_ids=("p3", "p4"))

        with NativeReplayV2() as native:
            self.assertTrue(native.default_on())
            self.assertEqual(native.weight_words(), NEURAL_WORDS)
            per_game = evaluate_joined_matches(native, [match_a, match_b], weights=weights)
            self.assertEqual(set(per_game.keys()), {"ssb64", "smash-remix"})
            for metrics in per_game.values():
                self.assertEqual(metrics.mismatches, 0)
                self.assertEqual(metrics.baseline.failed, 0)
                self.assertEqual(metrics.candidate.failed, 0)

        # Offline qualification gate blocks missing required game independently of synthetic promotion gate
        ok_single, qual_single, reasons_single = evaluate_offline_qualification(
            weights,
            heldout_matches=[match_a],
            profile=ProdProfile(),
            require_full_qualification=True,
        )
        self.assertFalse(ok_single)
        self.assertIn("smash-remix", qual_single["missing_games"])
        self.assertTrue(any("smash-remix" in r for r in reasons_single))

        # K4 negative control mutant on evaluate.py per-game guard
        regressed = {
            "ssb64": GameEvaluationMetrics(ReplayCounts(90, 360, 4, 4), ReplayCounts(60, 240, 3, 4), scored_frames=10_000),
            "smash-remix": GameEvaluationMetrics(ReplayCounts(10, 40, 1, 2), ReplayCounts(20, 40, 1, 2), scored_frames=5_000),
        }
        self.assertFalse(qualify_offline_candidate(regressed)["qualified_offline"])
        self.assertTrue(qualify_offline_candidate(regressed, mutant_skip_per_game_guard=True)["qualified_offline"])

    def test_end_to_end_train_predictor_and_cli_artifact(self) -> None:
        # Hybrid training against core/kn_neural_predictor.c
        self.assertEqual(choose_training_mix(0)[0], "synthetic")
        real_recs = [(1, 1, 0, 80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 80, 0, 0, 0)] * 2500
        tr, te = split_matches_by_contributor(
            [
                (frozenset({"p1", "p2"}), real_recs[:500]),
                (frozenset({"p3", "p4"}), real_recs[:1000]),
                (frozenset({"p5", "p6"}), real_recs[:1500]),
            ]
        )
        self.assertGreater(len(tr), 0)
        self.assertGreater(len(te), 0)

        prof = profile_from_real_records(real_recs, matches_sampled=3)
        res = run_native_trainer(prof, real_train=real_recs, real_test=real_recs[:500], synth_matches=8, real_weight=2)
        self.assertGreater(res["real_train_samples"], 0)
        self.assertGreater(res["synth_train_samples"], 0)
        self.assertEqual(res["real_heldout"]["predictions"], 500)
        self.assertLess(res["real_heldout"]["neural_steps"], res["real_heldout"]["stock_steps"])

        # CLI end-to-end writing verified artifact to temp file (leaving committed model untouched)
        with tempfile.TemporaryDirectory(prefix="kn_train_out_") as tmp:
            out_path = Path(tmp) / "neural_predictor_model.json"
            rc = train_main(["--output", str(out_path)])
            self.assertEqual(rc, 0)
            artifact, weights = load_model_weights(out_path)
            self.assertEqual(len(weights), NEURAL_WORDS)
            raw = struct.pack(f"<{NEURAL_WORDS}i", *weights)
            self.assertEqual(hashlib.sha256(raw).hexdigest(), artifact["sha256"])
            self.assertEqual(set(artifact["verification"]["offline_qualification"]["games"].keys()), {"ssb64", "smash-remix"})
            ok, reasons = verify_promotion_gate(
                {
                    "heldout": artifact["verification"]["heldout"],
                    "real_heldout": artifact["verification"]["real_heldout"],
                    "adversarial": artifact["verification"]["adversarial"],
                }
            )
            self.assertTrue(ok, msg=f"Promotion gate failed: {reasons}")

            # K4 negative control: missing required game in dataset-dir offline qualification blocks model write
            single_dir = Path(tmp) / "single_game"
            single_dir.mkdir()
            recs_s, arr_s = _make_sample_records_and_arrivals(60)
            for idx, cid in enumerate((["p1", "p2"], ["p3", "p4"])):
                hdr = _make_krec_header("training")
                hdr["matchId"] = f"only-ssb64-{idx}"
                (single_dir / f"m{idx}.krec").write_bytes(encode_krec_v2(hdr, recs_s, [], arr_s))
                (single_dir / f"m{idx}.meta.json").write_text(json.dumps({"contributorIds": cid}), encoding="utf-8")
            blocked_out = Path(tmp) / "blocked_model.json"
            self.assertEqual(train_main(["--dataset-dir", str(single_dir), "--output", str(blocked_out)]), 1)
            self.assertFalse(blocked_out.exists())

    def test_native_replay_out_of_order_authoritative_tail_and_cstick_control(self) -> None:
        _, weights = load_model_weights(MODEL_PATH)
        frames = [
            (N64Input(1 if f % 4 == 0 else 0, 50, 0, 0, 0), N64Input(2 if f == 20 else 0, 40 if f < 20 else 0, 0, 0, 0))
            for f in range(40)
        ]
        # Frame 20 arrives late (tick 32), while frames 21..29 arrive earlier at ticks 21..29 (out of frame order)
        ooo_arrives = [(f, 32 if f == 20 else f) for f in range(40)]
        in_order_held = [(f, max(32, f) if 20 <= f <= 29 else f) for f in range(40)]

        with NativeReplayV2() as native:
            res_ooo = native.run_schedule(frames, ooo_arrives, delay=2, weights=weights)
            res_held = native.run_schedule(frames, in_order_held, delay=2, weights=weights)
            self.assertEqual(res_ooo.mismatches, 0)
            self.assertEqual(res_ooo.counts.failed, 0)
            self.assertEqual(
                (res_ooo.oracle_rdram_hash, res_ooo.oracle_cpu_hash),
                (res_held.oracle_rdram_hash, res_held.oracle_cpu_hash),
            )
            self.assertLessEqual(res_ooo.mispredictions, res_held.mispredictions)

            # C-stick-only negative control: null-video hashes MUST distinguish cx/cy changes
            base_frames = [(N64Input(0, 0, 0, 0, 0), N64Input(0, 0, 0, 0, 0)) for _ in range(24)]
            cstick_frames = [(N64Input(0, 0, 0, 0, 0), N64Input(0, 0, 0, 75 if f >= 4 else 0, -40 if f >= 4 else 0)) for f in range(24)]
            flat_arr = [(f, f) for f in range(24)]
            r_base = native.run_schedule(base_frames, flat_arr, delay=2, weights=weights)
            r_cstick = native.run_schedule(cstick_frames, flat_arr, delay=2, weights=weights)
            self.assertEqual(r_base.mismatches, 0)
            self.assertEqual(r_cstick.mismatches, 0)
            self.assertNotEqual(
                (r_base.oracle_rdram_hash, r_base.oracle_cpu_hash),
                (r_cstick.oracle_rdram_hash, r_cstick.oracle_cpu_hash),
            )

    def test_krec_v2_parses_optional_trailing_marker_section(self) -> None:
        hdr = _make_krec_header(lifecycle="training")
        hdr["checkpointHashMode"] = "combined"
        recs = [KrecFrameRecord(0, 0, N64Input(1, 5, -5, 0, 0))]
        cps = [KrecHashCheckpoint(0, 0x11111111, 0x22222222)]
        arrivals = [TrainingArrivalSample(1, 0, N64Input(1, 5, -5, 0, 0), 10, 0)]
        base_raw = encode_krec_v2(hdr, recs, cps, arrivals, compress=False)

        for markers_payload in ([], [{"kind": "rollback", "frame": 0, "detail": "late"}]):
            m_bytes = json.dumps(markers_payload).encode("utf-8")
            with_markers = base_raw + struct.pack("<I", len(m_bytes)) + m_bytes
            decoded = parse_krec_v2(with_markers)
            self.assertEqual(list(decoded.markers), markers_payload)
            self.assertEqual(decoded.header.get("checkpointHashMode"), "combined")

        bad_len = base_raw + struct.pack("<I", 10) + b"[]"
        with self.assertRaises(ValueError):
            parse_krec_v2(bad_len)

        bad_kind = json.dumps([{"kind": "unknown", "frame": 1}]).encode("utf-8")
        with self.assertRaises(ValueError):
            parse_krec_v2(base_raw + struct.pack("<I", len(bad_kind)) + bad_kind)


if __name__ == "__main__":
    unittest.main()
