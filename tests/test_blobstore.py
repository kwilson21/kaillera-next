"""Tests for the blob store (local folder and Cloudflare R2).

Run: cd server && uv run --extra dev pytest ../tests/test_blobstore.py -q
Live R2 check: add KN_R2_LIVE=1 and the R2 env vars (see deploy/render/README.md).
"""

import os
import secrets
from datetime import UTC, datetime, timedelta

import pytest
from botocore.exceptions import ClientError
from db_test_support import run_async

# ── LocalBlobStore ───────────────────────────────────────────────────────────


def test_local_put_then_get_round_trips(tmp_path):
    from src.blobstore import LocalBlobStore

    store = LocalBlobStore(tmp_path)

    async def scenario():
        await store.put("matches/m1/screenshots/0-10.jpg", b"\xff\xd8jpeg", "image/jpeg")
        return await store.get("matches/m1/screenshots/0-10.jpg")

    assert run_async(scenario()) == b"\xff\xd8jpeg"
    assert (tmp_path / "matches/m1/screenshots/0-10.jpg").read_bytes() == b"\xff\xd8jpeg"


def test_local_get_missing_returns_none(tmp_path):
    from src.blobstore import LocalBlobStore

    assert run_async(LocalBlobStore(tmp_path).get("matches/nope.jpg")) is None


def test_local_delete_removes_and_ignores_missing(tmp_path):
    from src.blobstore import LocalBlobStore

    store = LocalBlobStore(tmp_path)

    async def scenario():
        await store.put("a/1.jpg", b"1")
        await store.put("a/2.jpg", b"2")
        await store.delete(["a/1.jpg", "a/missing.jpg"])
        return await store.get("a/1.jpg"), await store.get("a/2.jpg")

    assert run_async(scenario()) == (None, b"2")


@pytest.mark.parametrize("key", ["", "/etc/passwd", "../escape.jpg", "a/../../escape.jpg", "a//b", "a/b c.jpg"])
def test_local_rejects_unsafe_keys(tmp_path, key):
    from src.blobstore import BlobStoreError, LocalBlobStore

    with pytest.raises(BlobStoreError):
        run_async(LocalBlobStore(tmp_path / "root").put(key, b"x"))
    assert not (tmp_path / "escape.jpg").exists()


# ── R2BlobStore (fake S3 client) ─────────────────────────────────────────────


class _Body:
    def __init__(self, data):
        self._data = data

    def read(self):
        return self._data


_EPOCH = datetime(2026, 1, 1, tzinfo=UTC)


class FakeS3:
    def __init__(self, fail_with=None):
        self.objects: dict[str, bytes] = {}
        self.times: dict[str, datetime] = {}
        self.calls: list[tuple[str, dict]] = []
        self.fail_with = fail_with

    def _maybe_fail(self, op):
        if self.fail_with:
            raise ClientError({"Error": {"Code": self.fail_with, "Message": "boom"}}, op)

    def put_object(self, **kw):
        self.calls.append(("put_object", kw))
        self._maybe_fail("PutObject")
        if kw.get("IfNoneMatch") == "*" and kw["Key"] in self.objects:
            raise ClientError(
                {"Error": {"Code": "PreconditionFailed"}, "ResponseMetadata": {"HTTPStatusCode": 412}}, "PutObject"
            )
        self.objects[kw["Key"]] = kw["Body"]

    def get_object(self, **kw):
        self.calls.append(("get_object", kw))
        self._maybe_fail("GetObject")
        if kw["Key"] not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey", "Message": "missing"}}, "GetObject")
        return {"Body": _Body(self.objects[kw["Key"]])}

    def list_objects_v2(self, **kw):
        """Two entries per page, so tests exercise pagination. With a
        Delimiter, keys sharing a next segment roll up into CommonPrefixes."""
        self.calls.append(("list_objects_v2", kw))
        self._maybe_fail("ListObjectsV2")
        prefix = kw["Prefix"]
        after = kw.get("StartAfter", "")
        entries: list[tuple[str, str]] = []  # (sort key, "key"|"prefix")
        rolled: set[str] = set()
        for k in sorted(self.objects):
            if not k.startswith(prefix) or k <= after:
                continue
            rest = k[len(prefix) :]
            if kw.get("Delimiter") and kw["Delimiter"] in rest:
                common = prefix + rest.split(kw["Delimiter"], 1)[0] + kw["Delimiter"]
                if common not in rolled:
                    rolled.add(common)
                    entries.append((common, "prefix"))
            else:
                entries.append((k, "key"))
        start = int(kw.get("ContinuationToken", 0))
        size = min(2, kw.get("MaxKeys", 2))
        page = entries[start : start + size]
        more = start + size < len(entries)
        out = {
            "Contents": [{"Key": k, "LastModified": self.times.get(k, _EPOCH)} for k, kind in page if kind == "key"],
            "CommonPrefixes": [{"Prefix": k} for k, kind in page if kind == "prefix"],
            "IsTruncated": more,
        }
        if more:
            out["NextContinuationToken"] = str(start + size)
        return out

    def delete_objects(self, **kw):
        self.calls.append(("delete_objects", kw))
        self._maybe_fail("DeleteObjects")
        for obj in kw["Delete"]["Objects"]:
            self.objects.pop(obj["Key"], None)
        return {}


