"""Unit and K4 negative-control tests for the v2 multi-fidelity Pareto neural predictor sweep."""

from __future__ import annotations

import ast
import unittest
from pathlib import Path
from typing import Any

from tools.training.dataset import ProdProfile
from tools.training.pareto_sweep import (
    EpsilonParetoArchive,
    ParetoCandidate,
    PredictorConfig,
    compute_dominated_hypervolume,
    extract_metrics,
    run_multifidelity_pareto_sweep,
)
from tools.training.train_predictor import NEURAL_WORDS, run_native_trainer, verify_promotion_gate

REPO_ROOT = Path(__file__).resolve().parents[2]


def _fake_result(
    *,
    rb_red: float,
    step_red: float,
    ramp_red: float,
    adv_delta: float,
) -> dict[str, Any]:
    stock_rb = 1000
    stock_steps = 2000
    nn_rb = round(stock_rb * (1.0 - rb_red))
    nn_steps = round(stock_steps * (1.0 - step_red))
    ramp_steps = round(1000 * (1.0 - ramp_red))
    adv_steps = round(1000 * (1.0 + adv_delta))
    return {
        "train_samples": 1000,
        "real_train_samples": 0,
        "synth_train_samples": 1000,
        "real_heldout": {"predictions": 0},
        "heldout": {
            "predictions": 1000,
            "rl_rollbacks": stock_rb + 50,
            "rl_steps": stock_steps + 50,
            "stock_rollbacks": stock_rb,
            "stock_steps": stock_steps,
            "neural_rollbacks": nn_rb,
            "neural_steps": nn_steps,
            "full_rollbacks": nn_rb,
            "full_steps": nn_steps,
        },
        "ramps": {
            "rl_steps": 1100,
            "stock_rollbacks": 500,
            "stock_steps": 1000,
            "full_rollbacks": 300,
            "full_steps": ramp_steps,
        },
        "adversarial": {
            "rl_steps": 1000,
            "stock_rollbacks": 500,
            "stock_steps": 1000,
            "neural_rollbacks": 500,
            "neural_steps": adv_steps,
            "full_rollbacks": 500,
            "full_steps": adv_steps,
        },
        "weights": [0] * NEURAL_WORDS,
    }


