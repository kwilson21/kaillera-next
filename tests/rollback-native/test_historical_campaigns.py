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
