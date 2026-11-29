"""Join verified receiver timelines to the exact consenting input authors."""

from __future__ import annotations

import asyncio
from bisect import bisect_right
from collections import defaultdict
from collections.abc import AsyncIterator, Callable, Iterator, Sequence
from dataclasses import dataclass
from typing import Generic, TypeVar

from pydantic import ValidationError

from src.api.payloads import TrainingOwnerFrame, TrainingReplayEngine, TrainingTimingEvent
from src.training_store import TrainingStore
from src.training_trace import OwnerTrace, SeatGrant, TimingTrace, grants_match_index, trace_delay

T = TypeVar("T", OwnerTrace, TimingTrace)
PAGE_SIZE = 100
WARMUP_FRAMES = 32


@dataclass(frozen=True)
class Chunk(Generic[T]):
    id: str
    first: int
    last: int
    data: T


@dataclass(frozen=True)
class OwnerRun:
    chunks: tuple[Chunk[OwnerTrace], ...]
    starts: tuple[int, ...]

    def lookup(self, tag: int) -> tuple[TrainingOwnerFrame, str] | None:
        index = bisect_right(self.starts, tag) - 1
        if index < 0:
            return None
        chunk = self.chunks[index]
        if tag > chunk.last:
            return None
        return chunk.data.frames[tag - chunk.first], chunk.id

    def covers(self, tag: int) -> bool:
        return self.starts[0] <= tag <= self.chunks[-1].last


@dataclass(frozen=True)
class Feed:
    slot: int
    tag: int
    input: TrainingOwnerFrame


@dataclass(frozen=True)
class NativeStep:
    frame_adv: int
    replay_frame: int | None


@dataclass(frozen=True)
class Frame:
    applied_tag: int
    inputs: tuple[TrainingOwnerFrame, ...]
    actions: tuple[Feed | NativeStep, ...]
    owner_input: TrainingOwnerFrame | None = None
    forward_adv: int | None = None
    baseline_rollbacks: int | None = None

    @property
    def feeds(self) -> tuple[Feed, ...]:
        return tuple(action for action in self.actions if isinstance(action, Feed))


@dataclass(frozen=True)
class Window:
    receiver: int
    seats: tuple[SeatGrant, ...]
    first_frame: int
    delay: int
    build: str
    frames: tuple[Frame, ...]
    source_ids: frozenset[str]
    engine: TrainingReplayEngine | None = None

    @property
    def warmup(self) -> int:
        return max(WARMUP_FRAMES, self.engine.maxFrames + self.delay + 1) if self.engine else WARMUP_FRAMES

    @property
    def scored_frames(self) -> int:
        return max(0, len(self.frames) - self.warmup)


@dataclass(frozen=True)
class Match:
    id: str
    game: str
    revision: str
    windows: tuple[Window, ...]
    snapshot_ids: frozenset[str] = frozenset()

    @property
    def contributors(self) -> frozenset[str]:
        return frozenset(contributor for window in self.windows for _, contributor, _ in window.seats)

    @property
    def source_ids(self) -> frozenset[str]:
        return frozenset(chunk for window in self.windows for chunk in window.source_ids)

    @property
    def scored_frames(self) -> int:
        """Count covered simulation frames once, regardless of receiver count."""
        ranges = sorted(
            (window.first_frame + window.warmup, window.first_frame + len(window.frames)) for window in self.windows
        )
        count = end = 0
        for first, last in ranges:
            count += max(0, last - max(first, end))
            end = max(end, last)
        return count

    @property
    def observed_late_inputs(self) -> int:
        """Missing inputs that later reached a receiver inside the same verified window."""
        total = 0
        for window in self.windows:
            warmup = window.warmup
            received = {slot: set() for slot, _, _ in window.seats if slot != window.receiver}
            missing = {slot: set() for slot in received}
            for offset, frame in enumerate(window.frames):
                for feed in frame.feeds:
                    received[feed.slot].add(feed.tag)
                    if feed.tag in missing[feed.slot]:
                        missing[feed.slot].remove(feed.tag)
                        total += 1
                if offset >= warmup:
                    for slot, tags in received.items():
                        if frame.applied_tag not in tags:
                            missing[slot].add(frame.applied_tag)
        return total


