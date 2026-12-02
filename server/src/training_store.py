"""The consent-filtered index of private input and receiver timing traces."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import io
import json
import logging
import os
import re
import time
import zlib
from calendar import monthrange
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import uuid4

from sqlalchemy import ColumnElement, and_, delete, func, literal, or_, select, update
from sqlalchemy.dialects.sqlite import insert

from src import db
from src.blobstore import BlobStore, R2BlobStore
from src.schema import TrainingChunk, TrainingConsent, TrainingSegmentCut, TrainingStorageUsage
from src.training_consent import NOTICE_VERSION, Consent

DEFAULT_CAP_BYTES = 10 * 1024**3
MAX_CHUNK_BYTES = 1024**2
RESERVATION_SECONDS = 3600
_OPAQUE_ID = re.compile(r"[0-9a-f]{32}")
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class CaptureChunk:
    """Metadata from the server's capture scope and the validated trace."""

    match_id: str
    segment: str
    slot: int
    kind: Literal["owner", "timing"]
    sequence: int
    first_tag: int
    last_tag: int
    game_id: str
    rom_revision: str
    captured_at: int
    subjects: tuple[Consent, ...]

    def __post_init__(self) -> None:
        if not _OPAQUE_ID.fullmatch(self.match_id) or not _OPAQUE_ID.fullmatch(self.segment):
            raise ValueError("Invalid training capture scope")
        if not 0 <= self.slot < 4 or self.sequence < 0 or not 0 <= self.first_tag <= self.last_tag:
            raise ValueError("Invalid training chunk bounds")
        if self.game_id not in ("ssb64", "smash-remix") or not re.fullmatch(r"[a-zA-Z0-9._-]{1,64}", self.rom_revision):
            raise ValueError("Invalid training game revision")
        count = len(self.subjects)
        if not ((self.kind == "owner" and count == 1) or (self.kind == "timing" and 2 <= count <= 4)):
            raise ValueError("Invalid training consent scope")
        if len({consent.contributor_id for consent in self.subjects}) != count:
            raise ValueError("Duplicate training consent subject")


@dataclass(frozen=True)
class StagedChunk:
    chunk_id: str
    object_key: str


def expires_at(captured_at: int) -> int:
    """Eighteen UTC calendar months, clamped to the last day of the month."""
    capture = datetime.fromtimestamp(captured_at, UTC)
    year, month_index = divmod(capture.year * 12 + capture.month - 1 + 18, 12)
    month = month_index + 1
    day = min(capture.day, monthrange(year, month)[1])
    return int(capture.replace(year=year, month=month, day=day).timestamp())


def _grants_current(subjects: ColumnElement) -> ColumnElement[bool]:
    recorded = func.json_each(subjects).table_valued("value")
    contributor = func.json_extract(recorded.c.value, "$[0]")
    revision = func.json_extract(recorded.c.value, "$[1]")
    consent = TrainingConsent.__table__
    invalid = (
        select(1)
        .select_from(recorded.outerjoin(consent, consent.c.contributor_id == contributor))
        .where(
            or_(
                consent.c.notice_version.is_distinct_from(NOTICE_VERSION),
                consent.c.revision.is_distinct_from(revision),
            )
        )
        .correlate(TrainingChunk)
    )
    return and_(func.json_array_length(subjects) > 0, ~invalid.exists())


def _within_segment(match_id: ColumnElement, segment: ColumnElement, last_tag: ColumnElement) -> ColumnElement[bool]:
    cut = TrainingSegmentCut
    return ~(
        select(1)
        .where(cut.match_id == match_id, cut.segment == segment, cut.trusted_through < last_tag)
        .correlate(TrainingChunk)
        .exists()
    )


def chunk_is_eligible() -> ColumnElement[bool]:
    chunk = TrainingChunk
    return and_(
        chunk.expires_at > func.unixepoch(),
        _grants_current(chunk.subjects),
        _within_segment(chunk.match_id, chunk.segment, chunk.last_tag),
    )


def _reclaimable() -> ColumnElement[bool]:
    chunk = TrainingChunk
    return or_(
        chunk.state == "removing",
        ~chunk_is_eligible(),
        and_(chunk.state == "reserved", chunk.reserved_at <= func.unixepoch() - RESERVATION_SECONDS),
    )


