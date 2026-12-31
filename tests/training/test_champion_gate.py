"""Unit, C11 integration, and K4 negative-control tests for Champion-vs-Challenger promotion gating."""

from __future__ import annotations

import ast
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tools.training.champion_gate import (
    AdaptiveSweepState,
    MatchPairDelta,
    compute_cvar_tail_delta,
    compute_paired_e_value,
    decide_champion_promotion,
    decode_weights_from_artifact,
    evaluate_champion_vs_challenger,
    load_adaptive_state,
    save_adaptive_state,
    update_adaptive_state,
)
from tools.training.train_predictor import DEFAULT_OUTPUT, NEURAL_WORDS, main as train_main

REPO_ROOT = Path(__file__).resolve().parents[2]


def _make_pairs(
    *,
    rb_imp_pct: float = 0.025,
    step_imp_pct: float = 0.025,
    adv_delta_pct: float = 0.0,
    remix_delta_pct: float | None = None,
    tail_spike_pct: float = 0.0,
    mismatches: int = 0,
    count_per_game: int = 10,
) -> list[MatchPairDelta]:
    pairs: list[MatchPairDelta] = []
    for g_idx, game in enumerate(("ssb64", "smash-remix")):
        for k in range(count_per_game):
            champ_rb = 1000
            champ_st = 2000
            rb_imp = rb_imp_pct if not (game == "smash-remix" and remix_delta_pct is not None) else -remix_delta_pct
            st_imp = step_imp_pct if not (game == "smash-remix" and remix_delta_pct is not None) else -remix_delta_pct
            if game == "ssb64" and k == 0 and tail_spike_pct > 0.0:
                st_imp = -tail_spike_pct
            pairs.append(
                MatchPairDelta(
                    match_id=f"{game}-{k}",
                    game_id=game,
                    is_adversarial=False,
                    champ_rollbacks=champ_rb,
                    chall_rollbacks=round(champ_rb * (1.0 - rb_imp)),
                    champ_steps=champ_st,
                    chall_steps=round(champ_st * (1.0 - st_imp)),
                    scored_frames=240,
                    mismatches=mismatches if (g_idx == 0 and k == 0) else 0,
                )
            )
    for k in range(4):
        pairs.append(
            MatchPairDelta(
                match_id=f"adv-{k}",
                game_id="ssb64" if k < 2 else "smash-remix",
                is_adversarial=True,
                champ_rollbacks=500,
                chall_rollbacks=round(500 * (1.0 + adv_delta_pct)),
                champ_steps=1000,
                chall_steps=round(1000 * (1.0 + adv_delta_pct)),
                scored_frames=180,
                mismatches=0,
            )
        )
    return pairs