def _runs(chunks: Sequence[Chunk[T]]) -> Iterator[tuple[Chunk[T], ...]]:
    ordered = sorted(chunks, key=lambda chunk: (chunk.first, chunk.last))
    run_start = 0
    for i, (previous, current) in enumerate(zip(ordered, ordered[1:], strict=False), 1):
        if current.first <= previous.last:
            # A legitimate stream is append-only with no overlapping ranges.
            return
        if current.first > previous.last + 1:
            yield tuple(ordered[run_start:i])
            run_start = i
    if ordered:
        yield tuple(ordered[run_start:])


def _unique_run(runs: Sequence[OwnerRun], tag: int) -> OwnerRun | None:
    owner = None
    for run in runs:
        if run.covers(tag):
            if owner is not None:
                return None
            owner = run
    return owner


def _timing_windows(
    receiver: int,
    timing: tuple[Chunk[TimingTrace], ...],
    owners: dict[SeatGrant, list[OwnerRun]],
) -> Iterator[Window]:
    if not timing:
        return
    metadata = timing[0].data
    seats = tuple(sorted(metadata.seats))
    by_slot = {slot: index for index, (slot, _, _) in enumerate(seats)}
    if not all(seat in owners for seat in seats):
        return

    active = ()
    first_frame = 0
    frames: list[Frame] = []
    source_ids: set[str] = set()
    delay = timing[0].first - next(event.tag for event in timing[0].data.events if event.kind == "advance")

    def finish() -> Window | None:
        window = Window(
            receiver, seats, first_frame, delay, metadata.build, tuple(frames), frozenset(source_ids), metadata.engine
        )
        return window if window.scored_frames else None

    for chunk in timing:
        pending: list[TrainingTimingEvent] = []
        for event in chunk.data.events:
            if event.kind != "advance":
                pending.append(event)
                continue
            chosen = tuple(_unique_run(owners[seat], event.tag) for seat in seats)
            inputs = []
            actions: list[Feed | NativeStep] = []
            owner_input = None
            used = {chunk.id}
            if any(run is None for run in chosen) or event.frame - event.tag != delay:
                chosen = ()
            else:
                for run in chosen:
                    assert run is not None
                    found = run.lookup(event.tag)
                    assert found is not None
                    value, source = found
                    inputs.append(value)
                    used.add(source)
                for received in pending:
                    if received.kind != "feed":
                        assert received.frameAdv is not None
                        actions.append(
                            NativeStep(received.frameAdv, received.tag if received.kind == "replay" else None)
                        )
                        continue
                    run = chosen[by_slot[received.slot]]
                    assert run is not None
                    # A feed can arrive ahead of this frame. It must still belong
                    # to the same contiguous author span as this frame's labels.
                    found = run.lookup(received.tag)
                    if found is None or _unique_run(owners[seats[by_slot[received.slot]]], received.tag) is not run:
                        chosen = ()
                        break
                    value, source = found
                    actions.append(Feed(received.slot, received.tag, value))
                    used.add(source)
                if chosen and metadata.engine is not None:
                    index = by_slot[receiver]
                    local = chosen[index]
                    assert local is not None
                    found = local.lookup(event.frame)
                    if found is None or _unique_run(owners[seats[index]], event.frame) is not local:
                        chosen = ()
                    else:
                        owner_input, source = found
                        used.add(source)
            pending = []
            if not chosen or any(old is not new for old, new in zip(active, chosen, strict=False)):
                if window := finish():
                    yield window
                frames = []
                source_ids = set()
                active = ()
            if not chosen:
                continue
            if not frames:
                first_frame = event.frame
            active = chosen
            source_ids.update(used)
            frames.append(Frame(event.tag, tuple(inputs), tuple(actions), owner_input, event.frameAdv, event.rollbacks))
    if window := finish():
        yield window


