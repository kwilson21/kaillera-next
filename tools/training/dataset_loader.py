"""Directory loader & game-aware contributor-disjoint splitter for v2 datasets (zero server/ imports)."""

from __future__ import annotations

import itertools
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from tools.training.dataset import (
    JoinedReplayMatch,
    RealRecord,
    _build_replay_frames,
    extract_records_from_krec,
    extract_records_from_samples,
    game_id_for_rom,
    join_krec_to_replay_match,
    parse_training_chunk_manifest,
)
from tools.training.krec_codec import (
    DecodedKrecFile,
    N64Input,
    TrainingArrivalSample,
    _parse_arrival_samples,
    load_krec_v2,
)

REQUIRED_SPLIT_GAMES: tuple[str, ...] = ("ssb64", "smash-remix")


@dataclass(frozen=True)
class _MatchMeta:
    contributor_ids: tuple[str, ...]
    player_count: int | None = None
    delay: int | None = None
    receiver_slot: int | None = None


@dataclass
class _MatchGroup:
    key: tuple[str, int]
    contributors: set[str] = field(default_factory=set)
    games: set[str] = field(default_factory=set)
    author_inputs: dict[tuple[int, int], N64Input] = field(default_factory=dict)
    krecs: list[tuple[DecodedKrecFile, int]] = field(default_factory=list)
    manifests_by_slot: dict[int, list[dict[str, Any]]] = field(default_factory=dict)
    player_count: int | None = None
    delay: int | None = None
    records: list[RealRecord] = field(default_factory=list)
    replay_matches: list[JoinedReplayMatch] = field(default_factory=list)


def _norm_contribs(raw: Any, source: Path) -> tuple[str, ...]:
    if not isinstance(raw, list) or not raw or any(not isinstance(c, str) or not c.strip() for c in raw):
        raise ValueError(f"Trusted non-empty contributorIds list required in {source}")
    return tuple(dict.fromkeys(c.strip() for c in raw))


def _opt_int(raw: Any, name: str, lo: int, hi: int, source: Path) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or not lo <= raw <= hi:
        raise ValueError(f"Invalid {name}={raw!r} in {source} (expected {lo}..{hi})")
    return raw


def _parse_meta(payload: Any, source: Path) -> tuple[_MatchMeta, tuple[str, int] | None]:
    if not isinstance(payload, dict):
        raise ValueError(f"Metadata file {source} must be a JSON object")
    contribs = _norm_contribs(payload.get("contributorIds"), source)
    pc = _opt_int(payload.get("playerCount"), "playerCount", 1, 4, source)
    delay = _opt_int(payload.get("delay"), "delay", 0, 12, source)
    r_slot = _opt_int(payload.get("receiverSlot"), "receiverSlot", 0, 3, source)
    if pc is not None and r_slot is not None and r_slot >= pc:
        raise ValueError(f"receiverSlot={r_slot} exceeds playerCount={pc} in {source}")
    m_key = (str(payload["matchId"]), int(payload.get("attemptId", 0))) if "matchId" in payload else None
    return _MatchMeta(contribs, pc, delay, r_slot), m_key


def _sidecar_candidates(artifact_path: Path) -> tuple[Path, ...]:
    name, low = artifact_path.name, artifact_path.name.lower()
    stem = (
        name[:-9]
        if low.endswith(".knrec.gz")
        else name[:-8]
        if low.endswith(".krec.gz")
        else name[:-14]
        if low.endswith(".manifest.json")
        else artifact_path.stem
    )
    return (Path(f"{artifact_path}.meta.json"), artifact_path.with_name(f"{stem}.meta.json"))


def _pick_meta(path: Path, key: tuple[str, int], by_path: dict[Path, _MatchMeta], by_match: dict[tuple[str, int], _MatchMeta]) -> _MatchMeta | None:
    return next((by_path[c] for c in _sidecar_candidates(path) if c in by_path), by_match.get(key))


def _dedup_samples(samples: list[TrainingArrivalSample]) -> tuple[TrainingArrivalSample, ...]:
    seen: set[tuple[int, int, int]] = set()
    out: list[TrainingArrivalSample] = []
    for s in samples:
        sig = (s.slot, s.frame, s.emulated_frame_at_arrival)
        if sig not in seen:
            seen.add(sig)
            out.append(s)
    return tuple(out)


