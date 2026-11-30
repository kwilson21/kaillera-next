"""A replay runs a confirmed input's real value after the input ring wraps
(specs/stale_prediction_flag.qnt).

The remote input ring is reused every 256 frames. A prediction of frame X
whose real input never reaches the engine (the page drops inputs older than
a resync's settled point) leaves the prediction flag set at X % 256. The
real input of X + 256 then arrives on time and is stored in the same entry.
The replay branch of kn_pre_tick read the bare flag, took that real input
for an unconfirmed prediction and replayed the frame with a new guess
instead. These run the real engine (build/kn_rollback/kn_rollback.c) against
fake_core.c, which records what each controller was given, on both state
backends.

Each case is one of the model's scenario tests."""

from __future__ import annotations

import json
import random

import pytest
from input_arrival_scenarios import (
    BACKENDS,
    DELAY_FRAMES,
    REMOTE,
    RING,
    ArrivalWindow,
    arrival_campaign,
    choose_window,
    play,
    start,
    tick,
)

LATE = 265
ON_TIME = LATE + 1
PRESSED, RELEASED, LATE_VALUE = 0x10, 0, 0x1


def run(lib, never_fed: int | None) -> dict[int, tuple[str, int]]:
    """Every remote input arrives on time except `never_fed` (predicted, never
    verified) and LATE (held back). ON_TIME arrives as PRESSED before it is
    predicted, three more as RELEASED, then LATE arrives and differs from its
    prediction, so the engine rolls back over the frame that applied
    ON_TIME."""
    ran: dict[int, tuple[str, int]] = {}
    lib.kn_feed_input(REMOTE, 0, 0, 0, 0, 0, 0)
    while lib.kn_get_frame() < ON_TIME:
        frame = lib.kn_get_frame()
        if frame not in (never_fed, LATE):
            lib.kn_feed_input(REMOTE, frame, RELEASED, 0, 0, 0, 0)
        tick(lib, ran)
    lib.kn_feed_input(REMOTE, ON_TIME, PRESSED, 0, 0, 0, 0)
    tick(lib, ran)
    for later in range(ON_TIME + 1, ON_TIME + 4):
        lib.kn_feed_input(REMOTE, later, RELEASED, 0, 0, 0, 0)
        tick(lib, ran)
    assert ran[ON_TIME + DELAY_FRAMES] == ("forward", PRESSED)
    assert lib.kn_get_rollback_count() == 0
    lib.kn_feed_input(REMOTE, LATE, LATE_VALUE, 0, 0, 0, 0)
    while tick(lib, ran) == 2 or lib.kn_get_frame() < ON_TIME + 6:
        pass
    assert lib.kn_get_rollback_count() == 1
    assert lib.kn_get_failed_rollbacks() == 0
    return ran


@pytest.fixture(params=sorted(BACKENDS))
def backend(request):
    return request.param


def test_a_replay_runs_the_real_input_of_an_entry_a_stale_prediction_flagged(lib, backend):
    # staleFlagTest: frame 10's input is predicted and never arrives, so the
    # flag stays set at index 10; ON_TIME (266 = 10 + 256) is stored there.
    assert ON_TIME % RING == 10
    start(lib, backend)
    try:
        ran = run(lib, never_fed=10)
        assert ran[ON_TIME + DELAY_FRAMES] == ("replay", PRESSED)
    finally:
        lib.kn_rollback_shutdown()


def test_a_replay_runs_the_real_input_when_every_prediction_was_verified(lib, backend):
    # everyPredictionVerifiedTest: the control.
    start(lib, backend)
    try:
        ran = run(lib, never_fed=None)
        assert ran[ON_TIME + DELAY_FRAMES] == ("replay", PRESSED)
    finally:
        lib.kn_rollback_shutdown()


def test_seeded_ring_reuse_windows_preserve_every_confirmed_input(lib):
    report = arrival_campaign(lib, seed=2001, trials=4, guided=True)
    assert not report["findings"], json.dumps(report, indent=2)


def test_minimized_confirmed_input_after_wrap(lib):
    _, failed = play(lib, ArrivalWindow(missing=(63,), late=316, hold=6, input_seed=2443440214))
    assert failed is None


def test_ring_selection_uses_observed_predictions_and_preserves_the_control():
    for seed in range(8):
        case, select = choose_window(random.Random(seed), guided=True)
        control, uniform = choose_window(random.Random(seed), guided=False)
        assert case == control
        assert select([]) == uniform([21]) == case.late
        late = select([21])
        assert late < 21 + RING <= late + case.hold - DELAY_FRAMES - 1
