"""Exercise the opt-in stick predictor without loading an emulator."""

import subprocess
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2] / "build" / "kn_rollback"


def test_stick_motion_requires_local_evidence_and_preserves_buttons(tmp_path):
    source = tmp_path / "stick.c"
    program = tmp_path / "stick"
    source.write_text(
        """
#include <assert.h>
typedef struct {
    int buttons, lx, ly, cx, cy, present, frame;
} kn_input_t;
#include "kn_cost_prediction.h"

static int predict(kn_cost_history *history, int tag, int older_buttons,
                   int last_x, int horizon) {
    kn_input_t older = {older_buttons, 20, 0, 0, 0, 1, tag - horizon - 2};
    kn_input_t previous = {2, 30, 0, 0, 0, 1, tag - horizon - 1};
    kn_input_t last = {2, last_x, 0, 0, 0, 1, tag - horizon};
    kn_input_t guess = {2, 42, 0, 0, 0, 1, tag};
    kn_cost_predict(history, tag, &last, &previous, &older, &guess);
    assert(guess.buttons == 2);
    return guess.lx;
}

int main(void) {
    kn_cost_history learned = {0}, other = {0}, loss = {0};
    for (int tag = 100; tag < 112; tag++) {
        kn_input_t motion = {2, 50, 0, 0, 0, 1, tag};
        kn_input_t baseline = {2, 42, 0, 0, 0, 1, tag};
        assert(predict(&learned, tag, 2, 40, 1) == 42);
        assert(predict(&loss, tag, 2, 40, 1) == 42);
        kn_cost_observe(&learned, tag, 1, &motion);
        kn_cost_observe(&loss, tag, 7, &baseline);
    }
    assert(predict(&learned, 112, 2, 40, 1) == 50);
    assert(predict(&loss, 112, 2, 40, 1) == 42);
    assert(predict(&other, 112, 2, 40, 1) == 42);
    assert(predict(&learned, 113, 3, 40, 1) == 42);
    assert(predict(&learned, 114, 2, 41, 1) == 42);
    assert(predict(&learned, 115, 2, 40, 2) == 42);
    return 0;
}
"""
    )
    subprocess.run(["cc", "-std=c11", "-Werror", "-I", SOURCE, source, "-o", program], check=True)
    subprocess.run([program], check=True)
