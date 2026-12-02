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
    """Verify kn_neural_prediction.h + kn_cost_prediction.h in native C."""
    source = tmp_path / "test_predictors.c"
    program = tmp_path / "test_predictors"
    source.write_text(
        r"""
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define EMSCRIPTEN_KEEPALIVE

typedef struct {
    int buttons, lx, ly, cx, cy, present, frame;
} kn_input_t;

#include "kn_neural_prediction.h"
#include "kn_cost_prediction.h"

static void test_neural_validation_and_cstick_guard(void) {
    assert(kn_configure_neural_predictor(0) == 0);
    assert(!kn_neural_enabled);
    assert(kn_configure_neural_predictor(KN_NEURAL_WORDS - 1) == 0);

    int32_t *buf = kn_neural_predictor_buffer();
    memset(buf, 0, sizeof(int32_t) * KN_NEURAL_WORDS);
    int action_bias_offset = KN_NEURAL_HIDDEN * (KN_NEURAL_FEATURES + 1) + KN_POLICY_ACTIONS * KN_NEURAL_HIDDEN;
    /* Action 2 = center main stick; bias > KN_NEURAL_SCORE_MARGIN (1311). */
    buf[action_bias_offset + 2] = 5000;
    assert(kn_configure_neural_predictor(KN_NEURAL_WORDS) == 1);
    assert(kn_neural_enabled);

    const int last[5] = {0, 40, 0, 0, 0};
    const int prev[5] = {0, 20, 0, 0, 0};
    int pred[5] = {0, 60, 0, 0, 0};
    kn_neural_predict(1, 1, last, prev, pred);
    assert(pred[1] == 0);

    /* Action 8 = center C-stick; must be blocked when C-stick is held steady. */
    memset(buf, 0, sizeof(int32_t) * KN_NEURAL_WORDS);
    buf[action_bias_offset + 8] = 5000;
    assert(kn_configure_neural_predictor(KN_NEURAL_WORDS) == 1);
    const int held_c[5] = {0, 0, 0, 80, 0};
    int c_pred[5] = {0, 0, 0, 80, 0};
    kn_neural_predict(1, 1, held_c, held_c, c_pred);
    assert(c_pred[3] == 80);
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
    test_neural_validation_and_cstick_guard();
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
    from src.api.app import _neural_predictor_model
    from src.api.og import _inject_kn_config
    from src.neural_predictor import NEURAL_PREDICTOR_BYTES, get_neural_predictor_model

    monkeypatch.delenv("KN_ROLLBACK_NEURAL_MODEL", raising=False)
    model = get_neural_predictor_model()
    assert model is not None
    assert _neural_predictor_model() == model
    raw = base64.b64decode(model, validate=True)
    assert len(raw) == NEURAL_PREDICTOR_BYTES

    html = "<html><head></head><body></body></html>"
    injected = _inject_kn_config(html, rom_sharing_enabled=True, neural_predictor=model)
    assert '"neuralPredictor":' in injected
    assert model in injected

    # Instant kill-switch via env var
    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL", "off")
    assert get_neural_predictor_model() is None
    assert _neural_predictor_model() is None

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


def test_dynamic_real_synthetic_mix_and_contributor_split() -> None:
    from train_neural_predictor import (
        ADEQUATE_REAL_TRAIN,
        MAX_SYNTH_MATCHES,
        ProdProfile,
        choose_training_mix,
        profile_from_real_records,
        run_native_trainer,
        split_matches_by_contributor,
    )

    # 0 real -> pure synthetic
    assert choose_training_mix(0) == ("synthetic", MAX_SYNTH_MATCHES, 1)
    # Partial real -> dynamic hybrid blend filling remaining gap with 2x real weight
    mode, synth, weight = choose_training_mix(ADEQUATE_REAL_TRAIN // 2)
    assert mode == "hybrid"
    assert 18 <= synth <= 30
    assert weight == 2
    # Adequate real -> 100% real (0 synthetic)
    assert choose_training_mix(ADEQUATE_REAL_TRAIN) == ("real-only", 0, 1)

    # Contributor split keeps train and held-out strictly disjoint
    dummy_rec = (2, 1, 0, 80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 80, 0, 0, 0)
    matches = [
        (frozenset({"p1", "p2"}), [dummy_rec] * 100),
        (frozenset({"p3", "p4"}), [dummy_rec] * 100),
        (frozenset({"p5", "p6"}), [dummy_rec] * 200),
    ]
    tr, te = split_matches_by_contributor(matches)
    assert len(tr) == 300 and len(te) == 100

    # End-to-end hybrid native C training with real held-out evaluation:
    # Real records represent a held-dash transition (0 -> 80 -> 80) where stock dead-reckoning
    # overshoots to 83 while hold-last (action 1) gets 80 exact.
    real_recs = [(1, 1, 0, 80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 80, 0, 0, 0)] * 2500
    prof = profile_from_real_records(real_recs, matches_sampled=3)
    assert prof.source == "consented-training-store"
    assert isinstance(prof, ProdProfile)
    res = run_native_trainer(prof, real_train=real_recs, real_test=real_recs[:500], synth_matches=8, real_weight=2)
    assert res["real_train_samples"] > 0
    assert res["synth_train_samples"] > 0
    assert res["real_heldout"]["predictions"] == 500
    assert res["real_heldout"]["neural_steps"] < res["real_heldout"]["stock_steps"]


def test_fetch_verifies_tls_by_default_and_supports_insecure_opt_in(monkeypatch) -> None:
    import ssl
    import urllib.request

    import train_neural_predictor as trainer

    seen_contexts: list[ssl.SSLContext] = []

    class _FakeResp:
        status = 200

        def read(self) -> bytes:
            return b'{"ok": true}'

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req, *, context=None, timeout=None):
        assert context is not None
        seen_contexts.append(context)
        return _FakeResp()

    monkeypatch.setattr(urllib.request, "urlopen", _fake_urlopen)

    assert trainer._fetch_json("https://prod.example", "secret", "/admin/api/session-logs") == {"ok": True}
    assert seen_contexts[-1].verify_mode == ssl.CERT_REQUIRED
    assert seen_contexts[-1].check_hostname is True

    assert trainer._fetch_json(
        "https://localhost:27888", "secret", "/admin/api/session-logs", insecure=True
    ) == {"ok": True}
    assert seen_contexts[-1].verify_mode == ssl.CERT_NONE
    assert seen_contexts[-1].check_hostname is False


def test_load_prod_profile_uses_session_logs_export(monkeypatch) -> None:
    import train_neural_predictor as trainer

    requested_paths: list[str] = []
    jsonl_body = "\n".join(
        [
            json.dumps({"_kind": "meta", "id": 7, "match_id": "m1"}),
            *(
                json.dumps(
                    {
                        "msg": (
                            f"MISPREDICTION slot=1 f={100 + i * 2} target={99 + i * 2} "
                            f"myF={102 + i * 2} depth={(i % 4) + 1} btn_xor=0x{1 if i % 4 == 0 else 0:x} "
                            f"lx_d={-80 if i % 3 == 0 else 16} ly_d=0 cx_d={80 if i % 5 == 0 else 0} cy_d=0"
                        )
                    }
                )
                for i in range(30)
            ),
        ]
    )

    def _fake_fetch_text(base, key, path, timeout=15, *, insecure=False):
        requested_paths.append(path)
        if path.startswith("/admin/api/session-logs?"):
            return json.dumps({"entries": [{"id": 7, "match_id": "m1"}]})
        if path == "/admin/api/session-logs/7/export?format=jsonl":
            return jsonl_body
        return None

    monkeypatch.setattr(trainer, "_fetch_text", _fake_fetch_text)

    prof = trainer.load_prod_profile("https://prod.example", "key", None, max_matches=5)
    assert requested_paths == [
        "/admin/api/session-logs?mode=rollback&limit=5",
        "/admin/api/session-logs/7/export?format=jsonl",
    ]
    assert prof.matches_sampled == 1
    assert prof.mispredictions_sampled == 30
