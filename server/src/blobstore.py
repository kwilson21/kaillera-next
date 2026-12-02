"""Blob storage for binary objects too large or too binary for the database.

Screenshots today; session logs and Parquet archives later (see
docs/superpowers/specs/2026-09-25-offbox-log-storage-design.md). Keys look
like `matches/<match_id>/screenshots/<slot>-<frame>.jpg`, so everything for a
match sits under one prefix.

R2BlobStore talks to Cloudflare R2 through its S3-compatible API when the
R2 env vars are set; otherwise LocalBlobStore keeps files in a folder next to
the SQLite database (dev, tests, self-hosting).
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from botocore.exceptions import BotoCoreError, ClientError

# Letters, digits, and . _ - in slash-separated segments; no empty, "." or ".." segment.
_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_R2_ENV = ("CF_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET")
_DELETE_BATCH = 1000  # S3 DeleteObjects limit
_MATCHES = "matches/"
# Keys listed per match prefix before its newest time is given up on as
# unknown (which keeps the prefix): 10 pages of 1000. A match writes a few
# dozen objects; one with more than this is kept, and the sweep logs it.
_PREFIX_KEY_BUDGET = 10_000


@dataclass(frozen=True)
class MatchPrefixes:
    """One bounded page of the `matches/<id>/` prefixes in the store.

    `match_ids` in listing order; `next_after` is the id to pass as `after`
    for the next page, None once the listing reached the end.
    """

    match_ids: list[str]
    next_after: str | None


class BlobStoreError(RuntimeError):
    """A blob operation failed, or the key/configuration is invalid."""


def _check_key(key: str) -> str:
    segments = key.split("/")
    if not key or any(not _SEGMENT_RE.match(s) or s in (".", "..") for s in segments):
        raise BlobStoreError(f"Invalid blob key: {key!r}")
    return key


class BlobStore(Protocol):
    name: str
    # Survives a deploy. A blob in a store that doesn't may be the only copy
    # of nothing that matters (a screenshot) but must never be the only copy
    # of a session log (src/log_archive.py).
    durable: bool

    async def put(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None: ...

    async def put_once(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> bool: ...

    async def get(self, key: str) -> bytes | None: ...

    async def delete(self, keys: Sequence[str]) -> None: ...

    async def delete_prefix(self, prefix: str) -> None: ...

    async def list_match_prefixes(self, *, after: str | None = None, limit: int = 500) -> MatchPrefixes: ...

    async def newest_in_match(self, match_id: str) -> datetime | None: ...


def _match_id_ok(match_id: str) -> bool:
    return bool(_SEGMENT_RE.match(match_id)) and match_id not in (".", "..")


class LocalBlobStore:
    name = "local"
    # A folder on the instance's disk: Render wipes it on every deploy.
    durable = False

    def __init__(self, root: Path) -> None:
        self.root = Path(root)

    def _path(self, key: str) -> Path:
        return self.root / _check_key(key)

    async def put(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        await self._write(key, data, create_only=False)

    async def put_once(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> bool:
        return await self._write(key, data, create_only=True)

    async def _write(self, key: str, data: bytes, *, create_only: bool) -> bool:
        path = self._path(key)

        def write() -> bool:
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(dir=path.parent) as tmp_dir:
                    tmp = Path(tmp_dir) / "data"
                    tmp.write_bytes(data)
                    if create_only:
                        try:
                            os.link(tmp, path)
                        except FileExistsError:
                            return False
                    else:
                        os.replace(tmp, path)
                return True
            except OSError as exc:
                raise BlobStoreError(f"local put {key}: {exc}") from exc

        return await asyncio.to_thread(write)

    async def get(self, key: str) -> bytes | None:
        path = self._path(key)

        def read() -> bytes | None:
            try:
                return path.read_bytes()
            except FileNotFoundError:
                return None

        return await asyncio.to_thread(read)

    async def delete(self, keys: Sequence[str]) -> None:
        paths = [self._path(k) for k in keys]

        def remove() -> None:
            for path in paths:
                path.unlink(missing_ok=True)

        await asyncio.to_thread(remove)

    async def delete_prefix(self, prefix: str) -> None:
        """Delete every blob under `prefix`, which names a folder ("matches/<id>/")."""
        folder = self._path(prefix.rstrip("/"))
        await asyncio.to_thread(shutil.rmtree, folder, True)

    async def list_match_prefixes(self, *, after: str | None = None, limit: int = 500) -> MatchPrefixes:
        """Up to `limit` match folders in name order after `after`."""
        root = self.root / "matches"

        def scan() -> MatchPrefixes:
            try:
                names = sorted(p.name for p in root.iterdir() if p.is_dir() and _match_id_ok(p.name))
            except FileNotFoundError:
                return MatchPrefixes([], None)
            if after is not None:
                names = [n for n in names if n > after]
            page, rest = names[:limit], names[limit:]
            return MatchPrefixes(page, page[-1] if rest else None)

        return await asyncio.to_thread(scan)

    async def newest_in_match(self, match_id: str) -> datetime | None:
        """The newest file time under the match's folder; an empty folder counts as written when the folder was."""
        folder = self._path(f"matches/{match_id}")

        def scan() -> datetime | None:
            try:
                times = [f.stat().st_mtime for f in folder.rglob("*") if f.is_file()] or [folder.stat().st_mtime]
            except FileNotFoundError:
                return None
            return datetime.fromtimestamp(max(times), UTC)

        return await asyncio.to_thread(scan)


