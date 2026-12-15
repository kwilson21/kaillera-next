"""Per-game C11 rollback qualification and verification gates for `tools/training/train_predictor.py`."""

from __future__ import annotations

from typing import Any

from tools.training.dataset import JoinedReplayMatch, N64Input, ProdProfile
from tools.training.evaluate import qualify_offline_candidate
from tools.training.native_replay import NativeReplayV2, evaluate_joined_matches

SSB64_ROM_SHA = "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d"
REMIX_ROM_SHA = "7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403"


def build_synthetic_eval_matches(profile: ProdProfile) -> list[JoinedReplayMatch]:
    """Build deterministic two-game (`ssb64`, `smash-remix`) schedules for `--verify-only` smoke checks."""
    specs = (
        ("synth-ssb64", "ssb64", SSB64_ROM_SHA, 0),
        ("synth-remix", "smash-remix", REMIX_ROM_SHA, 2),
    )
    matches: list[JoinedReplayMatch] = []
    for match_id, game_id, rom_sha, offset in specs:
        frames: list[tuple[N64Input, ...]] = []
        arrives: list[tuple[int, ...]] = []
        for f in range(180):
            p0 = N64Input(1 if (f // 6) % 2 else 0, 60 if f % 8 < 4 else 0, 0, 0, 0)
            p1 = N64Input(2 if (f + offset) % 7 == 0 else 0, 0, 0, 0, 0)
            frames.append((p0, p1))
            arrives.append((f, f + 1 if profile.button_change_rate >= 0 else f))
        matches.append(
            JoinedReplayMatch(
                match_id=match_id,
                attempt_id=0,
                game_id=game_id,
                rom_sha256=rom_sha,
                contributor_ids=(f"synth-{game_id}-0", f"synth-{game_id}-1"),
                delay=2,
                player_count=2,
                receiver_slot=0,
                frames=tuple(frames),
                arrive_frames=tuple(arrives),
                records=(),
            )
        )
    return matches


def _run_native_game_eval(
    weights: list[int], matches: list[JoinedReplayMatch]
) -> tuple[dict[str, Any], list[str]]:
    with NativeReplayV2() as native:
        if not native.default_on():
            return {}, ["core/kn_neural_predictor.c must default ON (KN_NEURAL_PREDICTOR_DEFAULT_ON == 1)"]
        per_game = evaluate_joined_matches(native, matches, weights=weights)
    qual = qualify_offline_candidate(per_game)
    reasons: list[str] = []
    if qual["missing_games"]:
        reasons.append(f"Offline qualification missing required games: {', '.join(qual['missing_games'])}")
    if qual["total_mismatches"] != 0:
        reasons.append(f"Offline native replay had {qual['total_mismatches']} determinism mismatch(es)")
    if not qual.get("per_game_ok", False):
        reasons.append("Offline qualification regressed per-game rollback/work budget")
    return qual, reasons


def verify_smoke_replay(weights: list[int], *, profile: ProdProfile) -> tuple[bool, dict[str, Any], list[str]]:
    """Run synthetic `--verify-only` two-game native determinism & non-regression smoke checks."""
    qual, reasons = _run_native_game_eval(weights, build_synthetic_eval_matches(profile))
    return len(reasons) == 0, qual, reasons


def qualify_for_publication(
    weights: list[int], *, heldout_matches: list[JoinedReplayMatch]
) -> tuple[bool, dict[str, Any], list[str]]:
    """Enforce full C11 `qualify_offline_candidate` (>=20% reduction across both games) before publishing."""
    if not heldout_matches:
        return False, {}, ["Held-out replay matches are required for offline publication qualification"]
    qual, reasons = _run_native_game_eval(weights, heldout_matches)
    if not reasons and not qual.get("qualified_offline", False):
        reasons.append(
            f"Offline qualification failed >=20% aggregate gate: "
            f"{qual['baseline_rollbacks']} -> {qual['candidate_rollbacks']}"
        )
    return len(reasons) == 0, qual, reasons
