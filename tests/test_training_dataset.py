import gzip
import hashlib
import time

import pytest
from db_test_support import run_async
from src import db, training_consent
from src.api.payloads import TrainingOwnerFrame, TrainingTimingEvent
from src.blobstore import LocalBlobStore
from src.training_dataset import Feed, Frame, Match, TrainingDataset, Window
from src.training_store import MAX_CHUNK_BYTES, CaptureChunk, StagedChunk, TrainingStore
from src.training_trace import encode_trace, trace_delay

MATCH = "1" * 32
OTHER_MATCH = "7" * 32
HOST = "76" * 32
GUEST = "27" * 32
REPLACEMENT = "35" * 32
HOST_INPUT = TrainingOwnerFrame(buttons=1, lx=30, ly=0, cx=0, cy=0)
GUEST_INPUT = TrainingOwnerFrame(buttons=2, lx=-50, ly=0, cx=0, cy=0)
REPLACEMENT_INPUT = TrainingOwnerFrame(buttons=3, lx=35, ly=0, cx=0, cy=0)


def _events(first, last):
    for f in range(first, last + 1):
        yield TrainingTimingEvent(kind="feed", slot=1, frame=f, tag=f - 2)
        yield TrainingTimingEvent(kind="advance", slot=None, frame=f, tag=f - 3)


class Fixture:
    def __init__(self, path):
        self.blobs = LocalBlobStore(path / "objects")
        self.store = TrainingStore(self.blobs)

    async def grant(self, receipt):
        assert await training_consent.grant_consent(receipt, 0, 1)
        return await training_consent.get_consent(receipt)

    async def put(
        self,
        segment,
        kind,
        slot,
        seats,
        first,
        last,
        *,
        match=MATCH,
        game="ssb64",
        sequence=0,
        **values,
    ):
        capture = CaptureChunk(
            match,
            segment * 32,
            slot,
            kind,
            sequence,
            first,
            last,
            game,
            "rom1",
            int(time.time()),
            tuple(grant for _, grant in seats),
        )
        body = encode_trace("build1", seats, **values)
        staged = await self.store.stage(capture, body)
        assert isinstance(staged, StagedChunk) and await self.store.publish(staged)
        return staged

    async def owner(self, segment, slot, grant, first, last, value, **kwargs):
        return await self.put(
            segment,
            "owner",
            slot,
            [(slot, grant)],
            first,
            last,
            frames=[value] * (last - first + 1),
            **kwargs,
        )

    async def timing(self, host, guest, first=100, last=249, **kwargs):
        return await self.put(
            "6",
            "timing",
            0,
            [(0, host), (1, guest)],
            first,
            last,
            events=list(_events(first, last)),
            **kwargs,
        )


def test_pairing_uses_exact_grants_match_and_consecutive_owner_segments(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "db.sqlite"))
        try:
            data = Fixture(tmp_path)
            host = await data.grant(HOST)
            guest = await data.grant(GUEST)
            replacement = await data.grant(REPLACEMENT)
            host_row = await data.owner("2", 0, host, 90, 260, HOST_INPUT)
            left = await data.owner("3", 1, guest, 90, 170, GUEST_INPUT)
            right = await data.owner("4", 1, guest, 174, 260, GUEST_INPUT)
            await data.owner("5", 1, replacement, 90, 260, REPLACEMENT_INPUT)
            await data.owner("8", 1, guest, 90, 260, REPLACEMENT_INPUT, match=OTHER_MATCH)
            timing = await data.timing(host, guest)

            assert await data.store.candidate_matches() == [MATCH]
            dataset = TrainingDataset(data.store)
            match = await dataset.match(MATCH)
            assert match.contributors == {host.contributor_id, guest.contributor_id}
            assert match.scored_frames == 82
            assert match.observed_late_inputs == 0
            assert match.source_ids == {
                host_row.chunk_id,
                left.chunk_id,
                right.chunk_id,
                timing.chunk_id,
            }
            assert [(w.first_frame, len(w.frames), w.delay) for w in match.windows] == [
                (100, 73, 3),
                (177, 73, 3),
            ]
            for window in match.windows:
                assert window.scored_frames == 41
                assert all(frame.inputs == (HOST_INPUT, GUEST_INPUT) for frame in window.frames)
                assert all(feed.input == GUEST_INPUT for frame in window.frames for feed in frame.feeds)

            await data.owner("a", 1, guest, 90, 170, REPLACEMENT_INPUT)
            assert await dataset.match(MATCH, snapshot=match.snapshot_ids) == match
            assert (await dataset.match(MATCH)).scored_frames == 41
            await data.store.exclude_after(MATCH, "a" * 32, -1)
            await data.store.exclude_after(MATCH, "4" * 32, 174)
            trimmed = await dataset.match(MATCH)
            assert [w.first_frame for w in trimmed.windows] == [100]
            await training_consent.withdraw_consent(GUEST)
            assert await data.store.candidate_matches() == []
            assert await dataset.match(MATCH) is None
        finally:
            await db.close_db()

    run_async(scenario())


