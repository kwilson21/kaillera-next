import asyncio
import gzip
import json

import pytest
from db_test_support import run_async
from src import db, known_roms, state, training_capture, training_consent
from src.api import signaling
from src.blobstore import LocalBlobStore
from src.training_store import TrainingStore

CODE = "TRAIN1"
MATCH = "9b915247-38b0-4247-8a31-7a684762c683"
HOST = "11" * 32
GUEST = "22" * 32
ROM = next(sha for sha, metadata in known_roms.catalog().items() if metadata["game_id"] == "ssb64")
INPUT = {"buttons": 5, "lx": 20, "ly": 0, "cx": 0, "cy": -2}


@pytest.fixture
def live_room(monkeypatch, tmp_path):
    blobs = LocalBlobStore(tmp_path / "training")
    store = TrainingStore(blobs)
    room = signaling.Room(
        owner="host",
        room_name="Training",
        game_id="ssb64",
        password=None,
        max_players=4,
        players={
            "h": {"socketId": "host", "playerName": "Host"},
            "g": {"socketId": "guest", "playerName": "Guest"},
        },
        slots={0: "h", 1: "g"},
        spectators={"watch": {"socketId": "spectator", "playerName": "Watcher"}},
        status="playing",
        mode="rollback",
        rom_hash=ROM,
        match_id=MATCH,
    )
    monkeypatch.setenv("KN_INPUT_TRAINING_ENABLED", "1")
    monkeypatch.setattr(signaling, "rooms", {CODE: room})
    monkeypatch.setattr(
        signaling,
        "_sid_to_room",
        {
            "host": (CODE, "h", False),
            "guest": (CODE, "g", False),
            "spectator": (CODE, "watch", True),
        },
    )
    monkeypatch.setattr(signaling, "_room_lock", asyncio.Lock())
    monkeypatch.setattr(signaling, "check", lambda _sid, _event: True)
    monkeypatch.setattr(training_capture, "store", store)
    return room, store, blobs


def _segment(receipt, epoch="aa", *, first=50, revision=1):
    return {
        "matchId": MATCH,
        "receipt": receipt,
        "revision": revision,
        "epoch": epoch * 16,
        "firstTag": first,
        "build": "test-9dc2bf3",
    }


def _input(segment, *, sequence=0, tag=50):
    return {
        "segment": segment["segment"],
        "sequence": sequence,
        "firstTag": tag,
        "lastTag": tag + 1,
        "frames": [INPUT, INPUT],
    }


def _timing(segment, *, slot=1):
    return {
        "segment": segment["segment"],
        "sequence": 0,
        "firstTag": 50,
        "lastTag": 51,
        "events": [
            {"kind": "feed", "slot": slot, "frame": 50, "tag": 48},
            {"kind": "advance", "slot": None, "frame": 50, "tag": 47},
            {"kind": "advance", "slot": None, "frame": 51, "tag": 48},
        ],
    }


