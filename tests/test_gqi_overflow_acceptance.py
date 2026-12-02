"""Independent acceptance for Kaillera issue 480. Run from the repository root."""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from compare_gameplay_quality import compare
from evaluate_gameplay_quality import evaluate


def release(name, gap, forward_tps=18.519):
    q = dict(version=1, score=50, durationMs=6480, forwardTicks=120,
             forwardTps=18.519, applicationRttMs=40, forwardGapP95Ms=40,
             inputStallShare=0, replayStepsPerForwardTick=0, meanNormalStepMs=4)
    peer = dict(gameplayQuality=q, windowMs=6480, failedRollbacks=0, resyncs=0)
    metrics = {"host": copy.deepcopy(peer), "guest": copy.deepcopy(peer)}
    metrics["host"]["gameplayQuality"].update(forwardGapP95Ms=gap, forwardTps=forward_tps)
    hashes = dict(battleFramesCompared=120, battleCoverage=1, gameplayMismatches=0, gameStateMismatches=0)
    seeds = [1, 2, 3]
    return dict(version=2, quality_rig="synthetic", harness_commit="a", harness_changes_sha256="b",
                browser_builds={"host": "test", "guest": "test"}, fixtures={"rom_sha256": "synthetic"},
                trial_sources={"fixture": "identical"}, served_engine={"version": name, "sha256": {"engine": name}},
                battle_seconds=6.48, quality_windows=False, native_renderer=True, packet_relay=True,
                presentation_timing=False, input_timing=False, seeds=seeds, profiles={"wan": {}}, configs={"auto": {}},
                trials=[dict(profile="wan", config="auto", seed=s, exit=0, hashes=hashes, metrics=metrics) for s in seeds])


def labeled(before, after, component=None):
    target = dict(profile="wan", config="auto", role="host", component=component)
    case = dict(id="control", expected=[target] if component else [], baseline="a.json", candidate="b.json")
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "a.json").write_text(json.dumps(before))
        (root / "b.json").write_text(json.dumps(after))
        return evaluate([case], root)["cases"][0]["outcome"]


class OverflowRelease(unittest.TestCase):
    def test_equal_percentiles_with_different_overflow_maxima(self):
        a, b = release("a", 400), release("b", 2000)
        self.assertEqual(labeled(a, b, "forwardGapP95Ms"), "inconclusive")

    def test_uncertain_pacing_alone_cannot_confirm_a_quiet_negative(self):
        self.assertEqual(labeled(release("a", 400), release("b", 2000)), "inconclusive")

    def test_other_measured_components_still_detect_regressions(self):
        self.assertEqual(labeled(release("a", 400), release("b", 2000, 12), "forwardTps"), "detected")

    def test_exact_and_lower_bound_regressions_remain_detectable(self):
        for candidate in (55, 400):
            with self.subTest(candidate=candidate):
                self.assertEqual(labeled(release("a", 16), release("b", candidate), "forwardGapP95Ms"), "detected")

    def test_exact_quiet_window_remains_quiet(self):
        a, b = release("a", 25), release("b", 25)
        self.assertEqual(compare(a, b)["status"], "pass")
        self.assertEqual(labeled(a, b), "quiet")


if __name__ == "__main__":
    unittest.main()
