"""Retention tiers: which matches get flagged (kept until resolved).

Run: cd server && uv run --extra dev pytest ../tests/test_retention.py -q
"""

import json
from unittest.mock import AsyncMock

import pytest
from db_test_support import FAKE_TOKEN, FakeD1, run_async


def _e(msg, slot=0, f=100):
    return {"slot": slot, "f": f, "msg": msg}


# ── classify_entries ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("msg", "signal"),
    [
        ("REPLAY-NORUN f=10 rbFrame=8", "REPLAY-NORUN"),
        ("RB-INVARIANT-VIOLATION kind=x", "RB-INVARIANT-VIOLATION"),
        ("STEP-THREW branch=normal f=10 RuntimeError: memory access out of bounds", "STEP-THREW"),
        ("FATAL-CORE-ABORT branch=normal f=10 WASM core trapped", "FATAL-CORE-ABORT"),
        ("FATAL-RING-STALE f=10 ring[3]=7", "FATAL-RING-STALE"),
        ("RB-LIVE-MISMATCH f=10 ring=0x1 live=0x2", "RB-LIVE-MISMATCH"),
        ("TICK-STUCK severity=warn f=10 stuckMs=5000", "TICK-STUCK"),
        ("RB-INPUT-STALL-TIMEOUT f=10 apply=9 slot=1", "RB-INPUT-STALL-TIMEOUT"),
        ("PEER-PHANTOM slot=2 reason=gone", "PEER-PHANTOM"),
        ("LOCAL-FREEZE f=10 gap=900ms", "LOCAL-FREEZE"),
        ("RB-CHECK f=10 MISMATCH peer=0x1 local=0x2 lastGood=5", "RB-CHECK-MISMATCH"),
        # Exact strings the client and the C engine emit:
        ("RB-INVARIANT-FIXUP f=10 replayDepth=3 x", "RB-INVARIANT-FIXUP"),
        ("[C] FATAL-RING-STALE slot=1 f=10 myF=12 depth=2 ring[3]=7", "FATAL-RING-STALE"),
        ("[C] FATAL DELTA-RESTORE-MISMATCH idx=1 target_frame=10", "FATAL"),
        ("[C] FATAL: failed to allocate ring slot 2", "FATAL"),
    ],
)
def test_each_signal_flags(msg, signal):
    from src.retention import classify_entries

    reasons = classify_entries([_e("TICK f=1"), _e(msg, slot=1, f=42)])
    assert reasons == [{"signal": signal, "count": 1, "slot": 1, "first_f": 42}]


@pytest.mark.parametrize(
    "msg",
    [
        "RB-CHECK f=10 STALE (frame not in ring) peer=0x1",  # not a desync
        "RB-CHECK f=10 UNCOMPARED slot=1 missing=peer hash=0x1",  # no counterpart: not a desync
        "RB-LEGACY-CHECK slot=1: peer sends unconfirmed hashes (older page); not compared",
        "VISUAL-FREEZE failed count=1 Error: x",  # the detector failing, not a freeze
        "note: TICK-STUCK mentioned mid-message",  # tag must be the first word
        "INPUT-OOR slot=1 recvF=5 myF=9",  # one OOR is not a storm
    ],
)
def test_non_signals_do_not_flag(msg):
    from src.retention import classify_entries

    assert classify_entries([_e(msg)]) == []


def test_input_oor_flags_at_20_on_one_slot():
    from src.retention import classify_entries

    nineteen = [_e(f"INPUT-OOR slot=1 recvF={i}", slot=1, f=i) for i in range(19)]
    assert classify_entries(nineteen) == []
    twenty = nineteen + [_e("INPUT-OOR slot=1 recvF=99", slot=1, f=99)]
    assert classify_entries(twenty) == [{"signal": "INPUT-OOR-STORM", "count": 20, "slot": 1, "first_f": 0}]


def test_input_oor_is_counted_per_slot():
    from src.retention import classify_entries

    split = [_e("INPUT-OOR x", slot=i % 2, f=i) for i in range(30)]  # 15 per slot
    assert classify_entries(split) == []


def test_repeats_are_counted_with_the_first_frame():
    from src.retention import classify_entries

    entries = [_e("TICK-STUCK a", f=300), _e("TICK-STUCK b", f=100), _e("TICK-STUCK c", f=200)]
    assert classify_entries(entries) == [{"signal": "TICK-STUCK", "count": 3, "slot": 0, "first_f": 100}]


_CONFIRMED = "KNDesync confirmed frame={f} field=rng slot=g streak=3 trigger=confirmed phase=22"