class ParetoSweepTests(unittest.TestCase):
    def test_zero_forbidden_v1_imports_in_pareto_sweep(self) -> None:
        path = REPO_ROOT / "tools" / "training" / "pareto_sweep.py"
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        forbidden = {"server", "src", "pydantic", "sqlalchemy"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(alias.name.split(".")[0], forbidden)
            elif isinstance(node, ast.ImportFrom) and node.module:
                self.assertNotIn(node.module.split(".")[0], forbidden)

    def test_epsilon_pareto_archive_filters_dominated_points_and_duplicates(self) -> None:
        archive = EpsilonParetoArchive(epsilon=0.002)
        base_cfg = PredictorConfig(epochs=8, lr=0.03, wrong_alpha=4.0, l2_reg=1e-4)
        dominant = ParetoCandidate(base_cfg, 0, 0.35, 0.32, 0.50, 0.0, True, (), {})
        dominated = ParetoCandidate(base_cfg, 0, 0.30, 0.28, 0.45, 0.01, True, (), {})
        slightly_worse = ParetoCandidate(base_cfg, 0, 0.349, 0.319, 0.499, 0.001, True, (), {})
        tradeoff = ParetoCandidate(base_cfg, 0, 0.31, 0.34, 0.55, 0.0, True, (), {})

        self.assertTrue(archive.add(dominant))
        self.assertFalse(archive.add(dominant))  # duplicate rejected
        self.assertFalse(archive.add(dominated))
        self.assertFalse(archive.add(slightly_worse))  # strictly dominated within epsilon rejected
        self.assertTrue(archive.add(tradeoff))
        self.assertEqual(len(archive.feasible_frontier()), 2)
        self.assertGreater(compute_dominated_hypervolume(dominant), compute_dominated_hypervolume(dominated))

        # Hypervolume must NOT distort toward adversarial noise or zero out boundary adv_delta == 0.02
        strong_boundary = ParetoCandidate(base_cfg, 0, 0.45, 0.45, 0.65, 0.02, True, (), {})
        weak_clean = ParetoCandidate(base_cfg, 0, 0.05, 0.05, 0.05, 0.0, True, (), {})
        self.assertGreater(
            compute_dominated_hypervolume(strong_boundary),
            compute_dominated_hypervolume(weak_clean),
        )

    def test_extract_metrics_uses_real_heldout_and_c11_trainer_rejects_bad_scales(self) -> None:
        res = _fake_result(rb_red=0.10, step_red=0.10, ramp_red=0.30, adv_delta=0.0)
        res["real_heldout"] = {
            "predictions": 2500,
            "stock_rollbacks": 1000,
            "neural_rollbacks": 600,
            "stock_steps": 2000,
            "neural_steps": 1100,
        }
        rb_red, step_red, _ramp_red, _adv_delta = extract_metrics(res)
        self.assertAlmostEqual(rb_red, 0.40)
        self.assertAlmostEqual(step_red, 0.45)

        # Invalid s1 != 1024 must fail closed, and seed=0 must remain valid (non-zero fallback).
        import subprocess
        with self.assertRaises(subprocess.CalledProcessError):
            run_native_trainer(ProdProfile(), synth_matches=2, epochs=1, s1=512.0)
        seeded = run_native_trainer(ProdProfile(), synth_matches=2, epochs=1, seed=0)
        self.assertEqual(len(seeded["weights"]), NEURAL_WORDS)

    def test_successive_halving_prunes_rungs_and_rejects_adversarial_regression(self) -> None:
        configs = [
            PredictorConfig(epochs=8, lr=0.01, wrong_alpha=2.0, l2_reg=1e-4, seed=1),
            PredictorConfig(epochs=8, lr=0.03, wrong_alpha=4.0, l2_reg=1e-4, seed=2),
            PredictorConfig(epochs=8, lr=0.05, wrong_alpha=6.0, l2_reg=1e-4, seed=3),
            PredictorConfig(epochs=8, lr=0.02, wrong_alpha=3.0, l2_reg=1e-4, seed=4),
        ]

        def eval_fn(cfg: PredictorConfig) -> dict[str, Any]:
            if cfg.seed == 3:
                return _fake_result(rb_red=0.50, step_red=0.50, ramp_red=0.70, adv_delta=0.08)
            if cfg.seed == 2:
                return _fake_result(
                    rb_red=0.33 + (0.01 if cfg.rl_bias_shift == 32 else 0.0),
                    step_red=0.32,
                    ramp_red=0.49,
                    adv_delta=0.0,
                )
            return _fake_result(rb_red=0.20, step_red=0.18, ramp_red=0.30, adv_delta=0.01)

        winner, summary = run_multifidelity_pareto_sweep(
            ProdProfile(),
            eval_fn=eval_fn,
            gate_fn=verify_promotion_gate,
            verify_only=True,
            rung0_configs=configs,
            rung1_top_k=2,
            rung2_top_k=1,
            bias_shifts=(0, 32),
        )
        self.assertIsNotNone(winner)
        assert winner is not None
        self.assertEqual(winner.config.seed, 2)
        self.assertEqual(winner.config.rl_bias_shift, 32)
        self.assertEqual(summary["rungs"][0]["evaluated"], 4)
        self.assertEqual(summary["rungs"][1]["evaluated"], 2)
        self.assertEqual(summary["rungs"][2]["evaluated"], 2)

        # K4 negative control: bypassing adversarial gate wrongly picks the unsafe seed=3 candidate
        mutated_winner, _ = run_multifidelity_pareto_sweep(
            ProdProfile(),
            eval_fn=eval_fn,
            gate_fn=verify_promotion_gate,
            verify_only=True,
            rung0_configs=configs,
            rung1_top_k=2,
            rung2_top_k=1,
            bias_shifts=(0, 32),
            mutant_ignore_adversarial_gate=True,
        )
        self.assertIsNotNone(mutated_winner)
        assert mutated_winner is not None
        self.assertEqual(mutated_winner.config.seed, 3)


if __name__ == "__main__":
    unittest.main()