class TrainingStore:
    def __init__(self, blobs: BlobStore, *, byte_limit: int = DEFAULT_CAP_BYTES) -> None:
        if byte_limit < 0:
            raise ValueError("Training byte limit must be non-negative")
        self._blobs = blobs
        self._byte_limit = byte_limit

    async def stage(self, capture: CaptureChunk, payload: bytes) -> StagedChunk | Literal["saved", "retry", "skipped"]:
        """Reserve the compressed size and write private bytes before any publication."""
        now = int(time.time())
        if not payload or len(payload) > MAX_CHUNK_BYTES or not 0 <= capture.captured_at <= now:
            return "skipped"
        if any(subject.notice_version != NOTICE_VERSION for subject in capture.subjects):
            return "skipped"
        expiry = expires_at(capture.captured_at)
        if expiry <= now:
            return "skipped"
        encoded = await asyncio.to_thread(gzip.compress, payload, mtime=0)
        digest = hashlib.sha256(encoded).hexdigest()
        identity = f"{capture.match_id}/{capture.segment}/{capture.slot}/{capture.kind}/{capture.sequence}"
        chunk_id = hashlib.sha256(identity.encode()).hexdigest()
        subjects = json.dumps(sorted((subject.contributor_id, subject.revision) for subject in capture.subjects))
        staged = StagedChunk(chunk_id, f"traces/{uuid4().hex}.json.gz")
        columns = {
            "chunk_id": chunk_id,
            "object_key": staged.object_key,
            "match_id": capture.match_id,
            "segment": capture.segment,
            "slot": capture.slot,
            "kind": capture.kind,
            "sequence": capture.sequence,
            "first_tag": capture.first_tag,
            "last_tag": capture.last_tag,
            "game_id": capture.game_id,
            "rom_revision": capture.rom_revision,
            "subjects": subjects,
            "sha256": digest,
            "size_bytes": len(encoded),
            "captured_at": capture.captured_at,
            "expires_at": expiry,
            "reserved_at": now,
            "state": "reserved",
        }
        reserve = (
            insert(TrainingChunk)
            .from_select(
                list(columns),
                select(*(literal(value) for value in columns.values()))
                .select_from(TrainingStorageUsage)
                .where(
                    TrainingStorageUsage.id == 1,
                    TrainingStorageUsage.allocated_bytes <= self._byte_limit - len(encoded),
                    literal(expiry) > func.unixepoch(),
                    _grants_current(literal(subjects)),
                    _within_segment(literal(capture.match_id), literal(capture.segment), literal(capture.last_tag)),
                ),
            )
            .on_conflict_do_nothing(index_elements=[TrainingChunk.chunk_id])
        )
        if not (await db.run(reserve)).changes:
            found = await db.fetch(
                select(TrainingChunk.state, TrainingChunk.object_key).where(
                    TrainingChunk.chunk_id == chunk_id,
                    TrainingChunk.subjects == subjects,
                    TrainingChunk.sha256 == digest,
                    TrainingChunk.first_tag == capture.first_tag,
                    TrainingChunk.last_tag == capture.last_tag,
                    TrainingChunk.game_id == capture.game_id,
                    TrainingChunk.rom_revision == capture.rom_revision,
                    chunk_is_eligible(),
                )
            )
            if not found:
                return "skipped"
            if found[0]["state"] == "ready":
                return "saved"
            if found[0]["state"] == "reserved":
                existing_key = found[0]["object_key"]
                created = await self._blobs.put_once(existing_key, encoded, "application/gzip")
                if created or await self._blobs.get(existing_key) == encoded:
                    return StagedChunk(chunk_id, existing_key)
                return "skipped"
            return "skipped"

        created = await self._blobs.put_once(staged.object_key, encoded, "application/gzip")
        if created or await self._blobs.get(staged.object_key) == encoded:
            return staged
        return "skipped"

    async def publish(self, staged: StagedChunk) -> bool:
        """Call after rechecking the server's live match and seat scope."""
        result = await db.run(
            update(TrainingChunk)
            .where(
                TrainingChunk.chunk_id == staged.chunk_id,
                TrainingChunk.object_key == staged.object_key,
                TrainingChunk.state.in_(("reserved", "ready")),
                chunk_is_eligible(),
            )
            .values(state="ready")
        )
        return bool(result.changes)

    async def exclude_after(self, match_id: str, segment: str, trusted_through: int) -> None:
        """Keep the earliest fault boundary across new or delayed reports."""
        write = insert(TrainingSegmentCut).values(match_id=match_id, segment=segment, trusted_through=trusted_through)
        await db.run(
            write.on_conflict_do_update(
                index_elements=[TrainingSegmentCut.match_id, TrainingSegmentCut.segment],
                set_={"trusted_through": func.min(TrainingSegmentCut.trusted_through, write.excluded.trusted_through)},
            )
        )

    async def candidate_matches(self, *, after: str = "", limit: int = 100) -> list[str]:
        """Matches with eligible timing; pair coverage is checked against the objects."""
        chunk = TrainingChunk
        rows = await db.fetch(
            select(chunk.match_id)
            .where(chunk.kind == "timing", chunk.state == "ready", chunk.match_id > after, chunk_is_eligible())
            .distinct()
            .order_by(chunk.match_id)
            .limit(limit)
        )
        return [row["match_id"] for row in rows]

    async def eligible(self, *, after: str = "", match_id: str | None = None, limit: int = 100) -> list[dict]:
        """Index records for the trainer, ordered for bounded scans."""
        chunk = TrainingChunk
        query = (
            select(
                chunk.chunk_id,
                chunk.object_key,
                chunk.match_id,
                chunk.segment,
                chunk.slot,
                chunk.kind,
                chunk.sequence,
                chunk.first_tag,
                chunk.last_tag,
                chunk.game_id,
                chunk.rom_revision,
                chunk.subjects,
                chunk.sha256,
                chunk.size_bytes,
                chunk.expires_at,
            )
            .where(chunk.state == "ready", chunk.chunk_id > after, chunk_is_eligible())
            .order_by(chunk.chunk_id)
            .limit(limit)
        )
        if match_id is not None:
            query = query.where(chunk.match_id == match_id)
        return await db.fetch(query)

    async def still_eligible(self, chunk_ids: set[str]) -> bool:
        chunk = TrainingChunk
        ordered = sorted(chunk_ids)
        # D1 permits 100 bindings per statement, including the consent and state filters.
        for offset in range(0, len(ordered), 90):
            selected = ordered[offset : offset + 90]
            count = await db.count(
                select(chunk.chunk_id).where(chunk.chunk_id.in_(selected), chunk.state == "ready", chunk_is_eligible())
            )
            if count != len(selected):
                return False
        return True

    async def read_payload(self, key: str, size: int, digest: str) -> bytes | None:
        if not 0 < size <= MAX_CHUNK_BYTES + 1024:
            return None
        encoded = await self._blobs.get(key)
        if encoded is None or len(encoded) != size or hashlib.sha256(encoded).hexdigest() != digest:
            return None

        def decompress() -> bytes | None:
            try:
                with gzip.GzipFile(fileobj=io.BytesIO(encoded)) as stream:
                    payload = stream.read(MAX_CHUNK_BYTES + 1)
                    return payload if 0 < len(payload) <= MAX_CHUNK_BYTES else None
            except (OSError, EOFError, zlib.error):
                return None

        return await asyncio.to_thread(decompress)

    async def sweep(self, *, limit: int = 200) -> int:
        """Reclaim revoked, expired, invalid, and abandoned bytes."""
        chunk = TrainingChunk
        now = int(time.time())
        candidates = await db.fetch(
            select(chunk.object_key, chunk.state, chunk.reserved_at)
            .where(_reclaimable())
            .order_by(chunk.expires_at, chunk.chunk_id)
            .limit(limit)
        )
        removed = 0
        for candidate in candidates:
            key = candidate["object_key"]
            prior_state = candidate["state"]
            reserved_at = int(candidate["reserved_at"] or 0)
            matched = await db.run(
                update(chunk).where(chunk.object_key == key, _reclaimable()).values(state="removing")
            )
            if not matched.changes:
                continue
            if prior_state == "reserved" and reserved_at > now - RESERVATION_SECONDS:
                # A create-only PUT may still be in flight for a fresh reservation;
                # fence it with an empty object so the late PUT cannot land payload bytes.
                await self._blobs.put(key, b"")
            else:
                # Ready chunks have already finished uploading and expired reservations
                # are past RESERVATION_SECONDS: delete the object instead of leaving a tombstone.
                await self._blobs.delete([key])
            removed += bool(
                (await db.run(delete(chunk).where(chunk.object_key == key, chunk.state == "removing"))).changes
            )
        return removed


def configured_store() -> TrainingStore | None:
    bucket = os.environ.get("KN_INPUT_TRAINING_R2_BUCKET")
    key = os.environ.get("KN_INPUT_TRAINING_R2_ACCESS_KEY_ID")
    secret = os.environ.get("KN_INPUT_TRAINING_R2_SECRET_ACCESS_KEY")
    account = os.environ.get("CF_ACCOUNT_ID")
    if not any((bucket, key, secret)):
        return None
    if not (bucket and key and secret and account) or bucket == os.environ.get("R2_BUCKET"):
        log.warning("Input training storage requires its own R2 bucket and credentials")
        return None
    try:
        byte_limit = int(os.environ.get("KN_INPUT_TRAINING_CAP_BYTES", DEFAULT_CAP_BYTES))
        if byte_limit < 0:
            raise ValueError
    except ValueError:
        log.warning("Invalid input training byte limit. New storage reservations are disabled.")
        byte_limit = 0
    return TrainingStore(R2BlobStore(account, key, secret, bucket), byte_limit=byte_limit)
