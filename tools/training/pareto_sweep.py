"""Multi-fidelity constrained Pareto sweep (Successive Halving + epsilon-archive) for the v2 neural input predictor.

Strictly v2-only (zero server/, src/, pydantic, or sqlalchemy imports). Evaluates exact
quantized C11 `core/kn_neural_predictor.c` weights at every fidelity rung >= 1 and enforces
all promotion and determinism gates before selecting a winner.
"""

from __future__ import annotations

import math
import tempfile
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from tools.training.dataset import MAX_SYNTH_MATCHES, JoinedReplayMatch, ProdProfile, RealRecord
from tools.training.train_qualification import qualify_for_publication, verify_smoke_replay

_REF_POINT = (-1.0, -1.0, -1.0, -0.02)


@dataclass(frozen=True)
class PredictorConfig:
    """Hyperparameter & quantization configuration evaluated by the C11 trainer."""

    epochs: int
    lr: float
    wrong_alpha: float
    l2_reg: float
    s1: float = 1024.0
    s2: float = 32.0
    train_fraction: float = 1.0
    ste_epochs: int = 0
    rl_bias_shift: int = 0
    seed: int = 0x51A5464


@dataclass(frozen=True)
class ParetoCandidate:
    """Scored candidate on the 4-objective (rb_red, step_red, ramp_red, -adv_delta) frontier."""

    config: PredictorConfig
    rung: int
    heldout_rb_red: float
    heldout_step_red: float
    ramp_step_red: float
    adv_step_delta: float
    feasible: bool
    gate_reasons: tuple[str, ...]
    result: dict[str, Any]

    def objectives(self) -> tuple[float, float, float, float]:
        """Return maximization-oriented objective tuple."""
        return (self.heldout_rb_red, self.heldout_step_red, self.ramp_step_red, -self.adv_step_delta)


def extract_metrics(result: dict[str, Any]) -> tuple[float, float, float, float]:
    """Extract (heldout_rb_red, heldout_step_red, ramp_step_red, adv_step_delta) from trainer output."""
    ho = result["heldout"]
    ramps = result["ramps"]
    adv = result["adversarial"]
    rb_red = 1.0 - ho["full_rollbacks"] / max(1, ho["stock_rollbacks"])
    step_red = 1.0 - ho["full_steps"] / max(1, ho["stock_steps"])
    ramp_red = 1.0 - ramps["full_steps"] / max(1, ramps["stock_steps"])
    adv_base = adv.get("rl_steps", adv["stock_steps"])
    adv_delta = (adv["full_steps"] - adv_base) / max(1, adv_base)
    return rb_red, step_red, ramp_red, adv_delta


def _dominates(a: tuple[float, ...], b: tuple[float, ...], eps: float = 0.0) -> bool:
    """True when maximization vector `a` epsilon-dominates `b`."""
    all_ge = all(x + eps >= y for x, y in zip(a, b, strict=True))
    any_gt = any(x > y + eps for x, y in zip(a, b, strict=True))
    return all_ge and any_gt


def compute_dominated_hypervolume(candidate: ParetoCandidate, *, ignore_adversarial: bool = False) -> float:
    """Axis-aligned hypervolume proxy above the conservative floor reference point."""
    rb_red, step_red, ramp_red, neg_adv = candidate.objectives()
    vals = (
        max(0.0, rb_red - _REF_POINT[0]),
        max(0.0, step_red - _REF_POINT[1]),
        max(0.0, ramp_red - _REF_POINT[2]),
        max(0.0, neg_adv - _REF_POINT[3]),
    )
    return math.prod(vals[:3]) if ignore_adversarial else math.prod(vals)