def test_kndesync_confirmed_flags():
    from src.retention import classify_entries

    reasons = classify_entries([_e("TICK f=1"), _e(_CONFIRMED.format(f=19212), slot=1, f=19230)])
    assert reasons == [{"signal": "KNDESYNC-CONFIRMED", "count": 1, "slot": 1, "first_f": 19230}]


def test_kndesync_confirmed_counts_with_the_first_frame():
    from src.retention import classify_entries

    entries = [
        _e(_CONFIRMED.format(f=480), slot=1, f=500),
        _e("KNDesync confirmed frame=280 field=stocks slot=0 streak=3 trigger=confirmed phase=22", slot=0, f=300),
        _e(_CONFIRMED.format(f=380), slot=1, f=400),
    ]
    assert classify_entries(entries) == [{"signal": "KNDESYNC-CONFIRMED", "count": 3, "slot": 1, "first_f": 300}]


@pytest.mark.parametrize(
    "msg",
    [
        "KNDesync suspect frame=19212 field=rng slot=g trigger=flag phase=22",  # single-frame suspect does not flag
        "KNDesync suspect frame=300 field=heartbeat slot=g trigger=heartbeat",
        "KNDesync init mode=A",
        "KNDesync confirm window=8",
        "KNDesync capture frame=310 suspect=300 field=rng slot=g",
        "KNDesync capture skipped: suspect frame=300 raised at tick=320, past its capture frame",
        "KNDesync capture dropped: frame=310 was never ticked (now 330)",
        "KNDesync address map=SSB64",
        "KNDesync disabled: core missing exports _kn_x",
        "KNDesync dropped a malformed digest from peer-1",
    ],
)
def test_other_kndesync_lines_do_not_flag(msg):
    from src.retention import classify_entries

    assert classify_entries([_e(msg)]) == []


# ── db.flag_match ────────────────────────────────────────────────────────────


async def _open(tmp_path, d1=False):
    import src.db as db
    from src.blobstore import LocalBlobStore
    from src.dbbackend.d1 import D1Backend

    backend = D1Backend("acct", "db", FAKE_TOKEN, transport=FakeD1().transport()) if d1 else None
    await db.init_db(None if d1 else str(tmp_path / "kn.db"), backend=backend, blobs=LocalBlobStore(tmp_path / "b"))
    return db


async def _row(db, match_id):
    rows = await db.query("SELECT tier, flag_reasons, room FROM match_retention WHERE match_id = ?", (match_id,))
    return {**rows[0], "flag_reasons": json.loads(rows[0]["flag_reasons"])} if rows else None


@pytest.mark.parametrize("d1", [False, True], ids=["sqlite", "d1"])
def test_flag_match_sets_tier_and_merges_idempotently(tmp_path, d1):
    async def scenario():
        db = await _open(tmp_path, d1)
        try:
            await db.register_match("m1", "ROOM1")
            reasons = [{"signal": "TICK-STUCK", "count": 3, "slot": 0, "first_f": 100}]
            await db.flag_match("m1", reasons)
            await db.flag_match("m1", reasons)  # same classification again: no double count
            await db.flag_match("m1", [{"signal": "feedback", "count": 1, "feedback_id": 7}])
            return await _row(db, "m1")
        finally:
            await db.close_db()

    row = run_async(scenario())
    assert row["tier"] == "flagged"
    assert row["flag_reasons"] == [
        {"signal": "TICK-STUCK", "count": 3, "slot": 0, "first_f": 100},
        {"signal": "feedback", "count": 1, "feedback_id": 7},
    ]


def test_flag_match_never_creates_a_row(tmp_path):
    """Callers pass client-chosen ids; a row would reopen uploads for them."""

    async def scenario():
        db = await _open(tmp_path)
        try:
            await db.flag_match("made-up", [{"signal": "client-wasm-fail", "count": 1}])
            return await _row(db, "made-up"), await db.match_accepts_uploads("made-up", "ROOM1")
        finally:
            await db.close_db()

    assert run_async(scenario()) == (None, False)


def test_flag_match_skips_a_match_being_deleted(tmp_path):
    async def scenario():
        db = await _open(tmp_path)
        try:
            await db.register_match("m1", "ROOM1")
            await db.execute_write("UPDATE match_retention SET deleting_at = datetime('now') WHERE match_id = 'm1'", ())
            await db.flag_match("m1", [{"signal": "TICK-STUCK", "count": 1}])
            return await _row(db, "m1")
        finally:
            await db.close_db()

    assert run_async(scenario())["tier"] == "normal"


def test_find_match_for_feedback_uses_the_rooms_recent_match(tmp_path):
    async def scenario():
        db = await _open(tmp_path)
        try:
            await db.register_match("older", "ROOM1")
            await db.execute_write(
                "UPDATE match_retention SET created_at = datetime('now', '-2 hours'), ended_at = datetime('now', '-90 minutes') WHERE match_id = 'older'",
                (),
            )
            await db.register_match("current", "ROOM1")
            return await db.find_recent_match("ROOM1"), await db.find_recent_match("NOPE")
        finally:
            await db.close_db()

    assert run_async(scenario()) == ("current", None)


