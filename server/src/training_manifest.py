"""Coverage and participant-disjoint sampling for a training milestone."""

from __future__ import annotations

import hashlib
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Literal

from src.training_dataset import Match, TrainingDataset

MILESTONES = (100, 250, 500, 1000)
MIN_MATCH_FRAMES = 480
MIN_LATE_INPUTS = 16
GAMES = ("ssb64", "smash-remix")
Split = Literal["train", "test"]


@dataclass(frozen=True)
class ManifestMatch:
    id: str
    game: str
    contributors: frozenset[str]
    sources: frozenset[str]
    frames: int
    late_inputs: int

    @classmethod
    def from_match(cls, match: Match) -> ManifestMatch:
        return cls(
            match.id,
            match.game,
            match.contributors,
            match.snapshot_ids,
            match.scored_frames,
            match.observed_late_inputs,
        )


@dataclass(frozen=True)
class Manifest:
    train: tuple[ManifestMatch, ...]
    test: tuple[ManifestMatch, ...]

    @property
    def fingerprint(self) -> str:
        return manifest_fingerprint(
            (split, match.id, match.sources)
            for split, matches in (("train", self.train), ("test", self.test))
            for match in matches
        )

    @property
    def count(self) -> int:
        return len(self.train) + len(self.test)

    def coverage(self) -> dict:
        return {
            split: {
                "matches": len(matches),
                "contributors": len({player for match in matches for player in match.contributors}),
                "games": dict(Counter(match.game for match in matches)),
                "frames": sum(match.frames for match in matches),
                "late_inputs": sum(match.late_inputs for match in matches),
            }
            for split, matches in (("train", self.train), ("test", self.test))
        }


def manifest_fingerprint(entries: Iterable[tuple[str, str, frozenset[str]]]) -> str:
    digest = hashlib.sha256(b"rollback-training-manifest-v1\0")
    for split, match_id, sources in sorted(entries):
        digest.update(split.encode() + b":" + match_id.encode() + b":" + b",".join(s.encode() for s in sorted(sources)))
        digest.update(b"\n")
    return digest.hexdigest()


def player_split(player: str) -> Split:
    """Keep a contributor in the same partition when newer data arrives."""
    digest = hashlib.sha256(f"rollback-training-holdout-v1:{player}".encode()).digest()
    return "test" if int.from_bytes(digest[:2]) < 19661 else "train"


def match_split(match: ManifestMatch) -> Split | None:
    if match.frames < MIN_MATCH_FRAMES or match.late_inputs < MIN_LATE_INPUTS or len(match.contributors) < 2:
        return None
    partitions = {player_split(player) for player in match.contributors}
    return partitions.pop() if len(partitions) == 1 else None


def _well_covered(matches: Sequence[ManifestMatch], *, players: int, per_game: int) -> bool:
    by_game = Counter(match.game for match in matches)
    return (
        all(by_game[game] >= per_game for game in GAMES)
        and len({player for match in matches for player in match.contributors}) >= players
    )


def _pick(matches: list[ManifestMatch], limit: int, *, players: int, per_game: int) -> tuple[ManifestMatch, ...]:
    # Reserve title and participant coverage before taking the remaining
    # matches in ID order. IDs are independent of game outcome.
    reserved: dict[str, ManifestMatch] = {}
    for game in GAMES:
        for match in [m for m in matches if m.game == game][:per_game]:
            reserved[match.id] = match
    covered = {player for match in reserved.values() for player in match.contributors}
    for match in matches:
        if len(covered) >= players:
            break
        if not match.contributors.issubset(covered):
            reserved[match.id] = match
            covered.update(match.contributors)
    for match in matches:
        if len(reserved) >= limit:
            break
        reserved[match.id] = match
    return tuple(sorted(reserved.values(), key=lambda match: match.id))


def select_manifest(matches: Iterable[ManifestMatch], milestone: int) -> Manifest | None:
    groups: dict[Split, list[ManifestMatch]] = {"train": [], "test": []}
    unique = {match.id: match for match in matches}
    for match in sorted(unique.values(), key=lambda match: match.id):
        if partition := match_split(match):
            groups[partition].append(match)
    train, test = groups["train"], groups["test"]
    if (
        len(train) + len(test) < milestone
        or len(train) < (milestone + 1) // 2
        or len(test) < max(8, milestone // 20)
        or not _well_covered(train, players=8, per_game=8)
        or not _well_covered(test, players=4, per_game=3)
    ):
        return None
    test_limit = min(len(test), max(milestone // 5, milestone - len(train), 8))
    return Manifest(
        _pick(train, milestone - test_limit, players=8, per_game=8),
        _pick(test, test_limit, players=4, per_game=3),
    )


async def scan_manifest(dataset: TrainingDataset, milestone: int) -> Manifest | None:
    sources: list[ManifestMatch] = []
    async for match in dataset.matches():
        item = ManifestMatch.from_match(match)
        if match_split(item) is not None:
            sources.append(item)
            if (
                len(sources) >= milestone
                and len(sources) % 25 == 0
                and (manifest := select_manifest(sources, milestone))
            ):
                return manifest
    return select_manifest(sources, milestone)


async def load_manifest_match(dataset: TrainingDataset, expected: ManifestMatch) -> Match | None:
    match = await dataset.match(expected.id, snapshot=expected.sources)
    if match is None or ManifestMatch.from_match(match) != expected:
        return None
    return match
