"""Tests for the neural + cost-aware rollback input predictor, server loader, and prod profiler."""

from __future__ import annotations

import base64
import json
import struct
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
ROLLBACK_SRC = REPO_ROOT / "build" / "kn_rollback"
SERVER_DIR = REPO_ROOT / "server"
TOOLS_DIR = REPO_ROOT / "tools"
MODEL_FILE = SERVER_DIR / "config" / "neural_predictor_model.json"

if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))


def test_native_neural_self_healing_and_cost_predictor(tmp_path: Path) -> None:
    """Verify kn_neural_prediction.h self-healing guard + kn_cost_prediction.h in native C."""
    source = tmp_path / "test_predictors.c"
    program = tmp_path / "test_predictors"
    source.write_text(
        r"""
#include <assert.h>
#include <string.h>

typedef struct {
    int buttons, lx, ly, cx, cy, present, frame;
} kn_input_t;

#include "kn_neural_prediction.h"
#include "kn_cost_prediction.h"

static void setup_force_action_2(void) {
    /* Action 2 = center main stick (lx=0, ly=0), keep buttons/C-stick.
     * Bias action 2 well above KN_NEURAL_SCORE_MARGIN (1311) over action 0. */
    int32_t *buf = kn_neural_predictor_buffer();
    memset(buf, 0, sizeof(int32_t) * KN_NEURAL_WORDS);
    int action_bias_offset = KN_NEURAL_HIDDEN * (KN_NEURAL_FEATURES + 1) + KN_POLICY_ACTIONS * KN_NEURAL_HIDDEN;
    buf[action_bias_offset + 2] = 5000;
    assert(kn_configure_neural_predictor(KN_NEURAL_WORDS) == 1);
}

static void test_neural_validation_and_self_healing(void) {
    assert(kn_configure_neural_predictor(0) == 0);
    assert(!kn_neural_enabled);
    assert(kn_configure_neural_predictor(KN_NEURAL_WORDS - 1) == 0);

    setup_force_action_2();
    assert(kn_neural_enabled);

    kn_neural_history hist = {0};
    const int last[5] = {0, 40, 0, 0, 0};
    const int prev[5] = {0, 20, 0, 0, 0};

    /* Phase 1: neural predicts center (0), but actual matches stock baseline (60).
     * After 24 harmful observations, self-healing guard must abstain back to stock (60). */
    for (int tag = 100; tag < 124; ++tag) {
        int pred[5] = {0, 60, 0, 0, 0};
        kn_neural_predict(&hist, tag, 1, 1, last, prev, pred);
        assert(pred[1] == 0);
        const int actual[5] = {0, 60, 0, 0, 0};
        kn_neural_observe(&hist, tag, 2, actual);
    }
    assert(hist.support == 24 && hist.advantage < 0);
    {
        int pred[5] = {0, 60, 0, 0, 0};
        kn_neural_predict(&hist, 124, 1, 1, last, prev, pred);
        assert(pred[1] == 60); /* self-healed to stock baseline */
    }

    /* Phase 2: play changes so neural (0) is now right while stock (60) is wrong.
     * Shadow observation must detect this and automatically re-enable neural. */
    for (int tag = 125; tag < 160; ++tag) {
        int pred[5] = {0, 60, 0, 0, 0};
        kn_neural_predict(&hist, tag, 1, 1, last, prev, pred);
        const int actual[5] = {0, 0, 0, 0, 0};
        kn_neural_observe(&hist, tag, 2, actual);
    }
    assert(hist.advantage >= 0);
    {
        int pred[5] = {0, 60, 0, 0, 0};
        kn_neural_predict(&hist, 160, 1, 1, last, prev, pred);
        assert(pred[1] == 0); /* automatically re-enabled */
    }
}

static int predict_cost(kn_cost_history *history, int tag, int older_buttons,
                        int last_x, int horizon) {
    kn_input_t older = {older_buttons, 20, 0, 0, 0, 1, tag - horizon - 2};
    kn_input_t previous = {2, 30, 0, 0, 0, 1, tag - horizon - 1};
    kn_input_t last = {2, last_x, 0, 0, 0, 1, tag - horizon};
    kn_input_t guess = {2, 42, 0, 0, 0, 1, tag};
    kn_cost_predict(history, tag, &last, &previous, &older, &guess);
    assert(guess.buttons == 2);
    return guess.lx;
}

static void test_cost_stick_motion(void) {
    kn_cost_history learned = {0}, other = {0}, loss = {0};
    for (int tag = 100; tag < 112; tag++) {
        kn_input_t motion = {2, 50, 0, 0, 0, 1, tag};
        kn_input_t baseline = {2, 42, 0, 0, 0, 1, tag};
        assert(predict_cost(&learned, tag, 2, 40, 1) == 42);
        assert(predict_cost(&loss, tag, 2, 40, 1) == 42);
        kn_cost_observe(&learned, tag, 1, &motion);
        kn_cost_observe(&loss, tag, 7, &baseline);
    }
    assert(predict_cost(&learned, 112, 2, 40, 1) == 50);
    assert(predict_cost(&loss, 112, 2, 40, 1) == 42);
    assert(predict_cost(&other, 112, 2, 40, 1) == 42);
    assert(predict_cost(&learned, 113, 3, 40, 1) == 42);
    assert(predict_cost(&learned, 114, 2, 41, 1) == 42);
    assert(predict_cost(&learned, 115, 2, 40, 2) == 42);
}

int main(void) {
    test_neural_validation_and_self_healing();
    test_cost_stick_motion();
    return 0;
}
""",
        encoding="utf-8",
    )
    subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(ROLLBACK_SRC), str(source), "-o", str(program)],
        check=True,
    )
    subprocess.run([str(program)], check=True)


