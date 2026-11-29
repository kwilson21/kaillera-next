"""D1 leases and eligibility fences for offline input-training results."""

from __future__ import annotations

import json
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import ColumnElement, and_, delete, func, literal, or_, select, true, update
from sqlalchemy.dialects.sqlite import insert

from src import db
from src.schema import TrainingChunk, TrainingJob, TrainingJobMatch
from src.training_manifest import Manifest
from src.training_store import chunk_is_eligible

LEASE_SECONDS = 15 * 60
MAX_SOURCES_PER_MATCH = 24_000
MAX_SOURCE_BATCH_BYTES = 2 * 1024 * 1024


@dataclass(frozen=True)
class Job:
    milestone: int
    attempt: str
    manifest: str


def _within_lease(job: Job) -> tuple[ColumnElement[bool], ...]:
    return (
        TrainingJob.milestone == job.milestone,
        TrainingJob.attempt == job.attempt,
        TrainingJob.manifest == job.manifest,
        TrainingJob.state == "running",
        TrainingJob.lease_until > func.unixepoch(),
    )


def _sources_allowed() -> ColumnElement[bool]:
    job, match, chunk = TrainingJob, TrainingJobMatch, TrainingChunk
    source = func.json_each(match.sources).table_valued("value")
    joined = match.__table__.join(source, true()).outerjoin(chunk.__table__, chunk.chunk_id == source.c.value)
    invalid = (
        select(1)
        .select_from(joined)
        .where(
            match.attempt == job.attempt,
            or_(
                chunk.chunk_id.is_(None), chunk.match_id != match.match_id, chunk.state != "ready", ~chunk_is_eligible()
            ),
        )
        .correlate(job)
    )
    count = select(func.count()).select_from(match).where(match.attempt == job.attempt).correlate(job).scalar_subquery()
    return and_(count == job.match_count, ~invalid.exists())


async def retire_invalid() -> None:
    """Clear results with an expired, cut, erased or withdrawn source."""
    job, match = TrainingJob, TrainingJobMatch
    await db.run(
        update(job)
        .where(job.state == "evaluated", ~_sources_allowed())
        .values(state="invalid", report=None, evaluated_at=None)
    )
    retained = select(1).where(job.attempt == match.attempt, job.state != "invalid").correlate(match)
    await db.run(delete(match).where(~retained.exists()))


async def remaining_milestones(milestones: tuple[int, ...]) -> tuple[int, ...]:
    rows = await db.fetch(select(TrainingJob.milestone).where(TrainingJob.state == "evaluated"))
    done = {row["milestone"] for row in rows}
    return tuple(milestone for milestone in milestones if milestone not in done)


async def claim(milestone: int, manifest: Manifest) -> Job | None:
    job = Job(milestone, uuid4().hex, manifest.fingerprint)
    if manifest.count != milestone:
        return None
    matches = [
        (partition, match.id, sorted(match.sources))
        for partition, entries in (("train", manifest.train), ("test", manifest.test))
        for match in entries
    ]
    if len({match_id for _, match_id, _ in matches}) != milestone or any(
        not 0 < len(sources) <= MAX_SOURCES_PER_MATCH for _, _, sources in matches
    ):
        return None

    table = TrainingJob.__table__
    in_progress = select(1).where(table.c.state == "running", table.c.lease_until > func.unixepoch())
    values = {
        "milestone": milestone,
        "attempt": job.attempt,
        "manifest": job.manifest,
        "match_count": manifest.count,
        "state": "running",
        "lease_until": func.unixepoch() + LEASE_SECONDS,
    }
    lease = values.pop("lease_until")
    row = select(*(literal(value) for value in values.values()), lease).where(~in_progress.exists())
    columns = [*values, "lease_until"]
    write = insert(table).from_select(columns, row, include_defaults=False)
    write = write.on_conflict_do_update(
        index_elements=[table.c.milestone],
        set_={
            **{column: write.excluded[column] for column in columns if column != "milestone"},
            "report": None,
            "evaluated_at": None,
        },
        where=table.c.state != "evaluated",
    )
    if not (await db.run(write)).changes:
        return None

    # Every batch is fenced so an interrupted writer cannot populate a retry.
    has_lease = select(1).where(*_within_lease(job)).exists()
    entries = []
    batch_bytes = 0
    for partition, match_id, sources in matches:
        encoded = json.dumps(sources, separators=(",", ":"))
        if entries and (len(entries) >= 32 or batch_bytes + len(encoded) > MAX_SOURCE_BATCH_BYTES):
            await db.run_batch(entries)
            entries.clear()
            batch_bytes = 0
        row = select(literal(job.attempt), literal(match_id), literal(partition), literal(encoded))
        entries.append(
            insert(TrainingJobMatch).from_select(["attempt", "match_id", "partition", "sources"], row.where(has_lease))
        )
        batch_bytes += len(encoded)
    if entries:
        await db.run_batch(entries)
    if not await can_evaluate(job):
        await abandon(job)
        return None
    return job


async def can_evaluate(job: Job) -> bool:
    return bool(await db.fetch(select(TrainingJob.milestone).where(*_within_lease(job), _sources_allowed())))


async def renew(job: Job) -> bool:
    write = update(TrainingJob).where(*_within_lease(job)).values(lease_until=func.unixepoch() + LEASE_SECONDS)
    return bool((await db.run(write)).changes)


async def abandon(job: Job) -> None:
    await db.run(update(TrainingJob).where(*_within_lease(job)).values(state="invalid", lease_until=0))


async def record_result(job: Job, report: dict) -> bool:
    write = (
        update(TrainingJob)
        .where(*_within_lease(job), _sources_allowed())
        .values(
            state="evaluated", lease_until=0, report=json.dumps(report, allow_nan=False), evaluated_at=func.unixepoch()
        )
    )
    return bool((await db.run(write)).changes)


async def result(milestone: int) -> dict | None:
    rows = await db.fetch(
        select(TrainingJob.report).where(
            TrainingJob.milestone == milestone, TrainingJob.state == "evaluated", _sources_allowed()
        )
    )
    return json.loads(rows[0]["report"]) if rows else None
