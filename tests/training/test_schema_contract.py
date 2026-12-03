"""Contract tests for tools/training/ JSON schemas and offline evaluation gate."""

from __future__ import annotations

import unittest

from tools.training.evaluate import (
    GameEvaluationMetrics,
    ReplayCounts,
    qualify_offline_candidate,
    validate_split_manifests,
)
from tools.training.validate_schemas import validate_krec_header, validate_training_chunk_manifest

SHA_A = "a" * 64
SHA_B = "b" * 64


def make_manifest(match_id: str, contributors: list[str]) -> dict:
    return {
        "schemaVersion": 2,
        "matchId": match_id,
        "attemptId": 1,
        "segment": "seg-0001",
        "slot": 0,
        "romSha256": SHA_A,
        "contributorIds": contributors,
        "samples": [
            {
                "slot": 0,
                "frame": 120,
                "input": [0x8000, 40, -10, 0, 0],
                "receivedAtMs": 1700000000000,
                "emulatedFrameAtArrival": 122,
            }
        ],
    }


def make_header(**overrides: object) -> dict:
    base: dict = {
        "schemaVersion": 2,
        "lifecycle": "training",
        "matchId": "match-1",
        "attemptId": 0,
        "coreBuildId": SHA_A,
        "romSha256": SHA_B,
        "sessionSaveHash": None,
        "delay": 2,
        "playerCount": 2,
        "coldBoot": True,
        "allPlayersConsented": True,
        "createdAtIso": "2026-12-02T20:00:00Z",
    }
    base.update(overrides)
    return base


class TrainingSchemaContractTests(unittest.TestCase):
    def test_valid_krec_header_and_integral_json_floats(self) -> None:
        self.assertEqual(validate_krec_header(make_header()), [])
        # JSON Schema integer accepts mathematically integral floats (e.g. 1.0, 2.0)
        self.assertEqual(validate_krec_header(make_header(attemptId=1.0, delay=2.0)), [])
        # Non-integral float must fail
        self.assertNotEqual(validate_krec_header(make_header(delay=2.5)), [])

    def test_ecma_end_anchor_rejects_trailing_newline(self) -> None:
        self.assertNotEqual(validate_krec_header(make_header(coreBuildId=SHA_A + "\n")), [])
        self.assertNotEqual(validate_krec_header(make_header(createdAtIso="2026-12-02T20:00:00Z\n")), [])

    def test_invalid_krec_header_and_lifecycle_consent_rejected(self) -> None:
        bad = {
            "schemaVersion": 1,
            "lifecycle": "unknown",
            "matchId": "",
            "attemptId": -1,
            "coreBuildId": "not-sha",
            "romSha256": "not-sha",
            "sessionSaveHash": None,
            "delay": 99,
            "playerCount": 5,
            "coldBoot": True,
            "allPlayersConsented": True,
            "createdAtIso": "yesterday",
            "extraField": 123,
        }
        self.assertGreaterEqual(len(validate_krec_header(bad)), 5)
        self.assertNotEqual(validate_krec_header(make_header(lifecycle="training", allPlayersConsented=False)), [])
        self.assertNotEqual(validate_krec_header(make_header(lifecycle="shared", coldBoot=False)), [])

    def test_valid_chunk_manifest_and_disjoint_split(self) -> None:
        train = [make_manifest("m-train-1", ["contrib-1", "contrib-2"])]
        test = [make_manifest("m-test-1", ["contrib-3", "contrib-4"])]
        self.assertEqual(validate_training_chunk_manifest(train[0]), [])
        validate_split_manifests(train, test)

    def test_overlapping_contributor_rejected(self) -> None:
        train = [make_manifest("m-train-1", ["contrib-1", "contrib-2"])]
        test = [make_manifest("m-test-1", ["contrib-2", "contrib-3"])]
        with self.assertRaisesRegex(ValueError, "share a matchId or contributorId"):
            validate_split_manifests(train, test)

    def test_negative_replay_counters_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "non-negative integer"):
            ReplayCounts(rollbacks=-1, replay_steps=0, deep_rollbacks=0, maximum_depth=0)
        with self.assertRaisesRegex(ValueError, "non-negative integer"):
            GameEvaluationMetrics(
                baseline=ReplayCounts(10, 20, 0, 2),
                candidate=ReplayCounts(5, 10, 0, 2),
                scored_frames=-100,
            )

    def test_per_game_qualification_gate_and_k4_mutant(self) -> None:
        good_split = {
            "ssb64": GameEvaluationMetrics(
                baseline=ReplayCounts(90, 360, 4, 4),
                candidate=ReplayCounts(70, 300, 3, 4),
                scored_frames=10_000,
            ),
            "smash-remix": GameEvaluationMetrics(
                baseline=ReplayCounts(50, 200, 2, 3),
                candidate=ReplayCounts(40, 180, 2, 3),
                scored_frames=8_000,
            ),
        }
        self.assertTrue(qualify_offline_candidate(good_split)["qualified_offline"])

        # Missing one required game must fail closed
        self.assertFalse(qualify_offline_candidate({"ssb64": good_split["ssb64"]})["qualified_offline"])

        # Aggregate 100 -> 80 (-20%) passes aggregate math, BUT smash-remix regressed 10 -> 20: MUST FAIL!
        regressed_one_game = {
            "ssb64": GameEvaluationMetrics(
                baseline=ReplayCounts(90, 360, 4, 4),
                candidate=ReplayCounts(60, 240, 3, 4),
                scored_frames=10_000,
            ),
            "smash-remix": GameEvaluationMetrics(
                baseline=ReplayCounts(10, 40, 1, 2),
                candidate=ReplayCounts(20, 40, 1, 2),
                scored_frames=5_000,
            ),
        }
        self.assertFalse(qualify_offline_candidate(regressed_one_game)["qualified_offline"])

        # K4 negative-control mutant: bypassing per-game guard flips regressed candidate from False -> True!
        self.assertTrue(
            qualify_offline_candidate(regressed_one_game, mutant_skip_per_game_guard=True)["qualified_offline"]
        )

        # Replay mismatch on either game must fail closed
        mismatched = {
            "ssb64": good_split["ssb64"],
            "smash-remix": GameEvaluationMetrics(
                baseline=ReplayCounts(50, 200, 2, 3),
                candidate=ReplayCounts(35, 150, 1, 3),
                scored_frames=8_000,
                mismatches=1,
            ),
        }
        self.assertFalse(qualify_offline_candidate(mismatched)["qualified_offline"])


if __name__ == "__main__":
    unittest.main()
