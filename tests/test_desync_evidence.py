"""Desync evidence must identify the compared game state and qualify its cause."""

from types import SimpleNamespace

from src.desync_evidence import GameplayChecks


def metrics(entries):
    checks = GameplayChecks()
    for entry in entries:
        msg = entry.get("msg")
        if isinstance(msg, str):
            checks.observe(msg, entry.get("slot"))
    return SimpleNamespace(
        mismatch_count=checks.mismatches,
        first_divergence_frame=checks.first_frame,
        last_clean_frame=checks.last_good,
        gameplay_diagnosis=checks.diagnosis(entries),
    )


def row(msg, slot=0):
    return {"f": 322, "slot": slot, "msg": msg}


def test_first_hash_check_uses_compared_frame_on_legacy_and_current_pages():
    result = metrics(
        [
            row("VERSION-MISMATCH expected=1 got=2"),
            row("[C] FATAL DELTA-RESTORE-MISMATCH"),
            row("RB-CHECK f=350 MISMATCH peer=0x1 local=0x2 lastGood=345 slot=0", 1),
            row("RB-CHECK f=300 MISMATCH peer=0x-1 local=0x-2 lastGood=295"),
            row("RB-CHECK f=300 MISMATCH peer=0x-2 local=0x-1 lastGood=310", 1),
        ]
    )
    assert (result.mismatch_count, result.first_divergence_frame, result.last_clean_frame) == (3, 300, 295)
    assert "Cause unconfirmed" in result.gameplay_diagnosis


def test_match_without_comparable_hashes_is_inconclusive():
    result = metrics([row("RB-CHECK f=300 UNCOMPARED slot=1 missing=peer"), row("RB-LIVE-MISMATCH f=300")])
    assert result.mismatch_count == 0 and result.first_divergence_frame is None
    assert "No comparable" in result.gameplay_diagnosis
    assert "1 gameplay-hash" in metrics([row("RB-CHECK f=300 MATCH hash=0x5 game=MATCH")]).gameplay_diagnosis


def test_skipped_rewind_must_cover_the_checked_frame_and_the_right_peer_direction():
    check = row("RB-CHECK f=300 MISMATCH peer=0x1 local=0x2 lastGood=280 slot=1")
    skip = row("[C] DEEP-MISPREDICT-SKIP slot=1 f=280 target=285 myF=303 depth=18")
    result = metrics([skip, check])
    assert "Suspected cause: P0 skipped a correction for P1 targeting frame 285" in result.gameplay_diagnosis
    for other in (
        {**skip, "slot": 1},
        row(skip["msg"].replace("slot=1", "slot=2")),
        row(skip["msg"].replace("target=285", "target=300")),
        row(skip["msg"].replace("myF=303", "myF=298")),
    ):
        assert "Cause unconfirmed" in metrics([other, check]).gameplay_diagnosis
    assert "Cause unconfirmed" in metrics([check, skip]).gameplay_diagnosis
    for cut in (row("[C] kn_set_frame: 280"), row("C-LOG-DROPPED n=1")):
        assert "Cause unconfirmed" in metrics([skip, cut, check]).gameplay_diagnosis
    assert "Cause unconfirmed" in metrics([{**skip, "seq": 21}, {**check, "seq": 0}]).gameplay_diagnosis


def test_reciprocal_hashes_are_independent_log_evidence_for_the_first_compared_frame():
    a = row("RB-CHECK f=300 MISMATCH peer=0x-2 local=0x1 lastGood=280 slot=1", 0)
    b = row("RB-CHECK f=300 MISMATCH peer=0x1 local=0xfffffffe lastGood=280 slot=0", 1)
    text = metrics([b, a]).gameplay_diagnosis
    assert "P0 and P1 logged reversed local and remote hash values at that frame" in text
    assert "Cause unconfirmed" in text
    for invalid in (
        [a, {**b, "slot": 0}],
        [a, {**b, "msg": b["msg"].replace("slot=0", "slot=3")}],
        [a, {**b, "msg": b["msg"].replace("slot=0", "slot=7")}],
        [a, {**b, "msg": b["msg"].replace("0x1 ", "0x-ffffffff ")}],
        [a, {**b, "msg": b["msg"].replace("0x1 ", "0x1x ")}],
        [a, {**b, "msg": b["msg"].replace("f=300", "f=301")}],
        [a, b, row(b["msg"].replace("peer=0x1", "peer=0x3"), 1)],
        [a, b, row("RB-CHECK f=250 MISMATCH peer=0x5 local=0x6", 3)],
    ):
        assert "logged reversed" not in metrics(invalid).gameplay_diagnosis


def test_conflicting_targeted_observation_cannot_be_replaced_by_a_legacy_hash():
    legacy = row("RB-CHECK f=300 MISMATCH peer=0x2 local=0x1", 0)
    targeted = row("RB-CHECK f=300 MISMATCH peer=0x4 local=0x1 slot=1", 0)
    reciprocal = row("RB-CHECK f=300 MISMATCH peer=0x1 local=0x2 slot=0", 1)

    for observations in (
        [legacy, targeted],
        [targeted, legacy],
        [legacy, targeted, {**legacy, "msg": legacy["msg"] + " slot=1"}],
    ):
        result = metrics([*observations, reciprocal])
        assert result.first_divergence_frame == 300
        assert "logged reversed" not in result.gameplay_diagnosis


def test_legacy_hash_cannot_identify_a_peer_in_a_mesh():
    legacy = row("RB-CHECK f=300 MISMATCH peer=0x2 local=0x1", 0)
    reciprocal = row("RB-CHECK f=300 MISMATCH peer=0x1 local=0x2 slot=0", 1)
    third = row("starting Rollback", 2)

    assert "logged reversed" not in metrics([legacy, reciprocal, third]).gameplay_diagnosis
    assert "logged reversed" not in metrics([legacy, reciprocal]).gameplay_diagnosis

    targeted = {**legacy, "msg": legacy["msg"] + " slot=1"}
    assert "logged reversed" in metrics([targeted, reciprocal, third]).gameplay_diagnosis


def test_two_available_logs_cannot_resolve_an_unaddressed_hash_report():
    unaddressed = row("RB-CHECK f=300 MISMATCH peer=0x2 local=0x1", 0)
    reciprocal = row("RB-CHECK f=300 MISMATCH peer=0x1 local=0x2 slot=0", 1)

    result = metrics([unaddressed, reciprocal])
    assert (result.mismatch_count, result.first_divergence_frame) == (2, 300)
    assert "Cause unconfirmed" in result.gameplay_diagnosis
    assert "logged reversed" not in result.gameplay_diagnosis
