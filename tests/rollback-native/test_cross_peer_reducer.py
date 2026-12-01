from contextlib import contextmanager

import cross_peer_campaign as lab


def test_campaign_reduces_the_same_failure_and_replays_it(monkeypatch):
    actions = [["host-hle", 9], ["host-word", 1], ["transfer", 1]]

    @contextmanager
    def replay_session(revision):
        assert revision == "historical"

        def request(seed, trace=None, *, directed=False):
            if seed == 31001:
                assert trace is None
                return {"failure": None}, 0.0
            assert seed == 31002
            trace = actions if trace is None else trace
            failure = "cross-peer-hle" if actions[0] in trace and actions[2] in trace else None
            return {
                "seed": seed,
                "actions": trace,
                "failure": failure,
                "index": trace.index(actions[2]) if failure else len(trace),
            }, 0.0

        yield request

    monkeypatch.setattr(lab, "replay_session", replay_session)
    report = lab.campaign("historical", 31001, trials=3)
    assert report["executed_trials"] == 2
    assert report["seed"] == 31002
    assert report["reduced"] == [actions[0], actions[2]]
