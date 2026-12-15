"""Offline neural input predictor evaluation gate (v2 standalone in tools/training/).

Zero runtime dependencies on frozen `server/`. Enforces:
1. Strict disjoint match IDs and contributor IDs between train and held-out test sets.
2. Schema contract validation against `tools/training/schemas/training-chunk-manifest.schema.json`.
3. Non-negative integer replay metrics (fail closed on corrupt measurements).
4. Per-game qualification checks across all supported games (positive frames, no rollback
   regression, bounded replay work, zero mismatches) BEFORE applying the aggregate >= 20%
   rollback reduction threshold.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from tools.training.validate_schemas import validate_training_chunk_manifest

POLICY_VERSION = 2
REQUIRED_GAMES: tuple[str, ...] = ("ssb64", "smash-remix")


def _require_non_negative_int(name: str, value: int) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a non-negative integer, got {value!r}")


@dataclass(frozen=True)
class ReplayCounts:
    rollbacks: int
    replay_steps: int
    deep_rollbacks: int
    maximum_depth: int
    failed: int = 0
    extra_replay_steps: int = 0

    def __post_init__(self) -> None:
        _require_non_negative_int("rollbacks", self.rollbacks)
        _require_non_negative_int("replay_steps", self.replay_steps)
        _require_non_negative_int("deep_rollbacks", self.deep_rollbacks)
        _require_non_negative_int("maximum_depth", self.maximum_depth)
        _require_non_negative_int("failed", self.failed)
        _require_non_negative_int("extra_replay_steps", self.extra_replay_steps)


@dataclass(frozen=True)
class GameEvaluationMetrics:
    baseline: ReplayCounts
    candidate: ReplayCounts
    scored_frames: int
    mismatches: int = 0

    def __post_init__(self) -> None:
        _require_non_negative_int("scored_frames", self.scored_frames)
        _require_non_negative_int("mismatches", self.mismatches)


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
    _require_non_negative_int("scored_frames", scored_frames)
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
    per_game: dict[str, GameEvaluationMetrics],
    *,
    required_games: tuple[str, ...] = REQUIRED_GAMES,
    mutant_skip_per_game_guard: bool = False,
) -> dict[str, Any]:
    """Evaluate per-game and aggregate qualification gates.

    `mutant_skip_per_game_guard` is a K4 negative-control test hook ONLY; when enabled it
    deliberately bypasses per-game regression checks so tests prove the gate fails red.
    """
    missing_games = [g for g in required_games if g not in per_game]
    baseline_total = sum(m.baseline.rollbacks for m in per_game.values())
    total_mismatches = sum(m.mismatches for m in per_game.values())
    candidate_total = sum(m.candidate.rollbacks for m in per_game.values()) if total_mismatches == 0 else None

    per_game_ok = (
        len(missing_games) == 0
        and all(
            per_game[game].scored_frames > 0
            and per_game[game].mismatches == 0
            and per_game[game].candidate.rollbacks <= per_game[game].baseline.rollbacks
            and work_within_budget(
                per_game[game].baseline,
                per_game[game].candidate,
                per_game[game].scored_frames,
            )
            for game in required_games
        )
    )

    aggregate_ok = (
        baseline_total > 0
        and candidate_total is not None
        and candidate_total * 5 <= baseline_total * 4
    )
    passed = aggregate_ok and (True if mutant_skip_per_game_guard else per_game_ok)

    return {
        "qualified_offline": passed,
        "per_game_ok": per_game_ok,
        "policy_version": POLICY_VERSION,
        "baseline_rollbacks": baseline_total,
        "candidate_rollbacks": candidate_total,
        "total_mismatches": total_mismatches,
        "missing_games": missing_games,
        "games": {
            game: {
                "frames": metrics.scored_frames,
                "mismatches": metrics.mismatches,
                "baseline": asdict(metrics.baseline),
                "candidate": None if metrics.mismatches > 0 else asdict(metrics.candidate),
            }
            for game, metrics in per_game.items()
        },
    }
