"""Champion-vs-Challenger paired statistical promotion gate and closed-loop adaptive feedback.

Pure Python stdlib + v2 `tools.training` modules (zero `server/`, `src/`, or external deps).
Evaluates both Champion and Challenger weights on identical held-out matches via `NativeReplayV2`
(common random numbers), enforces paired cluster-bootstrap superiority, anytime-valid e-value,
adversarial/per-game non-inferiority, and CVaR tail-risk guards, and updates persistent Group-DRO
and hyperparameter priors on rejection so weekly runs self-correct automatically.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import random
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from tools.training.dataset import JoinedReplayMatch, N64Input
from tools.training.native_replay import NativeReplayV2
from tools.training.train_qualification import REMIX_ROM_SHA, SSB64_ROM_SHA

NEURAL_WORDS = 692
NEURAL_BYTES = NEURAL_WORDS * 4
VALID_DECISIONS = ("PROMOTE_CHALLENGER", "KEEP_CHAMPION", "CODE_FAILURE")


@dataclass(frozen=True)
class MatchPairDelta:
    """Paired Champion-vs-Challenger C11 replay metrics for a single match."""

    match_id: str
    game_id: str
    is_adversarial: bool
    champ_rollbacks: int
    chall_rollbacks: int
    champ_steps: int
    chall_steps: int
    scored_frames: int
    mismatches: int


@dataclass(frozen=True)
class AdaptiveSweepState:
    """Persistent closed-loop hyperparameter and Group-DRO priors across weekly refresh runs."""

    version: int = 1
    last_decision: str = "INIT"
    consecutive_rejections: int = 0
    last_dataset_matches: int = 0
    min_wrong_alpha: float = 3.0
    max_rl_bias_shift: int = 64
    min_l2_reg: float = 1e-4
    seed_offset: int = 0
    game_weights: dict[str, float] = field(default_factory=lambda: {"ssb64": 1.0, "smash-remix": 1.0})
    last_failure_modes: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "last_decision": self.last_decision,
            "consecutive_rejections": self.consecutive_rejections,
            "last_dataset_matches": self.last_dataset_matches,
            "min_wrong_alpha": self.min_wrong_alpha,
            "max_rl_bias_shift": self.max_rl_bias_shift,
            "min_l2_reg": self.min_l2_reg,
            "seed_offset": self.seed_offset,
            "game_weights": dict(sorted(self.game_weights.items())),
            "last_failure_modes": list(self.last_failure_modes),
        }


@dataclass(frozen=True)
class ChampionComparisonReport:
    """Outcome of a paired Champion-vs-Challenger evaluation."""

    decision: str
    failure_modes: tuple[str, ...]
    primary_rb_improvement: float
    primary_rb_ci_low: float
    primary_step_improvement: float
    primary_step_ci_low: float
    adv_step_delta: float
    adv_step_ci_high: float
    cvar90_step_delta: float
    e_value: float
    per_game: dict[str, dict[str, float]]
    match_count: int
    champion_sha256: str
    challenger_sha256: str
    reasons: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "failure_modes": list(self.failure_modes),
            "primary_rb_improvement": round(self.primary_rb_improvement, 6),
            "primary_rb_ci_low": round(self.primary_rb_ci_low, 6),
            "primary_step_improvement": round(self.primary_step_improvement, 6),
            "primary_step_ci_low": round(self.primary_step_ci_low, 6),
            "adv_step_delta": round(self.adv_step_delta, 6),
            "adv_step_ci_high": round(self.adv_step_ci_high, 6),
            "cvar90_step_delta": round(self.cvar90_step_delta, 6),
            "e_value": round(self.e_value, 4),
            "per_game": self.per_game,
            "match_count": self.match_count,
            "champion_sha256": self.champion_sha256,
            "challenger_sha256": self.challenger_sha256,
            "reasons": list(self.reasons),
        }

    def format_markdown_summary(self) -> str:
        lines = [
            f"### Champion vs Challenger: `{self.decision}`",
            f"- Champion SHA-256: `{self.champion_sha256[:16]}...` | Challenger SHA-256: `{self.challenger_sha256[:16]}...`",
            f"- Paired matches (non-adversarial): **{self.match_count}**",
            f"- Rollback reduction vs Champion: **{self.primary_rb_improvement:+.2%}** (LCB: `{self.primary_rb_ci_low:+.2%}`)",
            f"- Replay-step reduction vs Champion: **{self.primary_step_improvement:+.2%}** (LCB: `{self.primary_step_ci_low:+.2%}`)",
            f"- Anytime-valid e-value: **{self.e_value:.2f}**",
            f"- Adversarial step delta: **{self.adv_step_delta:+.2%}** (UCB: `{self.adv_step_ci_high:+.2%}`)",
            f"- Tail risk (CVaR90 step delta): **{self.cvar90_step_delta:+.2%}**",
        ]
        if self.per_game:
            lines.append("- Per-game deltas (negative = Challenger wins):")
            for game, stats in sorted(self.per_game.items()):
                lines.append(
                    f"  - `{game}`: rollbacks `{stats['rb_delta']:+.2%}`, steps `{stats['step_delta']:+.2%}`"
                )
        if self.failure_modes:
            lines.append(f"- Failure modes: `{', '.join(self.failure_modes)}`")
        for r in self.reasons:
            lines.append(f"- Note: {r}")
        return "\n".join(lines)


def _finite_float(raw: Any, name: str, lo: float, hi: float) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"{name} must be numeric")
    val = float(raw)
    if not math.isfinite(val) or val < lo or val > hi:
        raise ValueError(f"{name}={val} outside [{lo}, {hi}]")
    return val


def load_adaptive_state(path: Path) -> AdaptiveSweepState:
    """Load and validate persistent adaptive sweep priors; return defaults if absent."""
    if not path.exists():
        return AdaptiveSweepState()
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("version") != 1:
        raise ValueError(f"Invalid adaptive state schema in {path}")
    raw_weights = data.get("game_weights", {})
    if not isinstance(raw_weights, dict) or not raw_weights:
        raise ValueError("game_weights must be a non-empty object")
    game_weights = {str(k): _finite_float(v, f"game_weights[{k}]", 0.5, 4.0) for k, v in raw_weights.items()}
    raw_modes = data.get("last_failure_modes", [])
    if not isinstance(raw_modes, list) or not all(isinstance(m, str) for m in raw_modes):
        raise ValueError("last_failure_modes must be a list of strings")
    return AdaptiveSweepState(
        version=1,
        last_decision=str(data.get("last_decision", "INIT")),
        consecutive_rejections=max(0, int(data.get("consecutive_rejections", 0))),
        last_dataset_matches=max(0, int(data.get("last_dataset_matches", 0))),
        min_wrong_alpha=_finite_float(data.get("min_wrong_alpha", 3.0), "min_wrong_alpha", 1.0, 12.0),
        max_rl_bias_shift=max(0, min(128, int(data.get("max_rl_bias_shift", 64)))),
        min_l2_reg=_finite_float(data.get("min_l2_reg", 1e-4), "min_l2_reg", 0.0, 1e-2),
        seed_offset=int(data.get("seed_offset", 0)) % 10_000,
        game_weights=game_weights,
        last_failure_modes=tuple(raw_modes),
    )


def _format_oxfmt_json(data: dict[str, Any], *, print_width: int = 120) -> str:
    """Serialize flat JSON dicts with oxfmt-compatible short-array packing."""
    lines = ["{"]
    items = list(data.items())
    for idx, (key, value) in enumerate(items):
        comma = "," if idx < len(items) - 1 else ""
        key_json = json.dumps(key)
        if isinstance(value, list):
            inline = f"  {key_json}: {json.dumps(value)}{comma}"
            if len(inline) <= print_width:
                lines.append(inline)
            else:
                lines.append(f"  {key_json}: [")
                for e_idx, elem in enumerate(value):
                    e_comma = "," if e_idx < len(value) - 1 else ""
                    lines.append(f"    {json.dumps(elem)}{e_comma}")
                lines.append(f"  ]{comma}")
        elif isinstance(value, dict):
            if not value:
                lines.append(f"  {key_json}: {{}}{comma}")
            else:
                lines.append(f"  {key_json}: {{")
                n_items = list(value.items())
                for n_idx, (nk, nv) in enumerate(n_items):
                    n_comma = "," if n_idx < len(n_items) - 1 else ""
                    lines.append(f"    {json.dumps(nk)}: {json.dumps(nv)}{n_comma}")
                lines.append(f"  }}{comma}")
        else:
            lines.append(f"  {key_json}: {json.dumps(value)}{comma}")
    lines.append("}")
    return "\n".join(lines) + "\n"


def save_adaptive_state(path: Path, state: AdaptiveSweepState) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(_format_oxfmt_json(state.to_dict()), encoding="utf-8")


def decode_weights_from_artifact(artifact: dict[str, Any]) -> tuple[list[int], str]:
    """Decode and SHA-256 verify 692 little-endian int32 weights from a committed model JSON."""
    raw = base64.b64decode(artifact["model_b64"], validate=True)
    if len(raw) != NEURAL_BYTES:
        raise ValueError(f"Expected {NEURAL_BYTES} decoded bytes, got {len(raw)}")
    actual_sha = hashlib.sha256(raw).hexdigest()
    expected_sha = str(artifact.get("sha256", ""))
    if expected_sha and actual_sha != expected_sha:
        raise ValueError(f"Model SHA-256 mismatch: expected {expected_sha}, got {actual_sha}")
    return list(struct.unpack(f"<{NEURAL_WORDS}i", raw)), actual_sha


def _rel_improvement(pairs: list[MatchPairDelta], field_champ: str, field_chall: str) -> float:
    champ_sum = sum(getattr(p, field_champ) for p in pairs)
    chall_sum = sum(getattr(p, field_chall) for p in pairs)
    if champ_sum <= 0:
        return 0.0 if chall_sum <= 0 else -1.0
    return (champ_sum - chall_sum) / champ_sum


def _rel_delta(pairs: list[MatchPairDelta], field_champ: str, field_chall: str) -> float:
    return -_rel_improvement(pairs, field_champ, field_chall)


def paired_cluster_bootstrap_ci(
    pairs: list[MatchPairDelta],
    metric_fn: Callable[[list[MatchPairDelta]], float],
    *,
    alpha: float = 0.05,
    n_boot: int = 2000,
    seed: int = 0xC4A391,
) -> tuple[float, float]:
    """Deterministic match-level cluster bootstrap returning (lower, upper) one-sided quantiles."""
    if not pairs:
        return (0.0, 0.0)
    m = len(pairs)
    if m == 1:
        val = metric_fn(pairs)
        return (val, val)
    rng = random.Random(seed)
    samples = [metric_fn([pairs[rng.randrange(m)] for _ in range(m)]) for _ in range(n_boot)]
    samples.sort()
    lo_idx = max(0, min(n_boot - 1, math.floor(alpha * n_boot)))
    hi_idx = max(0, min(n_boot - 1, math.ceil((1.0 - alpha) * n_boot) - 1))
    return (samples[lo_idx], samples[hi_idx])


def compute_paired_e_value(
    deltas: list[float],
    *,
    min_effect: float = 0.005,
    tau: float | None = None,
) -> float:
    """One-sided normal-mixture anytime-valid e-value testing mean(deltas) > min_effect."""
    m = len(deltas)
    if m < 2:
        return 1.0
    z = [d - min_effect for d in deltas]
    mean_z = sum(z) / m
    if mean_z <= 0.0:
        return 1.0
    var_emp = sum((v - mean_z) ** 2 for v in z) / (m - 1)
    inflated_var = var_emp * ((m + 1) / max(1, m - 1))
    sigma_floor = 0.01
    sigma2 = max(inflated_var, sigma_floor * sigma_floor)
    mix_tau = max(tau if tau is not None and math.isfinite(tau) and tau > 0 else 0.02, sigma_floor)
    tau2 = mix_tau * mix_tau
    denom = m * tau2 + sigma2
    prefactor = math.sqrt(sigma2 / denom)
    exponent = min(700.0, (m * m * tau2 * mean_z * mean_z) / (2.0 * sigma2 * denom))
    return prefactor * math.exp(exponent)


def compute_cvar_tail_delta(pairs: list[MatchPairDelta], *, tail_fraction: float = 0.10) -> float:
    """Mean of the worst ceil(tail_fraction * M) per-match relative replay-step deltas."""
    if not pairs:
        return 0.0
    deltas = sorted(((p.chall_steps - p.champ_steps) / max(1, p.champ_steps) for p in pairs), reverse=True)
    k = max(1, math.ceil(tail_fraction * len(deltas)))
    return sum(deltas[:k]) / k


def decide_champion_promotion(
    pairs: list[MatchPairDelta],
    *,
    champion_sha256: str,
    challenger_sha256: str,
    min_effect: float = 0.005,
    alpha: float = 0.05,
    adv_epsilon: float = 0.002,
    game_epsilon: float = 0.002,
    cvar_epsilon: float = 0.05,
    min_e_value: float = 20.0,
    mutant_skip_bootstrap: bool = False,
    mutant_skip_cvar: bool = False,
    mutant_skip_per_game: bool = False,
    mutant_skip_adversarial: bool = False,
) -> ChampionComparisonReport:
    """Three-tier paired Champion-vs-Challenger promotion decision gate."""
    non_adv = [p for p in pairs if not p.is_adversarial]
    adv = [p for p in pairs if p.is_adversarial]
    mismatches = sum(p.mismatches for p in pairs)
    rb_imp = _rel_improvement(non_adv, "champ_rollbacks", "chall_rollbacks")
    step_imp = _rel_improvement(non_adv, "champ_steps", "chall_steps")
    adv_delta = _rel_delta(adv, "champ_steps", "chall_steps")
    cvar_delta = compute_cvar_tail_delta(non_adv, tail_fraction=0.10)
    per_game: dict[str, dict[str, float]] = {}
    for game_id in sorted({p.game_id for p in non_adv}):
        g_pairs = [p for p in non_adv if p.game_id == game_id]
        per_game[game_id] = {
            "rb_delta": round(_rel_delta(g_pairs, "champ_rollbacks", "chall_rollbacks"), 6),
            "step_delta": round(_rel_delta(g_pairs, "champ_steps", "chall_steps"), 6),
        }

    def _mk(decision: str, modes: list[str], reasons: list[str], rb_lo: float, st_lo: float, adv_hi: float, ev: float) -> ChampionComparisonReport:
        return ChampionComparisonReport(
            decision=decision, failure_modes=tuple(modes), primary_rb_improvement=rb_imp, primary_rb_ci_low=rb_lo,
            primary_step_improvement=step_imp, primary_step_ci_low=st_lo, adv_step_delta=adv_delta, adv_step_ci_high=adv_hi,
            cvar90_step_delta=cvar_delta, e_value=ev, per_game=per_game, match_count=len(non_adv),
            champion_sha256=champion_sha256, challenger_sha256=challenger_sha256, reasons=tuple(reasons),
        )

    if mismatches > 0:
        return _mk("CODE_FAILURE", ["DETERMINISM_MISMATCH"], [f"Native replay had {mismatches} determinism mismatch(es)"], 0.0, 0.0, 0.0, 1.0)
    if champion_sha256 == challenger_sha256:
        return _mk("KEEP_CHAMPION", ["IDENTICAL_WEIGHTS"], ["Challenger weights match committed Champion SHA-256"], 0.0, 0.0, adv_delta, 1.0)
    if not non_adv:
        return _mk("CODE_FAILURE", ["DATA_INSUFFICIENT"], ["No non-adversarial held-out matches available"], 0.0, 0.0, adv_delta, 1.0)

    alpha_adj = alpha / 2.0
    rb_lo, _ = paired_cluster_bootstrap_ci(non_adv, lambda ps: _rel_improvement(ps, "champ_rollbacks", "chall_rollbacks"), alpha=alpha_adj, seed=0x11A1)
    st_lo, _ = paired_cluster_bootstrap_ci(non_adv, lambda ps: _rel_improvement(ps, "champ_steps", "chall_steps"), alpha=alpha_adj, seed=0x22B2)
    _, adv_hi = paired_cluster_bootstrap_ci(adv, lambda ps: _rel_delta(ps, "champ_steps", "chall_steps"), alpha=alpha, seed=0x33C3)
    per_match_rb_imp = [(p.champ_rollbacks - p.chall_rollbacks) / max(1, p.champ_rollbacks) for p in non_adv]
    per_match_st_imp = [(p.champ_steps - p.chall_steps) / max(1, p.champ_steps) for p in non_adv]
    e_val = max(compute_paired_e_value(per_match_rb_imp, min_effect=min_effect), compute_paired_e_value(per_match_st_imp, min_effect=min_effect))

    modes: list[str] = []
    reasons: list[str] = []
    if not mutant_skip_bootstrap:
        sup_ok = max(rb_lo, st_lo) >= min_effect and rb_imp >= -0.002 and step_imp >= -0.002
        if not sup_ok or (len(non_adv) >= 6 and e_val < min_e_value):
            modes.append("NO_IMPROVEMENT")
            reasons.append(f"Insufficient paired gain over Champion (rb_lcb={rb_lo:+.2%}, step_lcb={st_lo:+.2%}, e={e_val:.2f}, min_effect={min_effect:.2%})")
    if not mutant_skip_adversarial and adv and (adv_delta > adv_epsilon or adv_hi > adv_epsilon):
        modes.append("ADVERSARIAL_REGRESSION")
        reasons.append(f"Adversarial step delta {adv_delta:+.2%} (UCB {adv_hi:+.2%}) exceeded +{adv_epsilon:.2%}")
    if not mutant_skip_per_game:
        for game_id, stats in sorted(per_game.items()):
            if stats["rb_delta"] > game_epsilon or stats["step_delta"] > game_epsilon:
                modes.append("PER_GAME_REGRESSION")
                reasons.append(f"Game '{game_id}' regressed (rb={stats['rb_delta']:+.2%}, step={stats['step_delta']:+.2%}) > +{game_epsilon:.2%}")
                break
    if not mutant_skip_cvar and cvar_delta > cvar_epsilon:
        modes.append("CVAR_TAIL_SPIKE")
        reasons.append(f"Tail CVaR90 step delta {cvar_delta:+.2%} exceeded +{cvar_epsilon:.2%}")

    decision = "PROMOTE_CHALLENGER" if not modes else "KEEP_CHAMPION"
    if not reasons:
        reasons.append("Challenger strictly beat Champion across all paired bootstrap, e-value, per-game, adversarial, and tail guards")
    return _mk(decision, modes, reasons, rb_lo, st_lo, adv_hi, e_val)


def build_champion_eval_suite(heldout_matches: list[JoinedReplayMatch] | None = None) -> tuple[list[JoinedReplayMatch], list[JoinedReplayMatch]]:
    """Build paired non-adversarial and adversarial stress match suites for `NativeReplayV2`."""
    game_specs = (("ssb64", SSB64_ROM_SHA), ("smash-remix", REMIX_ROM_SHA))
    non_adv = list(heldout_matches) if heldout_matches else []
    if not non_adv:
        for g_idx, (game_id, rom_sha) in enumerate(game_specs):
            for k in range(6):
                rng = random.Random(0x51A5 + g_idx * 100 + k)
                frames: list[tuple[N64Input, ...]] = []
                arrives: list[tuple[int, ...]] = []
                lx = ly = btn = hold = 0
                prev_arr = 0
                for f in range(240):
                    if hold <= 0:
                        if (k % 3) == 0:  # ramps
                            vx, vy = rng.choice((-8, -4, 4, 8)), rng.choice((-6, 0, 6))
                            lx = max(-80, min(80, lx + vx))
                            ly = max(-80, min(80, ly + vy))
                            hold = rng.randint(4, 10)
                        elif (k % 3) == 1:  # taps & snaps
                            btn = rng.choice((0, 1, 2, 4))
                            lx = rng.choice((-80, 0, 80))
                            ly = rng.choice((-60, 0, 60))
                            hold = rng.randint(1, 3)
                        else:  # held moves
                            btn = rng.choice((0, 1, 8))
                            lx, ly = rng.choice((-70, 0, 70)), 0
                            hold = rng.randint(8, 16)
                    hold -= 1
                    arr = max(prev_arr, f - 2 + rng.randint(1, 4))
                    prev_arr = arr
                    p1 = N64Input(btn, lx, ly, 0, 0)
                    frames.append((N64Input(0, 0, 0, 0, 0), p1))
                    arrives.append((max(0, f - 2), arr))
                non_adv.append(JoinedReplayMatch(f"synth-{game_id}-{k}", 0, game_id, rom_sha, (f"c-{k}-0", f"c-{k}-1"), 2, 2, 0, tuple(frames), tuple(arrives), ()))

    adv_matches: list[JoinedReplayMatch] = []
    for g_idx, (game_id, rom_sha) in enumerate(game_specs):
        for k in range(2):
            rng = random.Random(0xBAD5 + g_idx * 100 + k)
            frames = []
            arrives = []
            prev_arr = 0
            for f in range(180):
                p1 = N64Input(rng.choice((0, 1, 2, 16)), rng.randint(-80, 80), rng.randint(-80, 80), 0, 0)
                arr = max(prev_arr, f - 2 + rng.randint(1, 4))
                prev_arr = arr
                frames.append((N64Input(0, 0, 0, 0, 0), p1))
                arrives.append((max(0, f - 2), arr))
            adv_matches.append(JoinedReplayMatch(f"adv-{game_id}-{k}", 0, game_id, rom_sha, (f"a-{k}-0", f"a-{k}-1"), 2, 2, 0, tuple(frames), tuple(arrives), ()))
    return non_adv, adv_matches


def evaluate_champion_vs_challenger(
    champion_weights: list[int],
    challenger_weights: list[int],
    *,
    champion_sha256: str,
    challenger_sha256: str,
    heldout_matches: list[JoinedReplayMatch] | None = None,
) -> ChampionComparisonReport:
    """Execute paired Champion-vs-Challenger C11 rollback replays and decide promotion."""
    non_adv, adv_matches = build_champion_eval_suite(heldout_matches)
    pairs: list[MatchPairDelta] = []
    with NativeReplayV2() as native:
        for is_adv, suite in ((False, non_adv), (True, adv_matches)):
            for m in suite:
                champ = native.run_schedule(m.frames, m.arrive_frames, delay=m.delay, num_players=m.player_count, local_slot=m.receiver_slot, rom_sha256=m.rom_sha256, neural_enabled=True, weights=champion_weights)
                chall = native.run_schedule(m.frames, m.arrive_frames, delay=m.delay, num_players=m.player_count, local_slot=m.receiver_slot, rom_sha256=m.rom_sha256, neural_enabled=True, weights=challenger_weights)
                pairs.append(MatchPairDelta(m.match_id, m.game_id, is_adv, champ.counts.rollbacks, chall.counts.rollbacks, champ.counts.replay_steps, chall.counts.replay_steps, max(0, len(m.frames) - m.delay), champ.mismatches + chall.mismatches))
    return decide_champion_promotion(pairs, champion_sha256=champion_sha256, challenger_sha256=challenger_sha256)


def update_adaptive_state(prev: AdaptiveSweepState, report: ChampionComparisonReport, *, dataset_matches: int = 0) -> AdaptiveSweepState:
    """Closed-loop adaptation: relax priors on promotion, tighten/reweight via Group-DRO on rejection."""
    if report.decision == "CODE_FAILURE":
        return AdaptiveSweepState(**{**prev.to_dict(), "last_decision": "CODE_FAILURE", "game_weights": dict(prev.game_weights), "last_failure_modes": report.failure_modes})

    if report.decision == "PROMOTE_CHALLENGER":
        decayed = {g: round(1.0 + 0.5 * (w - 1.0), 4) for g, w in prev.game_weights.items()}
        return AdaptiveSweepState(
            version=1, last_decision="PROMOTE_CHALLENGER", consecutive_rejections=0, last_dataset_matches=dataset_matches,
            min_wrong_alpha=max(3.0, round(prev.min_wrong_alpha * 0.9, 3)),
            max_rl_bias_shift=min(64, prev.max_rl_bias_shift + 16),
            min_l2_reg=max(1e-4, round(prev.min_l2_reg * 0.5, 6)),
            seed_offset=prev.seed_offset, game_weights=decayed, last_failure_modes=(),
        )

    modes = set(report.failure_modes)
    min_wa = min(8.0, round(prev.min_wrong_alpha * 1.25, 3)) if "ADVERSARIAL_REGRESSION" in modes else prev.min_wrong_alpha
    max_shift = max(0, prev.max_rl_bias_shift - 16) if "ADVERSARIAL_REGRESSION" in modes else prev.max_rl_bias_shift
    min_l2 = min(1e-3, max(1e-4, prev.min_l2_reg * 2.0)) if "CVAR_TAIL_SPIKE" in modes else prev.min_l2_reg
    weights = dict(prev.game_weights)
    if "PER_GAME_REGRESSION" in modes:
        for game_id, stats in report.per_game.items():
            regret = max(0.0, stats.get("rb_delta", 0.0), stats.get("step_delta", 0.0))
            weights[game_id] = max(0.5, min(4.0, weights.get(game_id, 1.0) * math.exp(2.0 * regret)))
        mean_w = sum(weights.values()) / max(1, len(weights))
        weights = {g: round(max(0.5, min(4.0, w / max(1e-6, mean_w))), 4) for g, w in weights.items()}

    return AdaptiveSweepState(
        version=1, last_decision="KEEP_CHAMPION", consecutive_rejections=prev.consecutive_rejections + 1,
        last_dataset_matches=dataset_matches, min_wrong_alpha=min_wa, max_rl_bias_shift=max_shift,
        min_l2_reg=min_l2, seed_offset=(prev.seed_offset + 17) % 10_000, game_weights=weights, last_failure_modes=report.failure_modes,
    )
