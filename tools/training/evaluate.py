"""Offline neural input predictor evaluation gate (v2 standalone in tools/training/).

Zero runtime dependencies on frozen `server/`. Enforces:
1. Strict disjoint match IDs and contributor IDs between train and held-out test sets.
2. Schema contract validation against `tools/training/schemas/training-chunk-manifest.schema.json`.
3. Offline qualification bar: >= 20% rollback reduction with bounded replay work and zero mismatches.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from tools.training.validate_schemas import validate_training_chunk_manifest

POLICY_VERSION = 2


@dataclass(frozen=True)
class ReplayCounts:
    rollbacks: int
    replay_steps: int
    deep_rollbacks: int
    maximum_depth: int
    failed: int = 0
    extra_replay_steps: int = 0


def has_train_test_overlap(
    train_manifests: list[dict[str, Any]],
    test_manifests: list[dict[str, Any]],
) -> bool:
    train_matches = {m["matchId"] for m in train_manifests}
    test_matches = {m["matchId"] for m in test_manifests}
    if not train_matches.isdisjoint(test_matches):
        return True

    train_contributors = {cid for m in train_manifests for cid in m["contributorIds"]}
    test_contributors = {cid for m in test_manifests for cid in m["contributorIds"]}
    return not train_contributors.isdisjoint(test_contributors)


def work_within_budget(baseline: ReplayCounts, candidate: ReplayCounts, scored_frames: int) -> bool:
    return (
        candidate.failed <= baseline.failed
        and candidate.deep_rollbacks <= baseline.deep_rollbacks
        and candidate.maximum_depth <= baseline.maximum_depth + 1
        and candidate.replay_steps <= baseline.replay_steps + max(1, baseline.replay_steps // 50)
        and candidate.extra_replay_steps <= scored_frames // 100
    )


def validate_split_manifests(
    train_manifests: list[dict[str, Any]],
    test_manifests: list[dict[str, Any]],
) -> None:
    if not train_manifests or not test_manifests:
        raise ValueError("Both train_manifests and test_manifests must be non-empty")

    for idx, manifest in enumerate(train_manifests):
        errs = validate_training_chunk_manifest(manifest)
        if errs:
            raise ValueError(f"Invalid train manifest[{idx}]: {errs[0]}")

    for idx, manifest in enumerate(test_manifests):
        errs = validate_training_chunk_manifest(manifest)
        if errs:
            raise ValueError(f"Invalid test manifest[{idx}]: {errs[0]}")

    if has_train_test_overlap(train_manifests, test_manifests):
        raise ValueError("Training and held-out test sets share a matchId or contributorId")


def qualify_offline_candidate(
    baseline: ReplayCounts,
    candidate: ReplayCounts,
    scored_frames: int,
    mismatches: int = 0,
) -> dict[str, Any]:
    passed = (
        mismatches == 0
        and scored_frames > 0
        and baseline.rollbacks > 0
        and candidate.rollbacks * 5 <= baseline.rollbacks * 4
        and work_within_budget(baseline, candidate, scored_frames)
    )
    return {
        "qualified_offline": passed,
        "policy_version": POLICY_VERSION,
        "scored_frames": scored_frames,
        "mismatches": mismatches,
        "baseline": asdict(baseline),
        "candidate": asdict(candidate),
    }
