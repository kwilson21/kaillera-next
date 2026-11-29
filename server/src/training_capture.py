"""Volatile consent scopes for a live Rollback room."""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from uuid import uuid4

from src.training_consent import Consent
from src.training_store import TrainingStore

MAX_SEGMENTS_PER_MATCH = 256
EPOCH = re.compile(r"[0-9a-f]{32}")
BUILD = re.compile(r"[a-zA-Z0-9._-]{1,64}")

store: TrainingStore | None = None


@dataclass(frozen=True)
class Seat:
    slot: int
    player: str
    socket: str


@dataclass(frozen=True)
class Scope:
    match: str
    dataset_match: str
    game: str
    revision: str
    owner: Seat
    roster: tuple[Seat, ...]


@dataclass(frozen=True)
class Segment:
    id: str
    scope: Scope
    grant: Consent
    timing: tuple[tuple[Seat, Consent], ...]
    first_tag: int
    build: str
    captured_at: int


class RoomCapture:
    def __init__(self) -> None:
        self.grants: dict[Seat, Consent] = {}
        self.segments: dict[str, Segment] = {}
        self._by_epoch: dict[tuple[Seat, str], Segment] = {}
        self._owners: dict[str, str] = {}

    def open(
        self, scope: Scope, grant: Consent, epoch: str, first_tag: int, build: str, verified_peers: set[Consent]
    ) -> Segment | None:
        active = {seat: current for seat, current in self.grants.items() if seat in scope.roster}
        if self._owners.get(grant.contributor_id, scope.owner.player) != scope.owner.player:
            return None
        key = (scope.owner, epoch)
        previous = self._by_epoch.get(key)
        if previous is not None:
            if (previous.scope, previous.grant, previous.first_tag, previous.build) == (scope, grant, first_tag, build):
                return previous
            return None
        if len(self.segments) >= MAX_SEGMENTS_PER_MATCH:
            return None
        self._owners[grant.contributor_id] = scope.owner.player
        active[scope.owner] = grant
        self.grants = active
        timing = (
            tuple((seat, active[seat]) for seat in scope.roster)
            if len(scope.roster) >= 2
            and all(seat == scope.owner or active.get(seat) in verified_peers for seat in scope.roster)
            else ()
        )
        segment = Segment(uuid4().hex, scope, grant, timing, first_tag, build, int(time.time()))
        self.segments[segment.id] = self._by_epoch[key] = segment
        return segment

    def accepts(self, segment: Segment, scope: Scope, *, timing: bool) -> bool:
        original = segment.scope
        if (
            original.match != scope.match
            or original.owner != scope.owner
            or original.revision != scope.revision
            or original.game != scope.game
            or self.grants.get(scope.owner) != segment.grant
        ):
            return False
        if not timing:
            return True
        return (
            bool(segment.timing)
            and original.roster == scope.roster
            and all(self.grants.get(seat) == grant for seat, grant in segment.timing)
        )
