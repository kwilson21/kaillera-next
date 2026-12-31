"""Standalone v2 offline neural input predictor trainer (zero server/ dependencies).

Trains the 692-word fixed-point integer MLP directly against `core/kn_neural_predictor.c`
and `core/kn_core_abi.h`, verifies deterministic replay on `core/kn_rollback.c` via
`tools/training/native_replay.py`, and writes the SHA-256 verified artifact to
`web/static/neural_predictor_model.json`.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

from tools.training.c_trainer_src import NATIVE_TRAINER_C
from tools.training.dataset import (
    MAX_SYNTH_MATCHES,
    MIN_REAL_HELDOUT,
    REAL_RECORD_STRUCT,
    JoinedReplayMatch,
    ProdProfile,
    RealRecord,
    choose_training_mix,
    load_v2_dataset_bundle,
    profile_from_real_records,
)
from tools.training.train_qualification import qualify_for_publication, verify_smoke_replay

REPO_ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = REPO_ROOT / "core"
DEFAULT_OUTPUT = REPO_ROOT / "web" / "static" / "neural_predictor_model.json"

NEURAL_WORDS = 692
NEURAL_BYTES = NEURAL_WORDS * 4


def _write_real_bin(path: Path, records: list[RealRecord]) -> str:
    if not records:
        path.unlink(missing_ok=True)
        return "-"
    with path.open("wb") as fp:
        for rec in records:
            fp.write(REAL_RECORD_STRUCT.pack(*rec))
    return str(path)


def compile_native_trainer(work_dir: Path) -> Path:
    """Compile the parameterized C11 neural predictor trainer once into `work_dir`."""
    src, exe = work_dir / "trainer.c", work_dir / "trainer"
    src.write_text(NATIVE_TRAINER_C, encoding="utf-8")
    cc = os.environ.get("CC", "cc")
    subprocess.run(
        [
            cc,
            "-O3",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-I",
            str(CORE_DIR),
            str(CORE_DIR / "kn_neural_predictor.c"),
            str(src),
            "-lm",
            "-o",
            str(exe),
        ],
        check=True,
    )
    return exe


def run_compiled_trainer(
    exe: Path,
    work_dir: Path,
    profile: ProdProfile,
    *,
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
    epochs: int = 30,
    lr: float = 0.03,
    wrong_alpha: float = 4.0,
    l2_reg: float = 1e-4,
    s1: float = 1024.0,
    s2: float = 32.0,
    train_fraction: float = 1.0,
    ste_epochs: int = 0,
    rl_bias_shift: int = 0,
    seed: int = 0x51A5464,
    reuse_existing_bins: bool = False,
) -> dict:
    train_bin = work_dir / "real_train.bin"
    test_bin = work_dir / "real_test.bin"
    train_arg = (
        str(train_bin)
        if reuse_existing_bins and train_bin.exists()
        else _write_real_bin(train_bin, real_train or [])
    )
    test_arg = (
        str(test_bin)
        if reuse_existing_bins and test_bin.exists()
        else _write_real_bin(test_bin, real_test or [])
    )
    args = [
        str(exe),
        *(str(w) for w in profile.depth_weights),
        *(str(w) for w in profile.gap_weights),
        str(profile.button_change_rate),
        str(profile.stick_snap_center_rate),
        str(profile.stick_ramp_rate),
        str(profile.stick_hold_after_move_rate),
        str(profile.cstick_activity_rate),
        str(profile.idle_fraction),
        str(profile.mean_button_hold),
        str(synth_matches),
        str(real_weight),
        train_arg,
        test_arg,
        str(epochs),
        str(lr),
        str(wrong_alpha),
        str(l2_reg),
        str(s1),
        str(s2),
        str(train_fraction),
        str(ste_epochs),
        str(rl_bias_shift),
        str(seed),
    ]
    res = subprocess.run(args, check=True, capture_output=True, text=True, timeout=120)
    return json.loads(res.stdout)


def run_native_trainer(
    profile: ProdProfile,
    *,
    real_train: list[RealRecord] | None = None,
    real_test: list[RealRecord] | None = None,
    synth_matches: int = MAX_SYNTH_MATCHES,
    real_weight: int = 1,
    epochs: int = 30,
    lr: float = 0.03,
    wrong_alpha: float = 4.0,
    l2_reg: float = 1e-4,
    s1: float = 1024.0,
    s2: float = 32.0,
    train_fraction: float = 1.0,
    ste_epochs: int = 0,
    rl_bias_shift: int = 0,
    seed: int = 0x51A5464,
) -> dict:
    with tempfile.TemporaryDirectory(prefix="kn_v2_neural_train_") as tmp:
        tmp_path = Path(tmp)
        exe = compile_native_trainer(tmp_path)
        return run_compiled_trainer(
            exe,
            tmp_path,
            profile,
            real_train=real_train,
            real_test=real_test,
            synth_matches=synth_matches,
            real_weight=real_weight,
            epochs=epochs,
            lr=lr,
            wrong_alpha=wrong_alpha,
            l2_reg=l2_reg,
            s1=s1,
            s2=s2,
            train_fraction=train_fraction,
            ste_epochs=ste_epochs,
            rl_bias_shift=rl_bias_shift,
            seed=seed,
        )


def encode_weights(weights: list[int]) -> tuple[str, str]:
    if len(weights) != NEURAL_WORDS:
        raise ValueError(f"Expected {NEURAL_WORDS} weights, got {len(weights)}")
    raw = struct.pack(f"<{NEURAL_WORDS}i", *weights)
    if len(raw) != NEURAL_BYTES:
        raise ValueError(f"Expected {NEURAL_BYTES} bytes, got {len(raw)}")
    return base64.b64encode(raw).decode("ascii"), hashlib.sha256(raw).hexdigest()


def verify_promotion_gate(result: dict) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    ho, real_ho, adv = result["heldout"], result.get("real_heldout") or {}, result["adversarial"]

    if real_ho.get("predictions", 0) >= MIN_REAL_HELDOUT:
        real_rb_red = 1.0 - (real_ho["neural_rollbacks"] / max(1, real_ho["stock_rollbacks"]))
        real_step_red = 1.0 - (real_ho["neural_steps"] / max(1, real_ho["stock_steps"]))
        real_rl_steps = real_ho.get("rl_steps", real_ho["stock_steps"])
        real_rl_rbs = real_ho.get("rl_rollbacks", real_ho["stock_rollbacks"])
        if real_rb_red < 0.03:
            reasons.append(f"Real held-out rollback reduction too small: {real_rb_red:.1%} (< 3.0%)")
        if real_step_red < 0.03:
            reasons.append(f"Real held-out replay-step reduction too small: {real_step_red:.1%} (< 3.0%)")
        if real_ho["neural_steps"] >= real_rl_steps:
            reasons.append(f"Real held-out MLP did not beat repeat-last steps: {real_ho['neural_steps']} >= {real_rl_steps}")
        if real_ho["neural_rollbacks"] >= real_rl_rbs:
            reasons.append(f"Real held-out MLP did not beat repeat-last rollbacks: {real_ho['neural_rollbacks']} >= {real_rl_rbs}")
    else:
        neural_step_reduction = 1.0 - (ho["neural_steps"] / max(1, ho["stock_steps"]))
        rl_steps, rl_rbs = ho.get("rl_steps", ho["stock_steps"]), ho.get("rl_rollbacks", ho["stock_rollbacks"])
        if neural_step_reduction < 0.05:
            reasons.append(f"Neural MLP replay-step reduction vs stock too small: {neural_step_reduction:.1%} (< 5.0%)")
        if ho["full_steps"] >= rl_steps:
            reasons.append(f"Neural MLP did not beat repeat-last steps: {ho['full_steps']} >= {rl_steps}")
        if ho["full_rollbacks"] >= rl_rbs:
            reasons.append(f"Neural MLP did not beat repeat-last rollbacks: {ho['full_rollbacks']} >= {rl_rbs}")

    adv_base = adv.get("rl_steps", adv["stock_steps"])
    adv_step_delta = (adv["full_steps"] - adv_base) / max(1, adv_base)
    if adv_step_delta > 0.02:
        reasons.append(f"Adversarial self-healing guard regressed replay steps by {adv_step_delta:.1%} (> 2.0%)")
    return len(reasons) == 0, reasons


def main(
    argv: list[str] | None = None,
    *,
    profile_loader: Callable[[str | None, str | None, Path | None, int, bool], ProdProfile] | None = None,
    trainer_fn: Callable[..., dict[str, object]] | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default=os.environ.get("PROD_URL"))
    parser.add_argument("--key", default=os.environ.get("PROD_KEY"))
    parser.add_argument("--logs-dir", type=Path, default=None)
    parser.add_argument("--dataset-dir", type=Path, default=None)
    parser.add_argument("--max-matches", type=int, default=40)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--single-run", action="store_true", help="Bypass the 3-rung Pareto sweep and run a single baseline training pass")
    parser.add_argument("--champion", type=Path, default=None, help="Committed Champion model JSON for paired promotion gating")
    parser.add_argument("--adaptive-state", type=Path, default=None, help="Persistent Group-DRO & adaptive sweep bounds JSON")
    parser.add_argument("--decision-out", type=Path, default=None, help="Write Champion-vs-Challenger JSON decision report here")
    parser.add_argument("--insecure", action="store_true")
    args = parser.parse_args(argv)

    from tools.training.champion_gate import (
        AdaptiveSweepState,
        decode_weights_from_artifact,
        evaluate_champion_vs_challenger,
        load_adaptive_state,
        save_adaptive_state,
        update_adaptive_state,
    )

    adaptive_state = load_adaptive_state(args.adaptive_state) if args.adaptive_state else AdaptiveSweepState()
    heldout_matches: list[JoinedReplayMatch]
    real_train, real_test, heldout_matches, real_matches = (
        load_v2_dataset_bundle(
            args.dataset_dir,
            max_matches=args.max_matches,
            require_replay_metadata=not args.verify_only,
            game_weights=adaptive_state.game_weights,
        )
        if args.dataset_dir
        else ([], [], [], 0)
    )
    mode, synth_matches, real_weight = choose_training_mix(len(real_train))
    profile = (
        profile_from_real_records(real_train, matches_sampled=real_matches)
        if real_train
        else (profile_loader(args.base, args.key, args.logs_dir, args.max_matches, args.insecure) if profile_loader else ProdProfile())
    )
    pareto_summary: dict[str, object] | None = None
    if trainer_fn is not None or args.single_run:
        active_trainer = trainer_fn or run_native_trainer
        result = active_trainer(profile, real_train=real_train, real_test=real_test, synth_matches=synth_matches, real_weight=real_weight)
        passed, reasons = verify_promotion_gate(result)
        if args.verify_only and not heldout_matches:
            qual_ok, offline_qual, qual_reasons = verify_smoke_replay(result["weights"], profile=profile)
        else:
            qual_ok, offline_qual, qual_reasons = qualify_for_publication(result["weights"], heldout_matches=heldout_matches)
    else:
        from tools.training.pareto_sweep import sweep_with_compiled_trainer

        winner, pareto_summary = sweep_with_compiled_trainer(
            profile,
            compile_fn=compile_native_trainer,
            run_compiled_fn=run_compiled_trainer,
            gate_fn=verify_promotion_gate,
            real_train=real_train,
            real_test=real_test,
            heldout_matches=heldout_matches,
            synth_matches=synth_matches,
            real_weight=real_weight,
            verify_only=args.verify_only,
            adaptive_state=adaptive_state,
        )
        if winner is None:
            print("[FAIL] Multi-fidelity Pareto sweep found no feasible qualified candidate", file=sys.stderr)
            for r in pareto_summary.get("qualification_failure_reasons", []):
                print(f"[FAIL] {r}", file=sys.stderr)
            return 1
        result = winner.result
        passed, reasons = True, []
        offline_qual = pareto_summary.get("offline_qualification", {})
        qual_ok = True
        qual_reasons = []

    ho, real_ho, ramps, adv = result["heldout"], result.get("real_heldout") or {}, result["ramps"], result["adversarial"]
    rb_red = 1.0 - ho["full_rollbacks"] / max(1, ho["stock_rollbacks"])
    step_red = 1.0 - ho["full_steps"] / max(1, ho["stock_steps"])
    ramp_red = 1.0 - ramps["full_steps"] / max(1, ramps["stock_steps"])
    adv_base = adv.get("rl_steps", adv["stock_steps"])
    adv_delta = (adv["full_steps"] - adv_base) / max(1, adv_base)

    print(f"[mix]      mode={mode} real_matches={real_matches} real_train={len(real_train)} real_test={len(real_test)} synth_matches={synth_matches} real_weight={real_weight}", file=sys.stderr)
    print(f"[held-out] predictions={ho['predictions']} rollbacks: {ho['stock_rollbacks']} -> {ho['full_rollbacks']} ({rb_red:+.1%}) | replay_steps: {ho['stock_steps']} -> {ho['full_steps']} ({step_red:+.1%})", file=sys.stderr)
    if not passed or not qual_ok:
        for r in [*reasons, *qual_reasons]:
            print(f"[FAIL] {r}", file=sys.stderr)
        return 1

    model_b64, sha256 = encode_weights(result["weights"])
    verification: dict[str, object] = {
        "train_samples": result["train_samples"], "real_train_samples": result["real_train_samples"], "synth_train_samples": result["synth_train_samples"],
        "real_heldout": real_ho, "heldout": ho, "ramps": ramps, "adversarial": adv,
        "heldout_rollback_reduction": round(rb_red, 4), "heldout_replay_step_reduction": round(step_red, 4),
        "ramp_replay_step_reduction": round(ramp_red, 4), "adversarial_replay_step_delta": round(adv_delta, 4),
        "offline_qualification": offline_qual,
    }
    if pareto_summary is not None:
        verification["pareto_sweep"] = {
            k: v for k, v in pareto_summary.items() if k != "offline_qualification"
        }

    champion_decision = "PROMOTE_CHALLENGER"
    if args.champion is not None and args.champion.exists():
        champ_art = json.loads(args.champion.read_text(encoding="utf-8"))
        champ_weights, champ_sha = decode_weights_from_artifact(champ_art)
        report = evaluate_champion_vs_challenger(
            champ_weights,
            result["weights"],
            champion_sha256=champ_sha,
            challenger_sha256=sha256,
            heldout_matches=heldout_matches or None,
        )
        champion_decision = report.decision
        print(report.format_markdown_summary(), file=sys.stderr)
        if args.decision_out is not None:
            args.decision_out.parent.mkdir(parents=True, exist_ok=True)
            args.decision_out.write_text(json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8")
        if not args.verify_only and args.adaptive_state is not None and report.decision != "CODE_FAILURE":
            save_adaptive_state(
                args.adaptive_state,
                update_adaptive_state(adaptive_state, report, dataset_matches=real_matches),
            )
        if report.decision == "CODE_FAILURE":
            return 1
        if report.decision == "KEEP_CHAMPION":
            print("[ok] keeping committed Champion weights (Challenger did not clear paired gate)", file=sys.stderr)
            return 0
    elif args.decision_out is not None:
        args.decision_out.parent.mkdir(parents=True, exist_ok=True)
        args.decision_out.write_text(
            json.dumps({"decision": champion_decision, "challenger_sha256": sha256}, indent=2) + "\n",
            encoding="utf-8",
        )

    artifact = {
        "schema_version": 1,
        "weights_count": NEURAL_WORDS,
        "sha256": sha256,
        "model_b64": model_b64,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "training_mode": mode,
        "profile": asdict(profile),
        "verification": verification,
    }
    if not args.verify_only:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
        print(f"[ok] wrote verified model ({sha256[:16]}...) to {args.output}", file=sys.stderr)
    else:
        print(f"[ok] verified model ({sha256[:16]}...) [verify-only]", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
