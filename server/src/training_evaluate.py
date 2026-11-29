"""Fit a compact policy and compare it with the current C predictor."""

from __future__ import annotations

import hashlib
from dataclasses import asdict

from src.training_dataset import TrainingDataset
from src.training_manifest import GAMES, Manifest, ManifestMatch, load_manifest_match
from src.training_native import Counts, NativeReplay, ReplayMismatch, evaluate_policy, fit_window, verify_baseline

POLICY_VERSION = 1
_EMPTY = Counts(0, 0, 0, 0)


def _overlaps(manifest: Manifest) -> bool:
    train_ids = {match.id for match in manifest.train}
    test_ids = {match.id for match in manifest.test}
    train_players = {player for match in manifest.train for player in match.contributors}
    test_players = {player for match in manifest.test for player in match.contributors}
    return not train_ids.isdisjoint(test_ids) or not train_players.isdisjoint(test_players)


def _work_within_budget(baseline: Counts, candidate: Counts, frames: int) -> bool:
    return (
        candidate.failed <= baseline.failed
        and candidate.deep_rollbacks <= baseline.deep_rollbacks
        and candidate.maximum_depth <= baseline.maximum_depth + 1
        and candidate.replay_steps <= baseline.replay_steps + max(1, baseline.replay_steps // 50)
        and candidate.extra_replay_steps <= frames // 100
    )


async def evaluate_manifest(dataset: TrainingDataset, native: NativeReplay, manifest: Manifest) -> dict:
    if not manifest.train or not manifest.test or _overlaps(manifest):
        raise ValueError("Training and evaluation must use separate matches and contributors")

    async def load(expected: ManifestMatch):
        match = await load_manifest_match(dataset, expected)
        if match is None:
            raise RuntimeError("A pinned input-training match changed or became ineligible")
        return match

    native.begin_fit()
    for expected in manifest.train:
        match = await load(expected)
        for window in match.windows:
            fit_window(native, window)
    policy = native.fitted_policy()

    baselines = dict.fromkeys(GAMES, _EMPTY)
    candidates = dict.fromkeys(GAMES, _EMPTY)
    frames = dict.fromkeys(GAMES, 0)
    mismatches = dict.fromkeys(GAMES, 0)
    for expected in manifest.test:
        match = await load(expected)
        for window in match.windows:
            baselines[match.game] += verify_baseline(native, window)
            try:
                candidates[match.game] += evaluate_policy(native, window, policy)
            except ReplayMismatch:
                mismatches[match.game] += 1
            frames[match.game] += window.scored_frames

    baseline_total = sum(record.rollbacks for record in baselines.values())
    candidate_total = sum(record.rollbacks for record in candidates.values()) if not any(mismatches.values()) else None
    passed = (
        baseline_total > 0
        and candidate_total is not None
        and candidate_total * 5 <= baseline_total * 4
        and all(
            frames[game] > 0
            and candidates[game].rollbacks <= baselines[game].rollbacks
            and _work_within_budget(baselines[game], candidates[game], frames[game])
            for game in GAMES
        )
    )
    report = {
        "qualified_offline": passed,
        "policy_version": POLICY_VERSION,
        "baseline_rollbacks": baseline_total,
        "candidate_rollbacks": candidate_total,
        "games": {
            game: {
                "frames": frames[game],
                "baseline": asdict(baselines[game]),
                "candidate": None if mismatches[game] else asdict(candidates[game]),
                "incomplete_candidate_windows": mismatches[game],
            }
            for game in GAMES
        },
    }
    if passed:
        report["policy"] = {"sha256": hashlib.sha256(policy).hexdigest(), "table_hex": policy.hex()}
    return report
