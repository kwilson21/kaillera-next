"""Versioned Rollback input-training grants backed by the match database."""

from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Iterable
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import select, update
from sqlalchemy.dialects.sqlite import insert

from src import db
from src.schema import TrainingConsent

_RECEIPT = re.compile(r"[a-f0-9]{64}")
NOTICE_VERSION = 1


def enabled() -> bool:
    return os.environ.get("KN_INPUT_TRAINING_ENABLED") == "1"


@dataclass(frozen=True)
class Consent:
    contributor_id: str
    revision: int
    notice_version: int | None


def _receipt_hash(receipt: str) -> str:
    if not _RECEIPT.fullmatch(receipt):
        raise ValueError("Invalid training consent receipt")
    return hashlib.sha256(bytes.fromhex(receipt)).hexdigest()


async def get_consent(receipt: str) -> Consent | None:
    rows = await db.fetch(
        select(TrainingConsent.contributor_id, TrainingConsent.revision, TrainingConsent.notice_version).where(
            TrainingConsent.receipt_hash == _receipt_hash(receipt)
        )
    )
    if rows:
        return Consent(**rows[0])
    return None


async def current_grants(grants: Iterable[Consent]) -> set[Consent]:
    permitted = set(grants)
    if not permitted:
        return set()
    rows = await db.fetch(
        select(TrainingConsent.contributor_id, TrainingConsent.revision, TrainingConsent.notice_version).where(
            TrainingConsent.contributor_id.in_([grant.contributor_id for grant in permitted]),
            TrainingConsent.notice_version == NOTICE_VERSION,
        )
    )
    return permitted.intersection(Consent(**row) for row in rows)


async def grant_consent(receipt: str, expected_revision: int, notice_version: int) -> bool:
    """Record an explicit choice against the revision the participant saw."""
    receipt_hash = _receipt_hash(receipt)
    if expected_revision == 0:
        statement = (
            insert(TrainingConsent)
            .values(
                receipt_hash=receipt_hash,
                contributor_id=uuid4().hex,
                revision=1,
                notice_version=notice_version,
                updated_at=db.now(),
            )
            .on_conflict_do_nothing(index_elements=[TrainingConsent.receipt_hash])
        )
        return (await db.run(statement)).changes == 1

    statement = (
        update(TrainingConsent)
        .where(TrainingConsent.receipt_hash == receipt_hash, TrainingConsent.revision == expected_revision)
        .values(revision=expected_revision + 1, notice_version=notice_version, updated_at=db.now())
    )
    return (await db.run(statement)).changes == 1


async def withdraw_consent(receipt: str, *, create_tombstone: bool = True) -> None:
    receipt_hash = _receipt_hash(receipt)
    if not create_tombstone:
        # When input training is disabled, new grants are refused (404), so
        # only existing consent rows need to be revoked; avoid inserting
        # unauthenticated tombstone rows for unknown receipts.
        statement = (
            update(TrainingConsent)
            .where(TrainingConsent.receipt_hash == receipt_hash)
            .values(revision=TrainingConsent.revision + 1, notice_version=None, updated_at=db.now())
        )
        await db.run(statement)
        return
    # Keep a revision even if an initial grant has yet to arrive. A delayed
    # grant from before withdrawal must neither create nor revive consent.
    statement = (
        insert(TrainingConsent)
        .values(
            receipt_hash=receipt_hash,
            contributor_id=uuid4().hex,
            revision=1,
            notice_version=None,
            updated_at=db.now(),
        )
        .on_conflict_do_update(
            index_elements=[TrainingConsent.receipt_hash],
            set_={
                "revision": TrainingConsent.revision + 1,
                "notice_version": None,
                "updated_at": db.now(),
            },
        )
    )
    await db.run(statement)