@pytest.mark.parametrize("invalidate", ["missing", "corrupt", "withdraw"])
def test_missing_corrupt_or_newly_withdrawn_payloads_cannot_qualify(tmp_path, monkeypatch, invalidate):
    async def scenario():
        await db.init_db(str(tmp_path / "db.sqlite"))
        try:
            data = Fixture(tmp_path)
            host = await data.grant(HOST)
            guest = await data.grant(GUEST)
            await data.owner("2", 0, host, 50, 260, HOST_INPUT)
            row = await data.owner("3", 1, guest, 50, 260, GUEST_INPUT)
            await data.timing(host, guest)
            dataset = TrainingDataset(data.store)
            assert await dataset.match(MATCH)

            if invalidate == "missing":
                await data.blobs.delete([row.object_key])
            elif invalidate == "corrupt":
                await data.blobs.put(row.object_key, b"corrupt")
            else:
                read = data.store.read_payload

                async def withdraw_during_read(key, size, digest):
                    body = await read(key, size, digest)
                    if key == row.object_key:
                        await training_consent.withdraw_consent(GUEST)
                    return body

                monkeypatch.setattr(data.store, "read_payload", withdraw_during_read)

            assert await dataset.match(MATCH) is None
        finally:
            await db.close_db()

    run_async(scenario())


def test_decompression_is_bounded_even_if_the_hash_and_size_are_correct(tmp_path):
    async def scenario():
        data = Fixture(tmp_path)
        key = "traces/oversize.json.gz"
        bomb = gzip.compress(b"z" * (MAX_CHUNK_BYTES + 1))
        await data.blobs.put(key, bomb)
        assert await data.store.read_payload(key, len(bomb), hashlib.sha256(bomb).hexdigest()) is None

    run_async(scenario())


def test_timing_requires_a_complete_and_constant_delay_forward_timeline():
    rows = list(_events(100, 105))
    assert trace_delay(rows, {1}, 100, 105) == 3
    assert trace_delay(rows[:-1], {1}, 100, 105) is None
    assert trace_delay(rows[:3] + rows[4:], {1}, 100, 105) is None
    assert trace_delay([*rows, rows[-1]], {1}, 100, 105) is None
    changed = rows[-1].model_copy(update={"tag": 100})
    assert trace_delay([*rows[:-1], changed], {1}, 100, 105) is None


def test_coverage_counts_unique_frames_and_late_inputs_that_reach_each_receiver():
    seats = ((0, "0" * 32, 1), (1, "1" * 32, 1))
    inputs = (HOST_INPUT, GUEST_INPUT)
    windows = []
    for receiver, value in [(0, GUEST_INPUT), (1, HOST_INPUT)]:
        frames = tuple(Frame(f - 3, inputs, (Feed(1 - receiver, f - 4, value),)) for f in range(100, 140))
        windows.append(Window(receiver, seats, 100, 3, "build1", frames, frozenset()))
    sample = Match(MATCH, "ssb64", "rom1", tuple(windows))
    assert sample.scored_frames == 8
    assert sample.observed_late_inputs == 14