def _r2(client):
    from src.blobstore import R2BlobStore

    return R2BlobStore("acct", "key-id", "secret", "bucket", client=client)


def test_r2_put_and_get_use_the_bucket():
    client = FakeS3()
    store = _r2(client)

    async def scenario():
        await store.put("matches/m/screenshots/0-1.jpg", b"img", "image/jpeg")
        return await store.get("matches/m/screenshots/0-1.jpg")

    assert run_async(scenario()) == b"img"
    assert client.calls[0] == (
        "put_object",
        {"Bucket": "bucket", "Key": "matches/m/screenshots/0-1.jpg", "Body": b"img", "ContentType": "image/jpeg"},
    )


def test_r2_get_missing_returns_none():
    assert run_async(_r2(FakeS3()).get("matches/none.jpg")) is None


def test_r2_conditional_put_cannot_overwrite_a_removal_fence():
    client = FakeS3()
    store = _r2(client)
    key = "traces/opaque.json.gz"

    async def scenario():
        assert await store.put_once(key, b"trace", "application/gzip")
        await store.put(key, b"")
        assert not await store.put_once(key, b"late retry", "application/gzip")
        assert await store.get(key) == b""

    run_async(scenario())
    assert client.calls[0][1]["IfNoneMatch"] == "*"
    assert "IfNoneMatch" not in client.calls[1][1]


def test_r2_errors_become_blobstore_error():
    from src.blobstore import BlobStoreError

    store = _r2(FakeS3(fail_with="AccessDenied"))
    with pytest.raises(BlobStoreError, match="AccessDenied"):
        run_async(store.put("matches/m/x.jpg", b"x"))
    with pytest.raises(BlobStoreError):
        run_async(store.get("matches/m/x.jpg"))


def test_r2_delete_batches_by_1000():
    client = FakeS3()
    keys = [f"matches/m/screenshots/0-{i}.jpg" for i in range(1500)]
    run_async(_r2(client).delete(keys))
    batches = [kw["Delete"]["Objects"] for op, kw in client.calls if op == "delete_objects"]
    assert [len(b) for b in batches] == [1000, 500]


def test_r2_delete_prefix_lists_every_page_and_deletes_only_that_prefix():
    client = FakeS3()
    for i in range(5):
        client.objects[f"matches/a/screenshots/0-{i}.jpg"] = b"x"
    client.objects["matches/ab/screenshots/0-1.jpg"] = b"keep"
    run_async(_r2(client).delete_prefix("matches/a/"))
    assert list(client.objects) == ["matches/ab/screenshots/0-1.jpg"]


def test_r2_rejects_unsafe_keys():
    from src.blobstore import BlobStoreError

    client = FakeS3()
    with pytest.raises(BlobStoreError):
        run_async(_r2(client).put("../x", b"x"))
    assert client.calls == []


# ── blobstore_from_env ───────────────────────────────────────────────────────


