"""Smoke test for the rollback diagnostic and runtime knob APIs (`window.knDiag`).

Verifies that `play.html` exposes the interactive diagnostic methods (`netsim`,
`setTransport`, `replayBisect`, `replaySelfTest`) when `kn-debug=1` / `?knDiag=1`
is enabled. Does not boot a ROM; WASM core exports are covered by the native C
and real-ROM rollback suites.

Run: pytest tests/test_rollback_fixes_smoke.py -v
"""


def test_rollback_fixes_smoke(page, server_url, room):
    """Load play.html with diagnostics enabled and verify knDiag runtime knobs."""
    url = f"{server_url}/play.html?room={room}&host=1&name=SmokeBot&mode=rollback&knDiag=1"
    page.goto(url, wait_until="domcontentloaded", timeout=15000)

    page.wait_for_function(
        "typeof window.KNShared !== 'undefined' && typeof window.KNState !== 'undefined' && typeof window.knDiag !== 'undefined'",
        timeout=10000,
    )

    # Check 1: knDiag is wired up with the interactive methods
    api_check = page.evaluate(
        """() => ({
            hasReplaySelfTest: typeof window.knDiag?.replaySelfTest === 'function',
            hasReplayBisect: typeof window.knDiag?.replayBisect === 'function',
            hasNetsim: typeof window.knDiag?.netsim === 'function',
            hasSetTransport: typeof window.knDiag?.setTransport === 'function',
            knDiagKeys: Object.keys(window.knDiag || {}),
        })"""
    )
    assert api_check["hasNetsim"], "knDiag.netsim missing"
    assert api_check["hasSetTransport"], "knDiag.setTransport missing"
    assert api_check["hasReplayBisect"], "knDiag.replayBisect missing"
    assert api_check["hasReplaySelfTest"], "knDiag.replaySelfTest missing"

    # Check 2: setTransport returns expected values and rejects invalid input
    set_result = page.evaluate(
        """() => {
            const r1 = window.knDiag.setTransport('unreliable');
            const r2 = window.knDiag.setTransport('reliable');
            const r3 = window.knDiag.setTransport(null);
            const r4 = window.knDiag.setTransport('garbage');
            return { r1, r2, r3, r4 };
        }"""
    )
    assert set_result["r1"] == "unreliable"
    assert set_result["r2"] == "reliable"
    assert set_result["r3"] is None
    assert set_result["r4"] is None

    # Check 3: netsim accepts spec, reports state, and can be disabled
    netsim_result = page.evaluate(
        """() => {
            const before = window.knDiag.netsim();
            const enabled = window.knDiag.netsim({ jitterMs: 50, dropPct: 2 });
            const after = window.knDiag.netsim();
            const disabled = window.knDiag.netsim(null);
            const final = window.knDiag.netsim();
            return { before, enabled, after, disabled, final };
        }"""
    )
    assert netsim_result["before"] is None, "netsim should not be active by default"
    assert netsim_result["enabled"]["jitterMs"] == 50
    assert netsim_result["enabled"]["dropPct"] == 2
    assert netsim_result["after"]["jitterMs"] == 50
    assert netsim_result["disabled"] is None
    assert netsim_result["final"] is None