def split_items_by_contributor(
    items: list[tuple[frozenset[str], int, set[str]]],
) -> tuple[list[int], list[int]]:
    """Partition items into contributor-disjoint (train_indices, test_indices) covering all required games."""
    if len(items) < 2:
        return list(range(len(items))), []
    adj: dict[int, set[int]] = {i: set() for i in range(len(items))}
    by_contrib: dict[str, list[int]] = {}
    for idx, (contribs, _, _) in enumerate(items):
        for c in contribs:
            for prev in by_contrib.get(c, ()):
                adj[idx].add(prev)
                adj[prev].add(idx)
            by_contrib.setdefault(c, []).append(idx)

    seen: set[int] = set()
    components: list[tuple[int, set[str], list[int]]] = []
    for idx in range(len(items)):
        if idx in seen:
            continue
        stack, comp, games = [idx], [], set()
        seen.add(idx)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            games.update(items[cur][2])
            for nxt in adj[cur]:
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        components.append((sum(items[i][1] for i in comp), games, sorted(comp)))

    if len(components) < 2:
        return list(range(len(items))), []

    components.sort(key=lambda c: c[0])
    req_set = frozenset(g for g in REQUIRED_SPLIT_GAMES if any(g in c[1] for c in components))
    selected: set[int] = set()
    test_weight = 0
    if req_set:
        sig_counts: dict[frozenset[str], int] = {}
        candidates: list[int] = []
        for ci, (_, games, _) in enumerate(components):
            sig = frozenset(games & req_set)
            if sig and sig_counts.get(sig, 0) < 2:
                sig_counts[sig] = sig_counts.get(sig, 0) + 1
                candidates.append(ci)
        best_score: tuple[int, int, int, int] | None = None
        best_sub: tuple[int, ...] = ()
        max_k = min(len(req_set), len(components) - 1, len(candidates))
        for k in range(1, max_k + 1):
            for sub in itertools.combinations(candidates, k):
                sub_set = set(sub)
                c_test = set().union(*(components[ci][1] for ci in sub)) & req_set
                c_train = set().union(*(components[ci][1] for ci in range(len(components)) if ci not in sub_set)) & req_set
                score = (len(c_test), len(c_train), -sum(components[ci][0] for ci in sub), -len(sub))
                if best_score is None or score > best_score:
                    best_score = score
                    best_sub = sub
        selected.update(best_sub)
        test_weight = sum(components[ci][0] for ci in selected)

    target_test = max(1, sum(w for _, w, _ in items) // 5)
    for ci, (weight, _, _) in enumerate(components):
        if ci not in selected and test_weight < target_test and len(selected) + 1 < len(components):
            selected.add(ci)
            test_weight += weight

    train_idx = [i for ci, (_, _, comp) in enumerate(components) if ci not in selected for i in comp]
    test_idx = [i for ci, (_, _, comp) in enumerate(components) if ci in selected for i in comp]
    return train_idx, test_idx


def _finalize_group(group: _MatchGroup, *, require_replay_metadata: bool) -> None:
    covered_slots: set[int] = set()
    contribs = tuple(sorted(group.contributors))
    for decoded, r_slot in group.krecs:
        covered_slots.add(r_slot)
        extra_chunks = group.manifests_by_slot.get(r_slot, ())
        if extra_chunks:
            merged_arrivals = _dedup_samples(
                [*decoded.arrival_samples, *(s for chunk in extra_chunks for s in _parse_arrival_samples(chunk["samples"]))]
            )
            merged_dec = DecodedKrecFile(
                header=decoded.header,
                records=decoded.records,
                checkpoints=decoded.checkpoints,
                arrival_samples=merged_arrivals,
                markers=decoded.markers,
            )
            match = join_krec_to_replay_match(merged_dec, contributor_ids=contribs, receiver_slot=r_slot)
        else:
            match = join_krec_to_replay_match(decoded, contributor_ids=contribs, receiver_slot=r_slot)
        group.records.extend(match.records)
        group.replay_matches.append(match)
        group.games.add(match.game_id)

    for r_slot, chunk_list in sorted(group.manifests_by_slot.items()):
        if r_slot in covered_slots:
            continue
        samples = _dedup_samples([s for chunk in chunk_list for s in _parse_arrival_samples(chunk["samples"])])
        recs = extract_records_from_samples(samples, group.author_inputs or None)
        rom_sha = str(chunk_list[0]["romSha256"])
        game_id = game_id_for_rom(rom_sha)
        group.games.add(game_id)
        group.records.extend(recs)
        if group.player_count is None or group.delay is None:
            if require_replay_metadata:
                raise ValueError(f"Missing trusted playerCount/delay metadata for manifest match {group.key[0]!r}")
            continue
        if r_slot >= group.player_count or any(s.slot >= group.player_count for s in samples):
            raise ValueError(f"Manifest slot exceeds playerCount={group.player_count} for match {group.key[0]!r}")
        frames_out, arrive_out = _build_replay_frames((), samples, group.player_count, group.delay)
        group.replay_matches.append(
            JoinedReplayMatch(
                match_id=group.key[0],
                attempt_id=group.key[1],
                game_id=game_id,
                rom_sha256=rom_sha,
                contributor_ids=contribs,
                delay=group.delay,
                player_count=group.player_count,
                receiver_slot=r_slot,
                frames=frames_out,
                arrive_frames=arrive_out,
                records=tuple(recs),
            )
        )


def load_v2_dataset_bundle(
    dataset_dir: Path,
    max_matches: int = 40,
    *,
    require_replay_metadata: bool = True,
    game_weights: dict[str, float] | None = None,
) -> tuple[list[RealRecord], list[RealRecord], list[JoinedReplayMatch], int]:
    """Load consented v2 `.krec` and grouped manifest chunks with trusted contributor & multiplayer metadata."""
    if not dataset_dir.exists():
        return [], [], [], 0

    meta_by_path: dict[Path, _MatchMeta] = {}
    meta_by_match: dict[tuple[str, int], _MatchMeta] = {}
    manifests: list[tuple[Path, dict[str, Any]]] = []
    krec_paths: list[Path] = []

    for path in sorted(dataset_dir.rglob("*")):
        if not path.is_file():
            continue
        low = path.name.lower()
        if low.endswith((".knrec", ".knrec.gz", ".krec", ".krec.gz")):
            krec_paths.append(path)
        elif low.endswith(".meta.json"):
            meta, m_key = _parse_meta(json.loads(path.read_text(encoding="utf-8")), path)
            meta_by_path[path] = meta
            if m_key is not None:
                meta_by_match[m_key] = meta
        elif low.endswith(".json"):
            payload = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(payload, dict) and "samples" in payload and "contributorIds" in payload:
                manifests.append((path, parse_training_chunk_manifest(payload)))

    groups: dict[tuple[str, int], _MatchGroup] = {}
    for path in krec_paths:
        decoded = load_krec_v2(path)
        if decoded.header.get("lifecycle") == "diagnostics":
            continue
        key = (str(decoded.header["matchId"]), int(decoded.header["attemptId"]))
        if key not in groups and len(groups) >= max_matches:
            continue
        meta = _pick_meta(path, key, meta_by_path, meta_by_match)
        grp = groups.setdefault(key, _MatchGroup(key=key))
        grp.player_count = int(decoded.header["playerCount"])
        grp.delay = int(decoded.header["delay"])
        r_slot = meta.receiver_slot if meta and meta.receiver_slot is not None else 0
        if r_slot >= grp.player_count:
            raise ValueError(f"receiverSlot={r_slot} exceeds header playerCount={grp.player_count} in {path.name}")
        if meta:
            grp.contributors.update(meta.contributor_ids)
        for rec in decoded.records:
            grp.author_inputs[(rec.frame, rec.slot)] = rec.input
        grp.krecs.append((decoded, r_slot))

    for path, parsed in manifests:
        key = (str(parsed["matchId"]), int(parsed["attemptId"]))
        if key not in groups and len(groups) >= max_matches:
            continue
        grp = groups.setdefault(key, _MatchGroup(key=key))
        grp.contributors.update(_norm_contribs(parsed["contributorIds"], path))
        meta = _pick_meta(path, key, meta_by_path, meta_by_match)
        if meta:
            grp.contributors.update(meta.contributor_ids)
            if grp.player_count is None:
                grp.player_count = meta.player_count
            if grp.delay is None:
                grp.delay = meta.delay
        grp.manifests_by_slot.setdefault(int(parsed["slot"]), []).append(parsed)

    valid_groups: list[_MatchGroup] = []
    for grp in groups.values():
        if grp.krecs and not grp.contributors:
            raise ValueError(f"Missing trusted contributorIds metadata for .krec match {grp.key[0]!r}")
        _finalize_group(grp, require_replay_metadata=require_replay_metadata)
        if grp.records:
            valid_groups.append(grp)

    if not valid_groups:
        return [], [], [], 0
    split_in = [(frozenset(g.contributors), len(g.records), g.games) for g in valid_groups]
    tr_idx, te_idx = split_items_by_contributor(split_in)
    train_recs: list[RealRecord] = []
    for i in tr_idx:
        grp = valid_groups[i]
        mult = max(1, min(4, round(max(game_weights.get(g, 1.0) for g in grp.games)))) if game_weights and grp.games else 1
        train_recs.extend(grp.records * mult)
    return (
        train_recs,
        [r for i in te_idx for r in valid_groups[i].records],
        [m for i in te_idx for m in valid_groups[i].replay_matches],
        len(valid_groups),
    )


def load_v2_dataset_dir(dataset_dir: Path, max_matches: int = 40) -> tuple[list[RealRecord], list[RealRecord], int]:
    """Load consented v2 `.krec`/`.krec.gz` and `TrainingChunkManifest` JSON files from disk."""
    train_recs, test_recs, _, match_count = load_v2_dataset_bundle(
        dataset_dir, max_matches=max_matches, require_replay_metadata=False
    )
    return train_recs, test_recs, match_count


def split_matches_by_contributor(
    match_records: list[tuple[frozenset[str], list[RealRecord]]],
) -> tuple[list[RealRecord], list[RealRecord]]:
    """Split consented matches into disjoint-contributor train and held-out sets (~80/20)."""
    tr_idx, te_idx = split_items_by_contributor([(c, len(recs), set()) for c, recs in match_records])
    return ([r for i in tr_idx for r in match_records[i][1]], [r for i in te_idx for r in match_records[i][1]])