class TrainingDataset:
    def __init__(self, store: TrainingStore, *, verify_window: Callable[[Window], bool] | None = None) -> None:
        self.store = store
        self._verify_window = verify_window

    async def _traces(
        self, match_id: str, snapshot: frozenset[str] | None
    ) -> AsyncIterator[tuple[dict, OwnerTrace | TimingTrace]]:
        after = ""
        while rows := await self.store.eligible(after=after, match_id=match_id, limit=PAGE_SIZE):
            after = rows[-1]["chunk_id"]
            selected = rows if snapshot is None else [row for row in rows if row["chunk_id"] in snapshot]
            for offset in range(0, len(selected), 8):
                page = selected[offset : offset + 8]
                payloads = await asyncio.gather(
                    *(self.store.read_payload(row["object_key"], row["size_bytes"], row["sha256"]) for row in page)
                )
                for row, payload in zip(page, payloads, strict=True):
                    if payload is None:
                        continue
                    try:
                        model = OwnerTrace if row["kind"] == "owner" else TimingTrace
                        trace = model.model_validate_json(payload)
                        if grants_match_index(trace, row["subjects"]):
                            yield row, trace
                    except (ValidationError, ValueError):
                        continue

    async def match(self, match_id: str, *, snapshot: frozenset[str] | None = None) -> Match | None:
        owner_segments: dict[tuple[SeatGrant, str, str], list[Chunk[OwnerTrace]]] = defaultdict(list)
        timing_segments: dict[tuple[int, str, str, tuple[SeatGrant, ...], int, int, bool], list[Chunk[TimingTrace]]] = (
            defaultdict(list)
        )
        scope = None
        verified_ids: set[str] = set()
        async for row, trace in self._traces(match_id, snapshot):
            identity = row["game_id"], row["rom_revision"]
            if scope is not None and scope != identity:
                return None
            scope = identity
            first, last, slot = row["first_tag"], row["last_tag"], row["slot"]
            if isinstance(trace, OwnerTrace):
                if len(trace.seats) != 1 or trace.seats[0][0] != slot or len(trace.frames) != last - first + 1:
                    continue
                key = trace.seats[0], row["segment"], trace.build
                owner_segments[key].append(Chunk(row["chunk_id"], first, last, trace))
            else:
                slots = {seat[0] for seat in trace.seats}
                delay = trace_delay(trace.events, slots - {slot}, first, last, trace.engine)
                if slot not in slots or delay is None:
                    continue
                max_frames = trace.engine.maxFrames if trace.engine else 0
                true_mode = trace.engine.trueRollback if trace.engine else False
                key = slot, row["segment"], trace.build, tuple(sorted(trace.seats)), delay, max_frames, true_mode
                timing_segments[key].append(Chunk(row["chunk_id"], first, last, trace))
            verified_ids.add(row["chunk_id"])

        if scope is None or (snapshot is not None and verified_ids != snapshot):
            return None
        owners: dict[SeatGrant, list[OwnerRun]] = defaultdict(list)
        for (seat, _, _), chunks in owner_segments.items():
            owners[seat].extend(OwnerRun(run, tuple(chunk.first for chunk in run)) for run in _runs(chunks))
        windows = tuple(
            window
            for (receiver, *_), chunks in sorted(timing_segments.items())
            for run in _runs(chunks)
            for window in _timing_windows(receiver, run, owners)
            if self._verify_window is None or self._verify_window(window)
        )
        # Keep the overlapping ranges examined by the join so loading a
        # frozen snapshot cannot make a formerly ambiguous label usable.
        match = Match(match_id, *scope, windows, frozenset(verified_ids))
        if not windows or not await self.store.still_eligible(verified_ids):
            return None
        return match

    async def matches(self) -> AsyncIterator[Match]:
        after = ""
        while candidates := await self.store.candidate_matches(after=after, limit=PAGE_SIZE):
            after = candidates[-1]
            for match_id in candidates:
                if match := await self.match(match_id):
                    yield match