class R2BlobStore:
    name = "r2"
    durable = True

    def __init__(
        self,
        account_id: str,
        access_key_id: str,
        secret_access_key: str,
        bucket: str,
        *,
        client: Any | None = None,
    ) -> None:
        self._bucket = bucket
        if client is None:
            import boto3
            from botocore.config import Config

            client = boto3.client(
                "s3",
                endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
                aws_access_key_id=access_key_id,
                aws_secret_access_key=secret_access_key,
                region_name="auto",
                config=Config(connect_timeout=5, read_timeout=15, retries={"max_attempts": 3, "mode": "standard"}),
            )
        self._client = client

    async def _call(self, method: str, **kwargs: Any) -> Any:
        try:
            return await asyncio.to_thread(getattr(self._client, method), Bucket=self._bucket, **kwargs)
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "unknown")
            raise BlobStoreError(f"R2 {method} failed: {code}") from exc
        except BotoCoreError as exc:
            raise BlobStoreError(f"R2 {method} failed: {type(exc).__name__}") from exc

    async def put(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        await self._call("put_object", Key=_check_key(key), Body=data, ContentType=content_type)

    async def put_once(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> bool:
        try:
            await self._call("put_object", Key=_check_key(key), Body=data, ContentType=content_type, IfNoneMatch="*")
        except BlobStoreError as exc:
            cause = exc.__cause__
            if (
                isinstance(cause, ClientError)
                and cause.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 412
            ):
                return False
            raise
        return True

    async def get(self, key: str) -> bytes | None:
        try:
            response = await asyncio.to_thread(self._client.get_object, Bucket=self._bucket, Key=_check_key(key))
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "unknown")
            if code in ("NoSuchKey", "404"):
                return None
            raise BlobStoreError(f"R2 get_object failed: {code}") from exc
        except BotoCoreError as exc:
            raise BlobStoreError(f"R2 get_object failed: {type(exc).__name__}") from exc
        return await asyncio.to_thread(response["Body"].read)

    async def delete_prefix(self, prefix: str) -> None:
        """Delete every object whose key starts with `prefix` ("matches/<id>/")."""
        _check_key(prefix.rstrip("/"))
        keys: list[str] = []
        token: str | None = None
        while True:
            page = await self._call("list_objects_v2", Prefix=prefix, **({"ContinuationToken": token} if token else {}))
            keys.extend(obj["Key"] for obj in page.get("Contents", []))
            if not page.get("IsTruncated"):
                break
            token = page.get("NextContinuationToken")
        await self.delete(keys)

    async def list_match_prefixes(self, *, after: str | None = None, limit: int = 500) -> MatchPrefixes:
        """Up to `limit` `matches/<id>/` prefixes after `after`: ListObjectsV2
        with a delimiter, at most 1000 per call, so a `limit` above that takes several."""
        prefixes: list[str] = []
        start = {"StartAfter": f"{_MATCHES}{after}/~"} if after else {}
        token: str | None = None
        truncated = False
        last: str | None = None  # the cursor: the last prefix listed, valid or not
        while len(prefixes) < limit:
            page = await self._call(
                "list_objects_v2",
                Prefix=_MATCHES,
                Delimiter="/",
                MaxKeys=min(1000, limit - len(prefixes)),
                **({"ContinuationToken": token} if token else start),
            )
            for entry in page.get("CommonPrefixes", []):
                match_id = last = entry["Prefix"][len(_MATCHES) :].rstrip("/")
                if _match_id_ok(match_id):
                    prefixes.append(match_id)
            truncated = bool(page.get("IsTruncated"))
            if not truncated:
                break
            token = page.get("NextContinuationToken")
        return MatchPrefixes(prefixes, last if truncated else None)

    async def newest_in_match(self, match_id: str) -> datetime | None:
        """The newest LastModified under `matches/<id>/`, or None when the
        prefix is empty or holds more than _PREFIX_KEY_BUDGET keys (not known)."""
        prefix = f"{_MATCHES}{_check_key(match_id)}/"
        latest: datetime | None = None
        token: str | None = None
        seen = 0
        while True:
            page = await self._call("list_objects_v2", Prefix=prefix, **({"ContinuationToken": token} if token else {}))
            for obj in page.get("Contents", []):
                stamp = obj["LastModified"]
                latest = stamp if latest is None or stamp > latest else latest
                seen += 1
            if not page.get("IsTruncated"):
                return latest
            if seen >= _PREFIX_KEY_BUDGET:
                return None
            token = page.get("NextContinuationToken")

    async def delete(self, keys: Sequence[str]) -> None:
        checked = [_check_key(k) for k in keys]
        for start in range(0, len(checked), _DELETE_BATCH):
            batch = checked[start : start + _DELETE_BATCH]
            result = await self._call("delete_objects", Delete={"Objects": [{"Key": k} for k in batch], "Quiet": True})
            # Quiet mode still reports keys it failed to delete; don't treat them as gone.
            errors = (result or {}).get("Errors") or []
            if errors:
                first = errors[0]
                raise BlobStoreError(
                    f"R2 delete_objects failed for {len(errors)} key(s): {first.get('Code', 'unknown')}"
                )


def blobstore_from_env(local_root: Path) -> BlobStore:
    """R2 when any R2 variable is set (a partial configuration is an error), else a local folder."""
    if any(os.environ.get(name) for name in _R2_ENV[1:]):
        values = {name: os.environ.get(name, "") for name in _R2_ENV}
        missing = [name for name, value in values.items() if not value]
        if missing:
            raise BlobStoreError(f"R2 is partially configured; missing {', '.join(missing)}")
        return R2BlobStore(*values.values())
    return LocalBlobStore(local_root)
