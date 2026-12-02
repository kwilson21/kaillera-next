import asyncio
import gzip
import time
from dataclasses import replace
from datetime import UTC, datetime

import pytest
from db_test_support import make_backend, run_async
from sqlalchemy import select, update
from src import db
from src.blobstore import BlobStoreError, LocalBlobStore
from src.schema import TrainingChunk, TrainingStorageUsage
from src.training_consent import NOTICE_VERSION, get_consent, grant_consent, withdraw_consent
from src.training_store import CaptureChunk, StagedChunk, TrainingStore, expires_at

OWNER = "a1" * 32
PEER = "a2" * 32
TRACE = b'{"inputs":[[1,42,0,0,0,0]]}'
TRACE_BYTES = len(gzip.compress(TRACE, mtime=0))


async def _capture(*receipts: str) -> CaptureChunk:
    grants = []
    for receipt in receipts:
        assert await grant_consent(receipt, 0, NOTICE_VERSION)
        grant = await get_consent(receipt)
        assert grant is not None
        grants.append(grant)
    return CaptureChunk(
        "b1" * 16,
        "b2" * 16,
        0,
        "owner" if len(receipts) == 1 else "timing",
        0,
        1,
        1,
        "ssb64",
        "usa",
        int(time.time()),
        tuple(grants),
    )


async def _allocated() -> int:
    rows = await db.fetch(select(TrainingStorageUsage.allocated_bytes))
    return rows[0]["allocated_bytes"]


@pytest.mark.parametrize("backend", ["sqlite", "d1"])
def test_parallel_uploads_reserve_capacity_and_retries_count_once(tmp_path, backend):
    async def scenario():
        await db.init_db(str(tmp_path / "t.db"), backend=make_backend(backend, tmp_path))
        try:
            capture = await _capture(OWNER)
            blobs = LocalBlobStore(tmp_path / "training")
            store = TrainingStore(blobs, byte_limit=TRACE_BYTES)
            higher_sequence = replace(capture, sequence=1)
            results = await asyncio.gather(store.stage(capture, TRACE), store.stage(higher_sequence, TRACE))
            assert results.count("skipped") == 1
            index = 0 if isinstance(results[0], StagedChunk) else 1
            staged = results[index]
            original = capture if index == 0 else higher_sequence
            assert isinstance(staged, StagedChunk)
            assert await _allocated() == TRACE_BYTES
            assert await store.eligible() == []
            assert await store.stage(original, TRACE) == staged
            assert await store.publish(staged)
            assert await store.stage(original, TRACE) == "saved"
            assert await store.stage(original, b"other") == "skipped"
            assert await _allocated() == TRACE_BYTES
            [record] = await store.eligible()
            assert record["object_key"] == staged.object_key
            assert await store.eligible(after=record["chunk_id"]) == []
            encoded = await blobs.get(staged.object_key)
            assert encoded is not None and gzip.decompress(encoded) == TRACE
        finally:
            await db.close_db()

    run_async(scenario())


@pytest.mark.parametrize("backend", ["sqlite", "d1"])
def test_revoking_either_player_invalidates_timing_and_retry(tmp_path, backend):
    async def scenario():
        await db.init_db(str(tmp_path / "t.db"), backend=make_backend(backend, tmp_path))
        try:
            capture = await _capture(OWNER, PEER)
            blobs = LocalBlobStore(tmp_path / "training")
            store = TrainingStore(blobs)
            staged = await store.stage(capture, TRACE)
            assert isinstance(staged, StagedChunk) and await store.publish(staged)
            await withdraw_consent(PEER)
            assert await store.eligible() == []
            assert not await store.publish(staged)
            assert await store.stage(capture, TRACE) == "skipped"
            revoked = await get_consent(PEER)
            assert revoked is not None and await grant_consent(PEER, revoked.revision, NOTICE_VERSION)
            assert await store.eligible() == []
            assert await store.sweep() == 1
            assert await blobs.get(staged.object_key) is None
            assert await _allocated() == 0
        finally:
            await db.close_db()

    run_async(scenario())


def test_desync_cut_invalidates_only_the_tail_and_survives_retries(tmp_path):
    async def scenario():
        await db.init_db(str(tmp_path / "t.db"))
        try:
            capture = await _capture(OWNER)
            store = TrainingStore(LocalBlobStore(tmp_path / "training"))
            first = await store.stage(capture, TRACE)
            tail = await store.stage(replace(capture, sequence=1, first_tag=2, last_tag=3), TRACE)
            assert isinstance(first, StagedChunk) and await store.publish(first)
            assert isinstance(tail, StagedChunk) and await store.publish(tail)
            await store.exclude_after(capture.match_id, capture.segment, 1)
            await store.exclude_after(capture.match_id, capture.segment, 8)
            assert [row["chunk_id"] for row in await store.eligible()] == [first.chunk_id]
            cut = replace(capture, sequence=2, first_tag=4, last_tag=4)
            assert await store.stage(cut, TRACE) == "skipped"
            assert await store.sweep() == 1
            assert await _allocated() == TRACE_BYTES
            fresh = await store.stage(replace(cut, segment="c1" * 16), TRACE)
            assert isinstance(fresh, StagedChunk) and await store.publish(fresh)
        finally:
            await db.close_db()

    run_async(scenario())


