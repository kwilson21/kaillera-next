"""Contract tests for tools/training/ JSON schemas and offline evaluation gate."""

from __future__ import annotations

import unittest

from tools.training.evaluate import ReplayCounts, qualify_offline_candidate, validate_split_manifests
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


class TrainingSchemaContractTests(unittest.TestCase):
    def test_valid_krec_header_passes(self) -> None:
        header = {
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
        self.assertEqual(validate_krec_header(header), [])

    def test_invalid_krec_header_rejected(self) -> None:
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
        errors = validate_krec_header(bad)
        self.assertGreaterEqual(len(errors), 5)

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

    def test_offline_qualification_gate(self) -> None:
        baseline = ReplayCounts(rollbacks=100, replay_steps=400, deep_rollbacks=5, maximum_depth=4)
        good = ReplayCounts(rollbacks=75, replay_steps=380, deep_rollbacks=4, maximum_depth=4)
        weak = ReplayCounts(rollbacks=90, replay_steps=380, deep_rollbacks=4, maximum_depth=4)

        self.assertTrue(qualify_offline_candidate(baseline, good, scored_frames=10_000)["qualified_offline"])
        self.assertFalse(qualify_offline_candidate(baseline, weak, scored_frames=10_000)["qualified_offline"])
        self.assertFalse(
            qualify_offline_candidate(baseline, good, scored_frames=10_000, mismatches=1)["qualified_offline"]
        )


if __name__ == "__main__":
    unittest.main()
