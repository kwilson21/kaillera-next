"""Stored training traces with server-attested consent-to-seat bindings."""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from src.api.payloads import TrainingOwnerFrame, TrainingTimingEvent
from src.training_consent import Consent

SeatGrant = tuple[
    Annotated[int, Field(ge=0, le=3)],
    Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")],
    Annotated[int, Field(ge=1, le=2**53 - 1)],
]


class TraceMetadata(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    version: Literal[2]
    build: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    seats: list[SeatGrant] = Field(min_length=1, max_length=4)


class OwnerTrace(TraceMetadata):
    frames: list[TrainingOwnerFrame] = Field(min_length=1, max_length=600)


class TimingTrace(TraceMetadata):
    events: list[TrainingTimingEvent] = Field(min_length=1, max_length=2400)


def encode_trace(
    build: str,
    seats: Sequence[tuple[int, Consent]],
    *,
    frames: list[TrainingOwnerFrame] | None = None,
    events: list[TrainingTimingEvent] | None = None,
) -> bytes:
    metadata = {
        "version": 2,
        "build": build,
        "seats": [(slot, grant.contributor_id, grant.revision) for slot, grant in seats],
    }
    if events is None:
        return OwnerTrace(**metadata, frames=frames).model_dump_json().encode()
    return TimingTrace(**metadata, events=events).model_dump_json().encode()


def grants_match_index(trace: TraceMetadata, subjects: str) -> bool:
    index_grants = json.loads(subjects)
    trace_grants = sorted([[contributor, revision] for _, contributor, revision in trace.seats])
    return (
        len({slot for slot, _, _ in trace.seats}) == len(trace.seats)
        and len({contributor for _, contributor, _ in trace.seats}) == len(trace.seats)
        and trace_grants == index_grants
    )


def trace_delay(events: Sequence[TrainingTimingEvent], remote_slots: set[int], first: int, last: int) -> int | None:
    """Only full forward frames with feeds before their advance can be paired."""
    if not remote_slots or first > last:
        return None
    expected_frame = first
    delay = None
    for event in events:
        if event.frame != expected_frame or expected_frame > last:
            return None
        if event.kind == "feed":
            if event.slot not in remote_slots or event.tag < 0:
                return None
            continue
        observed_delay = event.frame - event.tag
        if event.slot is not None or not 0 <= observed_delay <= 64:
            return None
        if delay is None:
            delay = observed_delay
        elif observed_delay != delay:
            return None
        expected_frame += 1
    return delay if expected_frame == last + 1 else None