def test_committed_model_loads_and_respects_kill_switch(monkeypatch, tmp_path: Path) -> None:
    from src.api.og import _inject_kn_config
    from src.neural_predictor import NEURAL_PREDICTOR_BYTES, get_neural_predictor_model

    monkeypatch.delenv("KN_ROLLBACK_NEURAL_MODEL", raising=False)
    model = get_neural_predictor_model()
    assert model is not None
    raw = base64.b64decode(model, validate=True)
    assert len(raw) == NEURAL_PREDICTOR_BYTES

    html = "<html><head></head><body></body></html>"
    injected = _inject_kn_config(html, rom_sharing_enabled=True)
    assert '"neuralPredictor":' in injected
    assert model in injected

    # Instant kill-switch via env var
    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL", "off")
    assert get_neural_predictor_model() is None
    injected_off = _inject_kn_config(html, rom_sharing_enabled=True)
    assert '"neuralPredictor":' not in injected_off

    # Tampered SHA-256 is rejected
    monkeypatch.delenv("KN_ROLLBACK_NEURAL_MODEL", raising=False)
    bad = json.loads(MODEL_FILE.read_text(encoding="utf-8"))
    bad["sha256"] = "0" * 64
    bad_path = tmp_path / "bad_model.json"
    bad_path.write_text(json.dumps(bad), encoding="utf-8")
    assert get_neural_predictor_model(model_path=bad_path) is None

    # Valid custom env override works
    custom_raw = struct.pack("<692i", *([0] * 692))
    custom_b64 = base64.b64encode(custom_raw).decode("ascii")
    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL", custom_b64)
    assert get_neural_predictor_model() == custom_b64


def test_prod_profiler_parses_misprediction_lines() -> None:
    from train_neural_predictor import profile_from_lines

    lines = [
        f"MISPREDICTION slot=1 f={100 + i * 2} target={99 + i * 2} myF={102 + i * 2} "
        f"depth={(i % 4) + 1} btn_xor=0x{1 if i % 4 == 0 else 0:x} "
        f"lx_d={-80 if i % 3 == 0 else 16} ly_d=0 cx_d={80 if i % 5 == 0 else 0} cy_d=0"
        for i in range(40)
    ]
    prof = profile_from_lines(lines, source="unit-test", matches_sampled=2)
    assert prof.matches_sampled == 2
    assert prof.mispredictions_sampled == 40
    assert abs(sum(prof.depth_weights) - 1.0) < 0.01
    assert abs(sum(prof.gap_weights) - 1.0) < 0.01
    assert 0.15 < prof.button_change_rate < 0.35
    assert prof.cstick_activity_rate > 0.10