class EpsilonParetoArchive:
    """Maintains a non-dominated epsilon-Pareto frontier, separating feasible and infeasible candidates."""

    def __init__(self, epsilon: float = 0.002) -> None:
        if epsilon < 0.0 or not math.isfinite(epsilon):
            raise ValueError("epsilon must be finite and non-negative")
        self.epsilon = epsilon
        self._feasible: list[ParetoCandidate] = []
        self._infeasible: list[ParetoCandidate] = []

    def add(self, candidate: ParetoCandidate) -> bool:
        """Insert candidate if not epsilon-dominated within its feasibility class."""
        bucket = self._feasible if candidate.feasible else self._infeasible
        obj = candidate.objectives()
        for existing in bucket:
            if _dominates(existing.objectives(), obj, eps=self.epsilon):
                return False
        kept = [existing for existing in bucket if not _dominates(obj, existing.objectives(), eps=0.0)]
        kept.append(candidate)
        if candidate.feasible:
            self._feasible = kept
        else:
            self._infeasible = kept
        return True

    def feasible_frontier(self, *, ignore_adversarial: bool = False) -> list[ParetoCandidate]:
        """Return feasible non-dominated candidates sorted by descending hypervolume."""
        return sorted(
            self._feasible,
            key=lambda c: compute_dominated_hypervolume(c, ignore_adversarial=ignore_adversarial),
            reverse=True,
        )

    def all_ranked(self) -> list[ParetoCandidate]:
        """Return feasible candidates first, followed by infeasible candidates, by hypervolume."""
        feas = sorted(self._feasible, key=compute_dominated_hypervolume, reverse=True)
        infeas = sorted(self._infeasible, key=compute_dominated_hypervolume, reverse=True)
        return [*feas, *infeas]


def default_rung0_grid() -> list[PredictorConfig]:
    """Build 18 diverse Rung-0 configurations spanning lr, wrong_alpha, l2_reg, s2, and seed."""
    grid = [
        (0.015, 2.5, 1e-4, 32.0, 0x51A5464),
        (0.015, 4.0, 1e-4, 32.0, 0x9E3779B9),
        (0.015, 6.0, 5e-4, 64.0, 0x243F6A88),
        (0.030, 2.5, 1e-4, 32.0, 0x51A5464),
        (0.030, 2.5, 5e-4, 64.0, 0x9E3779B9),
        (0.030, 4.0, 1e-4, 32.0, 0x51A5464),
        (0.030, 4.0, 1e-4, 64.0, 0x9E3779B9),
        (0.030, 4.0, 5e-4, 32.0, 0x243F6A88),
        (0.030, 6.0, 1e-4, 32.0, 0x51A5464),
        (0.030, 6.0, 5e-4, 64.0, 0x9E3779B9),
        (0.045, 2.5, 1e-4, 32.0, 0x243F6A88),
        (0.045, 4.0, 1e-4, 32.0, 0x51A5464),
        (0.045, 4.0, 5e-4, 32.0, 0x9E3779B9),
        (0.045, 4.0, 1e-4, 64.0, 0x243F6A88),
        (0.045, 6.0, 5e-4, 32.0, 0x51A5464),
        (0.022, 3.0, 2e-4, 32.0, 0x9E3779B9),
        (0.022, 4.5, 2e-4, 64.0, 0x243F6A88),
        (0.038, 3.5, 2e-4, 64.0, 0x51A5464),
    ]
    return [
        PredictorConfig(
            epochs=8,
            lr=lr,
            wrong_alpha=wa,
            l2_reg=l2,
            s1=1024.0,
            s2=s2,
            train_fraction=0.25,
            ste_epochs=0,
            rl_bias_shift=0,
            seed=seed,
        )
        for lr, wa, l2, s2, seed in grid
    ]


def _score_candidate(
    config: PredictorConfig,
    rung: int,
    result: dict[str, Any],
    gate_fn: Callable[[dict[str, Any]], tuple[bool, list[str]]],
    *,
    mutant_ignore_adversarial_gate: bool,
) -> ParetoCandidate:
    rb_red, step_red, ramp_red, adv_delta = extract_metrics(result)
    ok, reasons = gate_fn(result)
    if mutant_ignore_adversarial_gate and reasons:
        filtered = [r for r in reasons if "Adversarial" not in r]
        reasons = filtered
        ok = len(reasons) == 0
    return ParetoCandidate(
        config=config,
        rung=rung,
        heldout_rb_red=rb_red,
        heldout_step_red=step_red,
        ramp_step_red=ramp_red,
        adv_step_delta=adv_delta,
        feasible=ok,
        gate_reasons=tuple(reasons),
        result=result,
    )


