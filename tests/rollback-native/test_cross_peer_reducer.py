import cross_peer_campaign as lab


def test_campaign_reduces_the_same_failure_and_replays_it(monkeypatch):
    actions = [["host-hle", 9], ["host-word", 1], ["transfer", 1]]

    def run(_revision, _seed, trace=None):
        trace = actions if trace is None else trace
        failure = "cross-peer-hle" if actions[0] in trace and actions[2] in trace else None
        return {
            "seed": _seed,
            "actions": trace,
            "failure": failure,
            "index": trace.index(actions[2]) if failure else len(trace),
        }

    monkeypatch.setattr(lab, "run", run)
    monkeypatch.setattr(lab, "search_probes", lambda revision, seeds, **_: [run(revision, seeds[0])])
    report = lab.campaign("historical", 31001)
    assert report["reduced"] == [actions[0], actions[2]]