def test_owner_and_timing_are_written_from_distinct_live_grants(tmp_path, live_room):
    room, store, blobs = live_room

    async def scenario():
        await db.init_db(str(tmp_path / "root.db"))
        try:
            assert await signaling.training_segment("host", _segment(HOST)) is None
            assert await training_consent.grant_consent(HOST, 0, 1)
            assert await training_consent.grant_consent(GUEST, 0, 1)
            assert await signaling.training_segment("spectator", _segment(HOST)) is None

            host = await signaling.training_segment("host", _segment(HOST))
            assert host and host["timingSlots"] == []
            assert host == await signaling.training_segment("host", _segment(HOST))
            assert await signaling.training_segment("guest", _segment(HOST)) is None
            assert await signaling.training_owner_chunk("guest", _input(host)) == {"status": "closed"}
            assert await signaling.training_owner_chunk("host", _input(host, tag=49)) == {"status": "skipped"}
            assert await signaling.training_owner_chunk("host", _input(host)) == {"status": "saved"}
            assert await signaling.training_timing_chunk("host", _timing(host)) == {"status": "closed"}
            assert await signaling.training_owner_chunk("host", _input(host)) == {"status": "saved"}

            room.waiting_for_state.add("g")
            assert await signaling.training_segment("guest", _segment(GUEST)) is None
            room.waiting_for_state.clear()
            assert (await signaling.training_segment("guest", _segment(GUEST)))["timingSlots"] == [0]
            paired = await signaling.training_segment("host", _segment(HOST, epoch="bb"))
            assert paired and paired["timingSlots"] == [1]
            assert await signaling.training_timing_chunk("host", _timing(paired, slot=0)) == {"status": "skipped"}
            assert await signaling.training_timing_chunk("host", _timing(paired)) == {"status": "saved"}

            saved = {row["kind"]: row for row in await store.eligible()}
            owner = json.loads(gzip.decompress(await blobs.get(saved["owner"]["object_key"])))
            timing = json.loads(gzip.decompress(await blobs.get(saved["timing"]["object_key"])))
            host_grant = await training_consent.get_consent(HOST)
            guest_grant = await training_consent.get_consent(GUEST)
            assert owner == {
                "version": 2,
                "build": "test-9dc2bf3",
                "seats": [[0, host_grant.contributor_id, 1]],
                "frames": [INPUT, INPUT],
            }
            assert timing["seats"] == [
                [0, host_grant.contributor_id, 1],
                [1, guest_grant.contributor_id, 1],
            ]
            assert saved["owner"]["match_id"] == saved["timing"]["match_id"] != MATCH
            assert HOST not in state._serialize_room(room)
            assert paired["segment"] not in state._serialize_room(room)
            assert not await signaling.training_cut("guest", {"segment": paired["segment"], "trustedThrough": -1})
            assert await signaling.training_cut("host", {"segment": paired["segment"], "trustedThrough": 50})
            assert [row["kind"] for row in await store.eligible()] == ["owner"]
            await training_consent.withdraw_consent(GUEST)
            assert (await signaling.training_segment("host", _segment(HOST, epoch="bb")))["timingSlots"] == []
            assert (await signaling.training_segment("host", _segment(HOST, epoch="cc")))["timingSlots"] == []
        finally:
            await db.close_db()

    run_async(scenario())


def test_pending_upload_cannot_publish_after_seat_changes(tmp_path, live_room, monkeypatch):
    room, store, _ = live_room
    stage = store.stage

    async def stage_then_change_seat(*args):
        result = await stage(*args)
        signaling._sid_to_room.pop("host")
        room.players["h"]["socketId"] = "restored"
        signaling._sid_to_room["restored"] = (CODE, "h", False)
        return result

    async def scenario():
        await db.init_db(str(tmp_path / "root.db"))
        try:
            assert await training_consent.grant_consent(HOST, 0, 1)
            host = await signaling.training_segment("host", _segment(HOST))
            monkeypatch.setattr(store, "stage", stage_then_change_seat)
            assert await signaling.training_owner_chunk("host", _input(host)) == {"status": "closed"}
            assert await signaling.training_owner_chunk("restored", _input(host)) == {"status": "closed"}
            assert await signaling.training_segment("guest", _segment(HOST, epoch="bb")) is None
            assert await signaling.training_segment("restored", _segment(HOST, epoch="cc"))
            assert await store.eligible() == []
            assert await signaling.training_cut("restored", {"segment": host["segment"], "trustedThrough": -1})
            assert await store.sweep() == 1
        finally:
            await db.close_db()

    run_async(scenario())


def test_revoked_grants_and_unknown_roms_refuse_new_segments(tmp_path, live_room):
    room, store, _ = live_room

    async def scenario():
        await db.init_db(str(tmp_path / "root.db"))
        try:
            assert await training_consent.grant_consent(HOST, 0, 1)
            room.rom_hash = "S" + "d" * 64
            assert await signaling.training_segment("host", _segment(HOST)) is None
            room.rom_hash = ROM
            host = await signaling.training_segment("host", _segment(HOST))
            await training_consent.withdraw_consent(HOST)
            assert await signaling.training_segment("host", _segment(HOST, epoch="bb")) is None
            assert await signaling.training_owner_chunk("host", _input(host)) == {"status": "skipped"}
            assert await store.eligible() == []
        finally:
            await db.close_db()

    run_async(scenario())