def _rank_for_promotion(
    candidates: list[ParetoCandidate], *, ignore_adversarial_penalty: bool = False
) -> list[ParetoCandidate]:
    """Feasible-first ranking ordered by hypervolume proxy, with soft adversarial penalty."""
    def key(c: ParetoCandidate) -> tuple[int, float, float]:
        adv_penalty = 0.0 if ignore_adversarial_penalty else max(0.0, c.adv_step_delta - 0.02) * 10.0
        hv = compute_dominated_hypervolume(c, ignore_adversarial=ignore_adversarial_penalty)
        return (1 if c.feasible else 0, hv - adv_penalty, c.heldout_step_red)

    return sorted(candidates, key=key, reverse=True)


def run_multifidelity_pareto_sweep(
    profile: ProdProfile,
    *,
    eval_fn: Callable[[PredictorConfig], dict[str, Any]],
    gate_fn: Callable[[dict[str, Any]], tuple[bool, list[str]]],
    heldout_matches: list[JoinedReplayMatch] | None = None,
    verify_only: bool = False,
    rung0_configs: list[PredictorConfig] | None = None,
    rung1_top_k: int = 6,
    rung2_top_k: int = 3,
    bias_shifts: tuple[int, ...] = (-32, 0, 32, 64),
    mutant_ignore_adversarial_gate: bool = False,
) -> tuple[ParetoCandidate | None, dict[str, Any]]:
    """Run 3-rung Successive Halving + STE quantization polish + 1D RL-bias polish with an epsilon-Pareto archive."""
    archive = EpsilonParetoArchive(epsilon=0.002)
    configs0 = rung0_configs if rung0_configs is not None else default_rung0_grid()
    rung_stats: list[dict[str, Any]] = []

    # Rung 0: cheap screening across full hyperparameter grid
    rung0_scored = [
        _score_candidate(cfg, 0, eval_fn(cfg), gate_fn, mutant_ignore_adversarial_gate=mutant_ignore_adversarial_gate)
        for cfg in configs0
    ]
    for c in rung0_scored:
        archive.add(c)
    survivors1 = _rank_for_promotion(
        rung0_scored, ignore_adversarial_penalty=mutant_ignore_adversarial_gate
    )[: max(1, rung1_top_k)]
    rung_stats.append(
        {"rung": 0, "evaluated": len(rung0_scored), "feasible": sum(1 for c in rung0_scored if c.feasible)}
    )

    # Rung 1: mid-fidelity + initial STE quantization-aware fine-tuning
    rung1_scored: list[ParetoCandidate] = []
    for base in survivors1:
        cfg1 = PredictorConfig(
            epochs=max(base.config.epochs, 16),
            lr=base.config.lr,
            wrong_alpha=base.config.wrong_alpha,
            l2_reg=base.config.l2_reg,
            s1=base.config.s1,
            s2=base.config.s2,
            train_fraction=max(base.config.train_fraction, 0.60),
            ste_epochs=2,
            rl_bias_shift=0,
            seed=base.config.seed,
        )
        cand = _score_candidate(
            cfg1, 1, eval_fn(cfg1), gate_fn, mutant_ignore_adversarial_gate=mutant_ignore_adversarial_gate
        )
        rung1_scored.append(cand)
        archive.add(cand)
    survivors2 = _rank_for_promotion(
        rung1_scored, ignore_adversarial_penalty=mutant_ignore_adversarial_gate
    )[: max(1, rung2_top_k)]
    rung_stats.append(
        {"rung": 1, "evaluated": len(rung1_scored), "feasible": sum(1 for c in rung1_scored if c.feasible)}
    )

    # Rung 2: full 30-epoch STE fine-tuning + 1D discrete polish over RL_ACTION bias
    rung2_scored: list[ParetoCandidate] = []
    final_archive = EpsilonParetoArchive(epsilon=0.002)
    for base in survivors2:
        cfg2 = PredictorConfig(
            epochs=30,
            lr=base.config.lr,
            wrong_alpha=base.config.wrong_alpha,
            l2_reg=base.config.l2_reg,
            s1=base.config.s1,
            s2=base.config.s2,
            train_fraction=1.0,
            ste_epochs=5,
            rl_bias_shift=0,
            seed=base.config.seed,
        )
        base_res = eval_fn(cfg2)
        base_cand = _score_candidate(
            cfg2, 2, base_res, gate_fn, mutant_ignore_adversarial_gate=mutant_ignore_adversarial_gate
        )
        rung2_scored.append(base_cand)
        archive.add(base_cand)
        final_archive.add(base_cand)

        for shift in bias_shifts:
            if shift == 0:
                continue
            shifted_cfg = PredictorConfig(
                epochs=cfg2.epochs,
                lr=cfg2.lr,
                wrong_alpha=cfg2.wrong_alpha,
                l2_reg=cfg2.l2_reg,
                s1=cfg2.s1,
                s2=cfg2.s2,
                train_fraction=1.0,
                ste_epochs=cfg2.ste_epochs,
                rl_bias_shift=shift,
                seed=cfg2.seed,
            )
            shifted_cand = _score_candidate(
                shifted_cfg,
                2,
                eval_fn(shifted_cfg),
                gate_fn,
                mutant_ignore_adversarial_gate=mutant_ignore_adversarial_gate,
            )
            rung2_scored.append(shifted_cand)
            archive.add(shifted_cand)
            final_archive.add(shifted_cand)

    rung_stats.append(
        {"rung": 2, "evaluated": len(rung2_scored), "feasible": sum(1 for c in rung2_scored if c.feasible)}
    )

    # Full C11 NativeReplayV2 qualification on feasible Rung-2 finalists
    winner: ParetoCandidate | None = None
    winner_qual: dict[str, Any] = {}
    winner_reasons: list[str] = []
    matches = heldout_matches or []
    for cand in final_archive.feasible_frontier(ignore_adversarial=mutant_ignore_adversarial_gate):
        if verify_only and not matches:
            qual_ok, offline_qual, qual_reasons = verify_smoke_replay(cand.result["weights"], profile=profile)
        else:
            qual_ok, offline_qual, qual_reasons = qualify_for_publication(
                cand.result["weights"], heldout_matches=matches
            )
        if qual_ok:
            winner = cand
            winner_qual = offline_qual
            break
        winner_reasons = qual_reasons

    summary: dict[str, Any] = {
        "rungs": rung_stats,
        "archive_size": len(final_archive.feasible_frontier()),
        "total_evaluations": sum(r["evaluated"] for r in rung_stats),
        "winner_config": asdict(winner.config) if winner is not None else None,
        "winner_hypervolume": round(compute_dominated_hypervolume(winner), 6) if winner is not None else 0.0,
        "offline_qualification": winner_qual,
        "qualification_failure_reasons": winner_reasons,
    }
    return winner, summary