def test_reaping_a_late_put_fences_the_object_before_releasing_budget(tmp_path):
    class DelayedPut(LocalBlobStore):
        def __init__(self):
            super().__init__(tmp_path / "training")
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.key = ""

        async def put_once(self, key, data, content_type="application/octet-stream"):
            self.key = key
            self.entered.set()
            await self.release.wait()
            return await super().put_once(key, data, content_type)

    async def scenario():
        await db.init_db(str(tmp_path / "t.db"))
        try:
            capture = await _capture(OWNER)
            blobs = DelayedPut()
            store = TrainingStore(blobs)
            async with asyncio.TaskGroup() as group:
                pending = group.create_task(store.stage(capture, TRACE))
                await asyncio.wait_for(blobs.entered.wait(), 5)
                assert await _allocated() == TRACE_BYTES
                await withdraw_consent(OWNER)
                assert await store.sweep() == 1
                assert await _allocated() == 0
                blobs.release.set()
            assert pending.result() == "skipped"
            assert await blobs.get(blobs.key) == b""
            assert await store.eligible() == []
        finally:
            await db.close_db()

    run_async(scenario())


def test_expiry_gates_export_and_failed_fence_retains_capacity(tmp_path):
    class FailedFence(LocalBlobStore):
        broken = True

        async def delete(self, keys):
            if self.broken:
                raise BlobStoreError("delete timed out")
            await super().delete(keys)

        async def put(self, key, data, content_type="application/octet-stream"):
            if self.broken and not data:
                raise BlobStoreError("fence write timed out")
            await super().put(key, data, content_type)

    async def scenario():
        await db.init_db(str(tmp_path / "t.db"))
        try:
            capture = await _capture(OWNER)
            blobs = FailedFence(tmp_path / "training")
            store = TrainingStore(blobs, byte_limit=TRACE_BYTES)
            staged = await store.stage(capture, TRACE)
            assert isinstance(staged, StagedChunk) and await store.publish(staged)
            await db.run(update(TrainingChunk).values(expires_at=0))
            assert await store.eligible() == []
            with pytest.raises(BlobStoreError, match="delete timed out"):
                await store.sweep()
            assert await _allocated() == TRACE_BYTES
            assert await store.stage(replace(capture, sequence=1), TRACE) == "skipped"
            blobs.broken = False
            assert await store.sweep() == 1
            assert await blobs.get(staged.object_key) is None
            assert await _allocated() == 0
        finally:
            await db.close_db()

    run_async(scenario())


def test_expiry_uses_utc_calendar_months():
    captured = int(datetime(2027, 8, 31, 15, 50, tzinfo=UTC).timestamp())
    expected = datetime(2029, 2, 28, 15, 50, tzinfo=UTC)
    assert datetime.fromtimestamp(expires_at(captured), UTC) == expected


def test_config_uses_separate_bucket_and_honors_zero_cap(tmp_path, monkeypatch):
    from src import training_store

    monkeypatch.setenv("CF_ACCOUNT_ID", "account")
    monkeypatch.setenv("R2_BUCKET", "diagnostic")
    monkeypatch.setenv("KN_INPUT_TRAINING_R2_BUCKET", "diagnostic")
    monkeypatch.setenv("KN_INPUT_TRAINING_R2_ACCESS_KEY_ID", "training-key")
    monkeypatch.setenv("KN_INPUT_TRAINING_R2_SECRET_ACCESS_KEY", "training-secret")
    assert training_store.configured_store() is None

    def blobs(account, key, secret, bucket):
        assert (account, key, secret, bucket) == ("account", "training-key", "training-secret", "training")
        return LocalBlobStore(tmp_path / "training")

    monkeypatch.setattr(training_store, "R2BlobStore", blobs)
    monkeypatch.setenv("KN_INPUT_TRAINING_R2_BUCKET", "training")
    monkeypatch.setenv("KN_INPUT_TRAINING_CAP_BYTES", "0")
    store = training_store.configured_store()
    assert store is not None

    async def scenario():
        await db.init_db(str(tmp_path / "t.db"), blobs=LocalBlobStore(tmp_path / "diagnostic"))
        try:
            capture = await _capture(OWNER)
            assert await store.stage(capture, TRACE) == "skipped"
            assert await _allocated() == 0
        finally:
            await db.close_db()

    run_async(scenario())


def test_training_cleanup_still_runs_if_diagnostic_cleanup_fails(monkeypatch):
    from unittest.mock import AsyncMock

    from src.api import app

    async def scenario():
        training = AsyncMock()
        sleeps = AsyncMock(side_effect=[None, asyncio.CancelledError])
        monkeypatch.setattr(app.asyncio, "sleep", sleeps)
        monkeypatch.setattr(app.retention, "sweep", AsyncMock(side_effect=RuntimeError("diagnostics unavailable")))
        with pytest.raises(asyncio.CancelledError):
            await app.cleanup_old_data(training)
        training.sweep.assert_awaited_once_with()

    run_async(scenario())