@pytest.fixture
def r2_env(monkeypatch):
    for name in ("CF_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def test_from_env_defaults_to_local(r2_env, tmp_path):
    from src.blobstore import LocalBlobStore, blobstore_from_env

    store = blobstore_from_env(tmp_path / "blobs")
    assert isinstance(store, LocalBlobStore)
    assert store.root == tmp_path / "blobs"


def test_from_env_selects_r2_when_configured(r2_env, tmp_path):
    from src.blobstore import R2BlobStore, blobstore_from_env

    r2_env.setenv("CF_ACCOUNT_ID", "acct")
    r2_env.setenv("R2_ACCESS_KEY_ID", "kid")
    r2_env.setenv("R2_SECRET_ACCESS_KEY", "secret")
    r2_env.setenv("R2_BUCKET", "bucket")
    assert isinstance(blobstore_from_env(tmp_path), R2BlobStore)


def test_from_env_rejects_partial_r2_config(r2_env, tmp_path):
    from src.blobstore import BlobStoreError, blobstore_from_env

    r2_env.setenv("R2_BUCKET", "bucket")
    with pytest.raises(BlobStoreError, match="CF_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY"):
        blobstore_from_env(tmp_path)


# ── Live R2 (opt-in) ─────────────────────────────────────────────────────────

_LIVE_R2 = os.environ.get("KN_R2_LIVE") == "1" and all(
    os.environ.get(n) for n in ("CF_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET")
)


@pytest.mark.skipif(not _LIVE_R2, reason="set KN_R2_LIVE=1 and the R2 env vars to run against real R2")
def test_live_r2_put_get_delete(tmp_path):
    """Checks the R2 token and bucket before cutover. Leaves nothing behind."""
    from src.blobstore import R2BlobStore, blobstore_from_env

    store = blobstore_from_env(tmp_path)
    assert isinstance(store, R2BlobStore)
    key = f"kn-live-test/{secrets.token_hex(6)}.bin"

    async def scenario():
        await store.put(key, b"\x00\x01live", "application/octet-stream")
        try:
            return await store.get(key)
        finally:
            await store.delete([key])
            assert await store.get(key) is None

    assert run_async(scenario()) == b"\x00\x01live"


def test_r2_delete_reports_per_key_failures():
    """delete_objects doesn't raise for keys it failed to delete; they come back in Errors."""
    from src.blobstore import BlobStoreError

    client = FakeS3()

    def partial_failure(**kw):
        client.calls.append(("delete_objects", kw))
        return {"Errors": [{"Key": kw["Delete"]["Objects"][0]["Key"], "Code": "InternalError"}]}

    client.delete_objects = partial_failure
    with pytest.raises(BlobStoreError, match="InternalError"):
        run_async(_r2(client).delete(["matches/m/screenshots/0-1.jpg"]))


# ── Match prefix listing (the orphan sweep's input) ──────────────────────────


def _put_times(store_or_client, objects):
    for key, when in objects.items():
        store_or_client.objects[key] = b"x"
        store_or_client.times[key] = when


def test_r2_lists_match_prefixes_and_their_newest_time_across_pages():
    client = FakeS3()
    t = _EPOCH
    _put_times(
        client,
        {
            "matches/a/screenshots/0-1.jpg": t,
            "matches/a/screenshots/0-2.jpg": t + timedelta(days=2),
            "matches/a/sessions/tok/0.log.gz": t + timedelta(days=1),
            "matches/b/screenshots/0-1.jpg": t + timedelta(days=3),
            "matches/c/x.jpg": t,
            "other/d/x.jpg": t,
        },
    )
    store = _r2(client)
    listing = run_async(store.list_match_prefixes())
    assert listing.match_ids == ["a", "b", "c"] and listing.next_after is None
    # The listing itself reads no objects: one delimiter listing per page.
    assert all(kw.get("Delimiter") == "/" for _, kw in client.calls)
    assert run_async(store.newest_in_match("a")) == t + timedelta(days=2)
    assert run_async(store.newest_in_match("b")) == t + timedelta(days=3)
    assert run_async(store.newest_in_match("missing")) is None


def test_r2_prefix_listing_is_bounded_and_resumes_after_the_cursor():
    client = FakeS3()
    _put_times(client, {f"matches/m{i}/x.jpg": _EPOCH for i in range(5)})
    store = _r2(client)
    first = run_async(store.list_match_prefixes(limit=3))
    assert first.match_ids == ["m0", "m1", "m2"] and first.next_after == "m2"
    second = run_async(store.list_match_prefixes(after=first.next_after, limit=3))
    assert second.match_ids == ["m3", "m4"] and second.next_after is None


def test_r2_newest_time_is_unknown_for_a_prefix_with_too_many_objects(monkeypatch):
    from src import blobstore

    monkeypatch.setattr(blobstore, "_PREFIX_KEY_BUDGET", 3)
    client = FakeS3()
    _put_times(client, {f"matches/big/{i}.jpg": _EPOCH for i in range(6)})
    _put_times(client, {"matches/small/0.jpg": _EPOCH})
    store = _r2(client)
    assert run_async(store.newest_in_match("big")) is None
    assert run_async(store.newest_in_match("small")) == _EPOCH


def test_r2_prefix_listing_failure_is_a_blobstore_error():
    from src.blobstore import BlobStoreError

    with pytest.raises(BlobStoreError, match="list_objects_v2"):
        run_async(_r2(FakeS3(fail_with="InternalError")).list_match_prefixes())


def test_local_lists_match_folders_and_their_newest_file_time(tmp_path):
    from src.blobstore import LocalBlobStore

    store = LocalBlobStore(tmp_path)

    async def scenario():
        for key in ("matches/a/screenshots/0-1.jpg", "matches/a/sessions/t/0.log.gz", "matches/b/0.jpg", "x/c/0.jpg"):
            await store.put(key, b"x")
        old, new = _EPOCH.timestamp(), (_EPOCH + timedelta(days=1)).timestamp()
        os.utime(tmp_path / "matches/a/screenshots/0-1.jpg", (old, old))
        os.utime(tmp_path / "matches/a/sessions/t/0.log.gz", (new, new))
        os.utime(tmp_path / "matches/b/0.jpg", (old, old))
        return (
            await store.list_match_prefixes(limit=1),
            await store.list_match_prefixes(after="a", limit=1),
            await store.newest_in_match("a"),
            await store.newest_in_match("b"),
            await store.newest_in_match("missing"),
        )

    first, second, newest_a, newest_b, missing = run_async(scenario())
    assert first.match_ids == ["a"] and first.next_after == "a"
    assert second.match_ids == ["b"] and second.next_after is None
    assert (newest_a, newest_b, missing) == (_EPOCH + timedelta(days=1), _EPOCH, None)


def test_local_listing_without_a_matches_folder_is_empty(tmp_path):
    from src.blobstore import LocalBlobStore

    listing = run_async(LocalBlobStore(tmp_path).list_match_prefixes())
    assert listing.match_ids == [] and listing.next_after is None
