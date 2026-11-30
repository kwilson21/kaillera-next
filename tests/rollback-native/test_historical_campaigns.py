import historical_campaigns
import pytest
from historical_campaigns import summarize


def test_budget_counts_distinct_repaired_causes_and_censors_absent_controls():
    def row(seed, fix, confirmed):
        return {
            "seed": seed,
            "repair": fix,
            "confirmed_seconds": confirmed,
            "campaign_clock_seconds": 0.1,
            "censored_seconds": 0.01,
        }

    report = summarize([row(1, "a", 0.02), row(1, "b", None), row(2, "a", 0.03), row(2, "b", 0.06)])
    assert report["distinct_repairs"] == ["a", "b"]
    assert report["first_confirmation_seconds_by_repair"] == {"a": 0.02, "b": 0.16}
    assert report["seed_reproductions"] == 3
    assert report["budgets_ms"][50]["mean_distinct_repairs_per_campaign"] == 1
    assert report["budgets_ms"][50]["mean_censored_confirmation_ms_by_repair"] == {
        "a": 25,
        "b": 50,
    }


@pytest.mark.parametrize(
    ("outcomes", "matched"),
    [
        (("forward-before-live-frontier", None, None), True),
        ((None, None, None), False),
        (("forward-before-live-frontier", "different-violation", None), False),
        (("forward-before-live-frontier", None, "different-violation"), False),
    ],
)
def test_incidental_failure_needs_its_own_affected_repaired_and_current_controls(monkeypatch, outcomes, matched):
    revisions = ("b85bd25f", "1aaad8b6", "current")
    controls = dict(zip(revisions, outcomes, strict=True))
    witness = {"actions": [("tick", 0, 1)]}

    def replay(lib, family, finding):
        assert family == "recovery" and finding is witness
        return controls[lib]

    monkeypatch.setattr(historical_campaigns, "_replay", replay)
    libraries = {revision: revision for revision in revisions}
    attribution = historical_campaigns.attribute_incidental_failure(
        libraries, "recovery", "forward-before-live-frontier", witness
    )
    assert attribution == {
        "repair": "1aaad8b6",
        "controls": controls,
        "matched": matched,
    }
    assert not historical_campaigns.attribute_incidental_failure(libraries, "recovery", "unknown", witness)["matched"]


@pytest.mark.parametrize("has_target_failure", [False, True])
def test_history_scores_only_after_complete_fixed_search(monkeypatch, tmp_path, has_target_failure):
    timeline = "stale-saved-timeline"
    frontier = "forward-before-live-frontier"
    trace = {"cpu_seconds_to_discovery": 0.001, "actions": [("tick", 0, 1)]}
    repairs = historical_campaigns.HISTORY[:2]
    monkeypatch.setattr(historical_campaigns, "HISTORY", repairs)
    revisions = {rev for _, old, repaired, _ in repairs for rev in (old, repaired)} | {"current"}
    for revision in revisions:
        (tmp_path / f"{revision}-O2.so").write_bytes(revision.encode())
    monkeypatch.setattr(historical_campaigns.ctypes, "CDLL", lambda path: path.rsplit("/", 1)[-1].split("-")[0])

    def search(lib, _family, _seed, _directed, *, first_only=True):
        findings = {}
        if lib == "fc0b93d6":
            assert not first_only
            findings[frontier] = trace
            if has_target_failure:
                findings[timeline] = trace
        return {"findings": findings, "cpu_seconds": 0.001}

    monkeypatch.setattr(historical_campaigns, "_search", search)
    monkeypatch.setattr(
        historical_campaigns, "_replay", lambda lib, _family, _witness: frontier if lib == "b85bd25f" else None
    )
    result = historical_campaigns.compare_history(tmp_path, tmp_path / "current-O2.so", 1, 1, False)
    assert result["invalid_seeds"] == ([1] if has_target_failure else [])
    assert bool(result["summary"]) is not has_target_failure
    assert all(row["fixed_attribution"][0]["witness"] == trace for row in result["rows"] if row["repair"] == "fc0b93d6")