class ChampionGateTests(unittest.TestCase):
    def test_zero_forbidden_v1_imports(self) -> None:
        path = REPO_ROOT / "tools" / "training" / "champion_gate.py"
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        forbidden = {"server", "src", "pydantic", "sqlalchemy"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(alias.name.split(".")[0], forbidden)
            elif isinstance(node, ast.ImportFrom) and node.module:
                self.assertNotIn(node.module.split(".")[0], forbidden)

    def test_bootstrap_and_e_value_promote_real_gain_and_reject_noise(self) -> None:
        good = decide_champion_promotion(_make_pairs(rb_imp_pct=0.025, step_imp_pct=0.025), champion_sha256="aaa", challenger_sha256="bbb")
        self.assertEqual(good.decision, "PROMOTE_CHALLENGER")
        self.assertGreaterEqual(good.e_value, 20.0)
        self.assertEqual(good.failure_modes, ())

        noisy = decide_champion_promotion(_make_pairs(rb_imp_pct=0.001, step_imp_pct=0.001), champion_sha256="aaa", challenger_sha256="bbb")
        self.assertEqual(noisy.decision, "KEEP_CHAMPION")
        self.assertIn("NO_IMPROVEMENT", noisy.failure_modes)

        # K4 mutant: skipping bootstrap lets tiny +0.1% gain falsely promote.
        mut = decide_champion_promotion(
            _make_pairs(rb_imp_pct=0.001, step_imp_pct=0.001),
            champion_sha256="aaa",
            challenger_sha256="bbb",
            mutant_skip_bootstrap=True,
        )
        self.assertEqual(mut.decision, "PROMOTE_CHALLENGER")

        # Monotonicity of anytime-valid e-value.
        e_low = compute_paired_e_value([0.004] * 12, min_effect=0.005)
        e_high = compute_paired_e_value([0.030] * 12, min_effect=0.005)
        self.assertEqual(e_low, 1.0)
        self.assertGreater(e_high, 20.0)

    def test_k4_mutants_adversarial_per_game_cvar_and_determinism(self) -> None:
        adv_pairs = _make_pairs(rb_imp_pct=0.03, step_imp_pct=0.03, adv_delta_pct=0.015)
        self.assertIn("ADVERSARIAL_REGRESSION", decide_champion_promotion(adv_pairs, champion_sha256="a", challenger_sha256="b").failure_modes)
        self.assertEqual(
            decide_champion_promotion(adv_pairs, champion_sha256="a", challenger_sha256="b", mutant_skip_adversarial=True).decision,
            "PROMOTE_CHALLENGER",
        )

        # Realistic Simpson's-paradox mix: dominant game improves +8% across 14 matches while smaller game regresses -2% across 4 matches.
        pg_pairs = [p for p in _make_pairs(rb_imp_pct=0.08, step_imp_pct=0.08, count_per_game=14) if p.game_id == "ssb64" or p.is_adversarial]
        pg_pairs.extend(
            MatchPairDelta(f"remix-{k}", "smash-remix", False, 1000, 1020, 2000, 2040, 240, 0)
            for k in range(4)
        )
        pg_rep = decide_champion_promotion(pg_pairs, champion_sha256="a", challenger_sha256="b")
        self.assertEqual(pg_rep.failure_modes, ("PER_GAME_REGRESSION",))
        self.assertEqual(
            decide_champion_promotion(pg_pairs, champion_sha256="a", challenger_sha256="b", mutant_skip_per_game=True).decision,
            "PROMOTE_CHALLENGER",
        )

        tail_pairs = _make_pairs(rb_imp_pct=0.05, step_imp_pct=0.05, tail_spike_pct=0.22)
        self.assertGreater(compute_cvar_tail_delta([p for p in tail_pairs if not p.is_adversarial]), 0.05)
        self.assertIn("CVAR_TAIL_SPIKE", decide_champion_promotion(tail_pairs, champion_sha256="a", challenger_sha256="b").failure_modes)
        self.assertEqual(
            decide_champion_promotion(tail_pairs, champion_sha256="a", challenger_sha256="b", mutant_skip_cvar=True).decision,
            "PROMOTE_CHALLENGER",
        )

        det_pairs = _make_pairs(rb_imp_pct=0.05, step_imp_pct=0.05, mismatches=1)
        det = decide_champion_promotion(det_pairs, champion_sha256="a", challenger_sha256="b")
        self.assertEqual(det.decision, "CODE_FAILURE")
        self.assertIn("DETERMINISM_MISMATCH", det.failure_modes)

    def test_adaptive_state_closed_loop_and_round_trip(self) -> None:
        base = AdaptiveSweepState()
        adv_rep = decide_champion_promotion(_make_pairs(adv_delta_pct=0.02), champion_sha256="a", challenger_sha256="b")
        s1 = update_adaptive_state(base, adv_rep, dataset_matches=10)
        self.assertGreater(s1.min_wrong_alpha, base.min_wrong_alpha)
        self.assertLess(s1.max_rl_bias_shift, base.max_rl_bias_shift)
        self.assertEqual(s1.seed_offset, 17)

        pg_rep = decide_champion_promotion(_make_pairs(rb_imp_pct=0.08, step_imp_pct=0.08, remix_delta_pct=0.04), champion_sha256="a", challenger_sha256="b")
        s2 = update_adaptive_state(s1, pg_rep, dataset_matches=12)
        self.assertGreater(s2.game_weights["smash-remix"], s2.game_weights["ssb64"])

        tail_rep = decide_champion_promotion(_make_pairs(rb_imp_pct=0.05, step_imp_pct=0.05, tail_spike_pct=0.22), champion_sha256="a", challenger_sha256="b")
        s3 = update_adaptive_state(s2, tail_rep, dataset_matches=12)
        self.assertGreater(s3.min_l2_reg, s2.min_l2_reg)

        code_rep = decide_champion_promotion(_make_pairs(mismatches=2), champion_sha256="a", challenger_sha256="b")
        s_code = update_adaptive_state(s3, code_rep, dataset_matches=12)
        self.assertEqual(s_code.last_decision, "CODE_FAILURE")
        self.assertEqual(s_code.min_wrong_alpha, s3.min_wrong_alpha)

        win_rep = decide_champion_promotion(_make_pairs(rb_imp_pct=0.03, step_imp_pct=0.03), champion_sha256="a", challenger_sha256="b")
        s_win = update_adaptive_state(s3, win_rep, dataset_matches=20)
        self.assertEqual(s_win.consecutive_rejections, 0)
        self.assertLess(s_win.min_wrong_alpha, s3.min_wrong_alpha)

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "state.json"
            save_adaptive_state(p, s_win)
            self.assertEqual(load_adaptive_state(p), s_win)
            self.assertIn('"last_failure_modes": []', p.read_text(encoding="utf-8"))

            multi = AdaptiveSweepState(
                last_decision="KEEP_CHAMPION",
                consecutive_rejections=1,
                seed_offset=17,
                game_weights={"smash-remix": 0.9941, "ssb64": 1.0059},
                last_failure_modes=("NO_IMPROVEMENT", "PER_GAME_REGRESSION"),
            )
            save_adaptive_state(p, multi)
            raw_multi = p.read_text(encoding="utf-8")
            self.assertIn('"last_failure_modes": ["NO_IMPROVEMENT", "PER_GAME_REGRESSION"]', raw_multi)
            self.assertEqual(load_adaptive_state(p), multi)

            p.write_text('{"version": 1, "game_weights": {"ssb64": 99.0}}', encoding="utf-8")
            with self.assertRaises(ValueError):
                load_adaptive_state(p)

    def test_native_self_comparison_is_identical_keep_champion(self) -> None:
        artifact = json.loads(DEFAULT_OUTPUT.read_text(encoding="utf-8"))
        weights, sha = decode_weights_from_artifact(artifact)
        report = evaluate_champion_vs_challenger(weights, weights, champion_sha256=sha, challenger_sha256=sha)
        self.assertEqual(report.decision, "KEEP_CHAMPION")
        self.assertEqual(report.failure_modes, ("IDENTICAL_WEIGHTS",))
        self.assertEqual(report.match_count, 12)

    def test_train_predictor_cli_preserves_output_on_keep_champion(self) -> None:
        fake_res = {
            "train_samples": 1000,
            "real_train_samples": 0,
            "synth_train_samples": 1000,
            "real_heldout": {"predictions": 0},
            "heldout": {"predictions": 1000, "rl_rollbacks": 500, "rl_steps": 1000, "stock_rollbacks": 450, "stock_steps": 900, "neural_rollbacks": 300, "neural_steps": 600, "full_rollbacks": 300, "full_steps": 600},
            "ramps": {"rl_steps": 600, "stock_rollbacks": 250, "stock_steps": 500, "full_rollbacks": 150, "full_steps": 250},
            "adversarial": {"rl_steps": 500, "stock_rollbacks": 250, "stock_steps": 500, "neural_rollbacks": 250, "neural_steps": 500, "full_rollbacks": 250, "full_steps": 500},
            "weights": [0] * NEURAL_WORDS,
        }
        keep_rep = decide_champion_promotion(_make_pairs(rb_imp_pct=0.001, step_imp_pct=0.001), champion_sha256="c", challenger_sha256="n")
        with tempfile.TemporaryDirectory() as tmp:
            out_p = Path(tmp) / "model.json"
            state_p = Path(tmp) / "state.json"
            dec_p = Path(tmp) / "dec.json"
            out_p.write_text('{"sentinel": true}\n', encoding="utf-8")
            with (
                mock.patch("tools.training.train_predictor.qualify_for_publication", return_value=(True, {}, [])),
                mock.patch("tools.training.champion_gate.evaluate_champion_vs_challenger", return_value=keep_rep),
            ):
                rc = train_main(
                    ["--output", str(out_p), "--champion", str(DEFAULT_OUTPUT), "--adaptive-state", str(state_p), "--decision-out", str(dec_p)],
                    trainer_fn=lambda *a, **kw: fake_res,
                )
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(out_p.read_text(encoding="utf-8")), {"sentinel": True})
            self.assertEqual(json.loads(dec_p.read_text(encoding="utf-8"))["decision"], "KEEP_CHAMPION")
            self.assertEqual(json.loads(state_p.read_text(encoding="utf-8"))["consecutive_rejections"], 1)

    def test_verify_only_never_mutates_adaptive_state(self) -> None:
        fake_res = {
            "train_samples": 1000,
            "real_train_samples": 0,
            "synth_train_samples": 1000,
            "real_heldout": {"predictions": 0},
            "heldout": {"predictions": 1000, "rl_rollbacks": 500, "rl_steps": 1000, "stock_rollbacks": 450, "stock_steps": 900, "neural_rollbacks": 300, "neural_steps": 600, "full_rollbacks": 300, "full_steps": 600},
            "ramps": {"rl_steps": 600, "stock_rollbacks": 250, "stock_steps": 500, "full_rollbacks": 150, "full_steps": 250},
            "adversarial": {"rl_steps": 500, "stock_rollbacks": 250, "stock_steps": 500, "neural_rollbacks": 250, "neural_steps": 500, "full_rollbacks": 250, "full_steps": 500},
            "weights": [0] * NEURAL_WORDS,
        }
        initial_state = AdaptiveSweepState(consecutive_rejections=2, seed_offset=34)
        decisions = [
            decide_champion_promotion(_make_pairs(rb_imp_pct=0.001, step_imp_pct=0.001), champion_sha256="c", challenger_sha256="n"),
            decide_champion_promotion(_make_pairs(rb_imp_pct=0.03, step_imp_pct=0.03), champion_sha256="c", challenger_sha256="n"),
        ]
        for rep in decisions:
            with self.subTest(decision=rep.decision), tempfile.TemporaryDirectory() as tmp:
                out_p = Path(tmp) / "neural_predictor_model.json"
                state_p = Path(tmp) / "adaptive_state.json"
                dec_p = Path(tmp) / "dec.json"
                sentinel_model = '{"sentinel": "unchanged"}\n'
                out_p.write_text(sentinel_model, encoding="utf-8")
                save_adaptive_state(state_p, initial_state)
                initial_state_raw = state_p.read_text(encoding="utf-8")
                with mock.patch("tools.training.champion_gate.evaluate_champion_vs_challenger", return_value=rep):
                    rc = train_main(
                        ["--verify-only", "--output", str(out_p), "--champion", str(DEFAULT_OUTPUT), "--adaptive-state", str(state_p), "--decision-out", str(dec_p)],
                        trainer_fn=lambda *a, **kw: fake_res,
                    )
                self.assertEqual(rc, 0)
                self.assertEqual(out_p.read_text(encoding="utf-8"), sentinel_model)
                self.assertEqual(state_p.read_text(encoding="utf-8"), initial_state_raw)
                self.assertEqual(json.loads(dec_p.read_text(encoding="utf-8"))["decision"], rep.decision)

    def test_refresh_workflow_and_codeowners_contract(self) -> None:
        # Workflow dataset discovery, secret hygiene, and SHA pinning.
        wf = (REPO_ROOT / ".github" / "workflows" / "refresh-neural-predictor.yml").read_text(encoding="utf-8")
        for pat in ("'*.knrec'", "'*.knrec.gz'", "'*.krec'", "'*.krec.gz'"):
            self.assertIn(pat, wf)
        self.assertNotIn("PROD_URL", wf)
        self.assertNotIn("PROD_KEY", wf)
        uses_refs = re.findall(r"^\s*(?:-\s*)?uses:\s*(\S+)", wf, flags=re.MULTILINE)
        self.assertGreaterEqual(len(uses_refs), 2)
        for ref in uses_refs:
            self.assertRegex(ref, r"^actions/(checkout|setup-python)@[0-9a-f]{40}$")

        # CODEOWNERS must protect nested governance JSON files (e.g. governance/job-health/*.json).
        codeowners = (REPO_ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8").splitlines()
        self.assertIn("/governance/**/*.json @kwilson21", codeowners)
        self.assertNotIn("/governance/*.json @kwilson21", codeowners)


if __name__ == "__main__":
    unittest.main()
