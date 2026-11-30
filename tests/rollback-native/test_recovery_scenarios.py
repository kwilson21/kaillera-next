"""The generated schedules exercise the same engine entry points as the page."""

import json

import pytest
import recovery_scenarios as lab

TICK = lab.Action("tick")
CHECKPOINT = [TICK, lab.Action("resync", 1), TICK]
PREEMPT = [TICK] * 6 + [lab.Action("input", 4, 2), TICK, lab.Action("input", 5, 1)] + [TICK] * 3


@pytest.mark.parametrize("actions", (CHECKPOINT, PREEMPT), ids=("host-state-after-rewind", "preempted-live-frontier"))
def test_reduced_historical_schedule(lib, actions):
    assert lab.run_schedule(lib, actions)[0] is None


def test_host_rewind_after_a_completed_replay(lib):
    # Leaving the native restore notice pending makes the next backward host
    # jump look like a continuation of the replay that just finished.
    actions = [TICK] * 3 + [lab.Action("input", 2), TICK, lab.Action("resync", 3), TICK, lab.Action("resync", 1), TICK]
    assert lab.run_schedule(lib, actions)[0] is None


def test_seeded_three_player_schedules(lib):
    result = lab.campaign(lib, seed=24, trials=64)
    assert not result["findings"], json.dumps(result, indent=2)


def test_equal_reduction_chunks_do_not_replay_the_same_candidate(monkeypatch):
    attempts = []

    def run(_, actions):
        attempts.append(len(actions))
        return None, 0, set()

    monkeypatch.setattr(lab, "run_schedule", run)
    assert lab.minimize(None, [TICK] * 6, "needs-all-six") == [TICK] * 6
    assert attempts == [3, 5]


def test_reduction_reuses_only_exact_prefixes_of_the_same_native_execution(monkeypatch):
    first = lab.Action("input", 1, 2)
    second = lab.Action("resync", 2)
    original = [first, TICK, second, TICK]
    attempts = []

    def run(_lib, actions):
        attempts.append(list(actions))
        if first in actions and second in actions:
            return "target", actions.index(second), set()
        return None, len(actions), set()

    monkeypatch.setattr(lab, "run_schedule", run)
    assert lab.minimize(None, original, "target", first_failure=2) == [first, second]
    accepted = attempts.index([first, second, TICK])  # changed the executed prefix
    assert [first, TICK] not in attempts[:accepted]  # prefix of the original before failure
    assert [first, second] not in attempts  # shorter prefix still includes failure


def test_minimizer_preserves_the_same_failure(monkeypatch):
    first = lab.Action("input", 1, 2)
    second = lab.Action("resync", 2)

    def run(_lib, actions):
        if first in actions and second in actions and actions.index(first) < actions.index(second):
            return "target", actions.index(second), set()
        return "different", 0, set()

    monkeypatch.setattr(lab, "run_schedule", run)
    assert lab.minimize(None, [TICK, first, TICK, second, TICK], "target") == [first, second]


def test_directed_schedules_preserve_trial_budget_and_uniform_control():
    import random

    for ordinal in range(1, 9):
        planned = lab.contract_schedule(random.Random(52), ordinal)
        assert len(planned) == 32
        assert planned == lab.contract_schedule(random.Random(52), ordinal)
        if ordinal % 4 == 0:
            assert planned == lab.random_schedule(random.Random(52))
    first = lab.contract_schedule(random.Random(52), 1)
    assert first[:3] == [TICK, lab.Action("resync", 1), TICK]
    nested = lab.contract_schedule(random.Random(52), 2)
    earlier, later = [action for action in nested if action.kind == "input"][:2]
    assert earlier.slot != later.slot and earlier.offset < later.offset
    assert earlier.offset == 3 and nested.index(earlier) == later.offset + 1


def test_first_finding_replays_before_stopping(monkeypatch):
    observed = []

    def run(_, actions):
        observed.append(actions)
        return "contract", 0, set()

    monkeypatch.setattr(lab, "run_schedule", run)
    monkeypatch.setattr(lab, "minimize", lambda _, actions, signature, *, first_failure: actions)
    result = lab.campaign(None, 912, 8, directed=True, first_only=True)
    assert result["executed_trials"] == 1
    assert observed == [observed[0], observed[0][:1]]