# ── Hooks ────────────────────────────────────────────────────────────────────


@pytest.fixture
def http(monkeypatch):
    from fastapi.testclient import TestClient

    import src.db as db
    from src.api import app as appmod

    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    monkeypatch.setitem(appmod.rooms, "ROOM1", object())  # client events need a live room
    flag = AsyncMock()
    monkeypatch.setattr(db, "flag_match", flag)
    monkeypatch.setattr(db, "insert_client_event", AsyncMock(return_value=1))
    monkeypatch.setattr(db, "insert_feedback", AsyncMock(return_value=11))
    monkeypatch.setattr(db, "find_recent_match", AsyncMock(return_value="m-room"))
    monkeypatch.setattr(db, "match_accepts_uploads", AsyncMock(return_value=True))
    return TestClient(appmod.create_app()), flag


def _event(client, body, room="ROOM1"):
    from src.api.signaling import make_upload_token

    return client.post(f"/api/client-event?room={room}&token={make_upload_token(room)}", json=body)


def test_crash_event_for_a_match_outside_this_room_does_not_flag(http, monkeypatch):
    import src.db as db

    client, flag = http
    monkeypatch.setattr(db, "match_accepts_uploads", AsyncMock(return_value=False))
    r = _event(client, {"type": "wasm-fail", "msg": "x", "meta": {"match_id": "made-up"}})
    assert r.status_code == 200
    flag.assert_not_awaited()


def test_wasm_crash_event_flags_its_match(http):
    client, flag = http
    r = _event(client, {"type": "wasm-fail", "msg": "RuntimeError: unreachable", "meta": {"match_id": "m1"}, "slot": 1})
    assert r.status_code == 200
    flag.assert_awaited_once()
    match_id, reasons = flag.await_args.args[:2]
    assert match_id == "m1"
    assert reasons[0]["signal"] == "client-wasm-fail" and reasons[0]["slot"] == 1
    import src.db as db

    db.match_accepts_uploads.assert_awaited_once_with("m1", "ROOM1")


def test_other_client_events_and_events_without_a_match_do_not_flag(http):
    """'unhandled' carries browser noise (extensions, ResizeObserver) and would
    flag healthy matches; only a WASM abort is a crash signal."""
    client, flag = http
    assert _event(client, {"type": "unhandled", "msg": "Script error.", "meta": {"match_id": "m1"}}).status_code == 200
    assert _event(client, {"type": "webrtc-fail", "msg": "x", "meta": {"match_id": "m1"}}).status_code == 200
    assert _event(client, {"type": "wasm-fail", "msg": "boot timeout", "meta": {}}).status_code == 200
    flag.assert_not_awaited()


def test_feedback_flags_the_match_it_names(http):
    client, flag = http
    r = client.post("/api/feedback", json={"category": "bug", "message": "froze", "context": {"matchId": "m1"}})
    assert r.status_code == 200
    assert flag.await_args.args[0] == "m1"
    assert flag.await_args.args[1] == [{"signal": "feedback", "count": 1, "feedback_id": 11}]


def test_feedback_without_match_id_falls_back_to_the_rooms_recent_match(http):
    client, flag = http
    r = client.post("/api/feedback", json={"category": "bug", "message": "froze", "context": {"roomCode": "ROOM1"}})
    assert r.status_code == 200
    assert flag.await_args.args[0] == "m-room"


def test_non_bug_feedback_without_match_id_does_not_guess_a_match(http):
    client, flag = http
    r = client.post(
        "/api/feedback", json={"category": "feature", "message": "more stages", "context": {"roomCode": "ROOM1"}}
    )
    assert r.status_code == 200
    flag.assert_not_awaited()


def test_feedback_about_nothing_does_not_flag(http):
    client, flag = http
    assert client.post("/api/feedback", json={"category": "feature", "message": "more stages"}).status_code == 200
    flag.assert_not_awaited()


def test_concurrent_flags_keep_every_reason(tmp_path):
    import asyncio

    async def scenario():
        db = await _open(tmp_path)
        try:
            await db.register_match("m1", "ROOM1")
            await asyncio.gather(*(db.flag_match("m1", [{"signal": f"s{i}", "count": 1}]) for i in range(5)))
            return await _row(db, "m1")
        finally:
            await db.close_db()

    row = run_async(scenario())
    assert sorted(r["signal"] for r in row["flag_reasons"]) == ["s0", "s1", "s2", "s3", "s4"]