def sweep_with_compiled_trainer(
    profile: ProdProfile,
    *,
    compile_fn: Callable[[Path], Path],
    run_compiled_fn: Callable[..., dict[str, Any]],
    gate_fn: Callable[[dict[str, Any]], tuple[bool, list[str]]],
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    heldout_matches: list[JoinedReplayMatch] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
    verify_only: bool = False,
) -> tuple[ParetoCandidate | None, dict[str, Any]]:
    """Compile the C11 trainer once inside a TemporaryDirectory and execute the full 3-rung Pareto sweep."""
    with tempfile.TemporaryDirectory(prefix="kn_v2_pareto_sweep_") as tmp:
        tmp_path = Path(tmp)
        exe = compile_fn(tmp_path)

        def _eval(cfg: PredictorConfig) -> dict[str, Any]:
            return run_compiled_fn(
                exe,
                tmp_path,
                profile,
                real_train=real_train,
                real_test=real_test,
                synth_matches=synth_matches,
                real_weight=real_weight,
                epochs=cfg.epochs,
                lr=cfg.lr,
                wrong_alpha=cfg.wrong_alpha,
                l2_reg=cfg.l2_reg,
                s1=cfg.s1,
                s2=cfg.s2,
                train_fraction=cfg.train_fraction,
                ste_epochs=cfg.ste_epochs,
                rl_bias_shift=cfg.rl_bias_shift,
                seed=cfg.seed,
            )

        return run_multifidelity_pareto_sweep(
            profile,
            eval_fn=_eval,
            gate_fn=gate_fn,
            heldout_matches=heldout_matches,
            verify_only=verify_only,
        )
