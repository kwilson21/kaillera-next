"""Standalone v2 dataset parser & arrival-to-author joiner (zero server/ dependencies).

Parses v2 `.krec` files (`KREC2\\0\\0\\x02`, raw or gzip-compressed) and
`TrainingChunkManifest` payloads validated against the Zod v4 exported JSON Schemas
(`tools/training/validate_schemas.py`), enforces D15 lifecycle/consent rules, and
joins receiver arrival timestamps to authoritative controller inputs.
"""

from __future__ import annotations

import bisect
import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from tools.training.krec_codec import (
    GZIP_MAGIC,
    KREC_MAGIC,
    MAX_KREC_UNCOMPRESSED_BYTES,
    DecodedKrecFile,
    KrecFrameRecord,
    KrecHashCheckpoint,
    N64Input,
    TrainingArrivalSample,
    _parse_arrival_samples,
    encode_krec_v2,
    load_krec_v2,
    parse_krec_v2,
)
from tools.training.validate_schemas import validate_training_chunk_manifest

__all__ = [
    "ADEQUATE_REAL_TRAIN",
    "GZIP_MAGIC",
    "JoinedReplayMatch",
    "KREC_MAGIC",
    "KrecFrameRecord",
    "KrecHashCheckpoint",
    "KNOWN_ROM_GAMES",
    "MAX_KREC_UNCOMPRESSED_BYTES",
    "MAX_SYNTH_MATCHES",
    "MIN_REAL_HELDOUT",
    "N64Input",
    "ProdProfile",
    "REAL_RECORD_STRUCT",
    "RealRecord",
    "TrainingArrivalSample",
    "DecodedKrecFile",
    "choose_training_mix",
    "encode_krec_v2",
    "extract_records_from_krec",
    "extract_records_from_manifest",
    "extract_records_from_samples",
    "game_id_for_rom",
    "join_krec_to_replay_match",
    "load_krec_v2",
    "load_v2_dataset_bundle",
    "load_v2_dataset_dir",
    "parse_krec_v2",
    "parse_training_chunk_manifest",
    "profile_from_real_records",
    "split_matches_by_contributor",
]

REAL_RECORD_STRUCT = struct.Struct("<17i")
RealRecord = tuple[int, int, int, int, int, int, int, int, int, int, int, int, int, int, int, int, int]

ADEQUATE_REAL_TRAIN = 30_000
MIN_REAL_HELDOUT = 2_000
MAX_SYNTH_MATCHES = 48

KNOWN_ROM_GAMES: dict[str, str] = {
    "15592e79d3c5295cef4371d4992f0bd25bec2102fc29644c93e682f7ea99ef3d": "ssb64",
    "73855bdf5e8753c546a31e278dfe558c3eaa575b97752c1d95950d66b1161130": "smash-remix",
    "7efec9e0983656bb0219a23c511cd1505a5f84d524e50ad4284dc1c7eb4d1403": "smash-remix",
}


@dataclass(frozen=True)
class JoinedReplayMatch:
    match_id: str
    attempt_id: int
    game_id: str
    rom_sha256: str
    contributor_ids: tuple[str, ...]
    delay: int
    player_count: int
    receiver_slot: int
    frames: tuple[tuple[N64Input, ...], ...]
    arrive_frames: tuple[tuple[int, ...], ...]
    records: tuple[RealRecord, ...]


@dataclass
class ProdProfile:
    """Empirical Smash 64 / Remix rollback telemetry profile."""

    source: str = "default-smash64-calibrated"
    matches_sampled: int = 0
    mispredictions_sampled: int = 0
    depth_weights: tuple[float, float, float, float, float, float] = (0.34, 0.28, 0.18, 0.10, 0.06, 0.04)
    gap_weights: tuple[float, float, float, float] = (0.68, 0.20, 0.08, 0.04)
    button_change_rate: float = 0.24
    stick_snap_center_rate: float = 0.36
    stick_ramp_rate: float = 0.22
    stick_hold_after_move_rate: float = 0.28
    cstick_activity_rate: float = 0.16
    idle_fraction: float = 0.18
    mean_button_hold: float = 6.5


def game_id_for_rom(rom_sha256: str) -> str:
    return KNOWN_ROM_GAMES.get(rom_sha256.lower(), "ssb64")


def parse_training_chunk_manifest(payload: dict[str, Any]) -> dict[str, Any]:
    errors = validate_training_chunk_manifest(payload)
    if errors:
        raise ValueError(f"Invalid TrainingChunkManifest: {errors[0]}")
    return payload


def extract_records_from_samples(
    samples: list[TrainingArrivalSample] | tuple[TrainingArrivalSample, ...],
    author_inputs: dict[tuple[int, int], N64Input] | None = None,
    *,
    warmup_frames: int = 16,
) -> list[RealRecord]:
    """Build predictor training rows at prediction tick `pred_f` using only inputs known by `pred_f`."""
    by_slot: dict[int, list[TrainingArrivalSample]] = {}
    for s in samples:
        by_slot.setdefault(s.slot, []).append(s)

    records: list[RealRecord] = []
    for slot, slot_samples in sorted(by_slot.items()):
        truth_by_frame: dict[int, N64Input] = {s.frame: s.input for s in slot_samples}
        if author_inputs:
            for (frame, s_idx), inp in author_inputs.items():
                if s_idx == slot:
                    truth_by_frame[frame] = inp

        arrived_order = sorted(slot_samples, key=lambda item: (item.emulated_frame_at_arrival, item.frame))
        arrived_frames: list[int] = []
        arr_ptr = 0
        for pred_f in sorted(truth_by_frame.keys()):
            while arr_ptr < len(arrived_order) and arrived_order[arr_ptr].emulated_frame_at_arrival <= pred_f:
                f_arr = arrived_order[arr_ptr].frame
                pos = bisect.bisect_left(arrived_frames, f_arr)
                if pos == len(arrived_frames) or arrived_frames[pos] != f_arr:
                    arrived_frames.insert(pos, f_arr)
                arr_ptr += 1

            if pred_f < warmup_frames:
                continue
            hist_pos = bisect.bisect_left(arrived_frames, pred_f)
            if hist_pos < 2:
                continue
            last_f = arrived_frames[hist_pos - 1]
            prev_f = arrived_frames[hist_pos - 2]
            age = pred_f - last_f
            gap = last_f - prev_f
            if age < 1 or age > 8 or gap < 1 or gap > 8:
                continue
            last_in = truth_by_frame[last_f]
            prev_in = truth_by_frame[prev_f]
            act_in = truth_by_frame[pred_f]
            records.append((age, gap, *last_in.as_tuple(), *prev_in.as_tuple(), *act_in.as_tuple()))
    return records


def extract_records_from_krec(decoded: DecodedKrecFile, *, warmup_frames: int = 16) -> list[RealRecord]:
    """Extract ML training records from a consented `.krec` v2 file (rejecting `diagnostics/`)."""
    if decoded.header.get("lifecycle") == "diagnostics":
        raise ValueError("diagnostics/ .krec files must NEVER be used for ML training (D15)")
    if not decoded.header.get("allPlayersConsented"):
        raise ValueError("Cannot extract ML training records without allPlayersConsented=True (D15)")
    if not decoded.arrival_samples:
        raise ValueError("ML training requires non-empty arrivalSamples (D15)")
    author_inputs = {(rec.frame, rec.slot): rec.input for rec in decoded.records}
    return extract_records_from_samples(decoded.arrival_samples, author_inputs, warmup_frames=warmup_frames)


def extract_records_from_manifest(
    manifest: dict[str, Any],
    author_inputs: dict[tuple[int, int], N64Input] | None = None,
    *,
    warmup_frames: int = 16,
) -> list[RealRecord]:
    validated = parse_training_chunk_manifest(manifest)
    return extract_records_from_samples(
        _parse_arrival_samples(validated["samples"]), author_inputs, warmup_frames=warmup_frames
    )


def _build_replay_frames(
    records: tuple[KrecFrameRecord, ...],
    samples: tuple[TrainingArrivalSample, ...],
    player_count: int,
    delay: int,
) -> tuple[tuple[tuple[N64Input, ...], ...], tuple[tuple[int, ...], ...]]:
    by_frame: dict[int, dict[int, N64Input]] = {}
    max_frame = -1
    for rec in records:
        by_frame.setdefault(rec.frame, {})[rec.slot] = rec.input
        max_frame = max(max_frame, rec.frame)
    arrivals: dict[tuple[int, int], int] = {}
    for sample in samples:
        arrivals[(sample.frame, sample.slot)] = sample.emulated_frame_at_arrival
        by_frame.setdefault(sample.frame, {}).setdefault(sample.slot, sample.input)
        max_frame = max(max_frame, sample.frame)

    neutral = N64Input(0, 0, 0, 0, 0)
    frames_out = tuple(
        tuple(by_frame.get(f, {}).get(s, neutral) for s in range(player_count)) for f in range(max(0, max_frame + 1))
    )
    arrive_out = tuple(
        tuple(arrivals.get((f, s), max(0, f - delay)) for s in range(player_count)) for f in range(max(0, max_frame + 1))
    )
    return frames_out, arrive_out


def join_krec_to_replay_match(
    decoded: DecodedKrecFile,
    *,
    contributor_ids: tuple[str, ...] = (),
    receiver_slot: int = 0,
) -> JoinedReplayMatch:
    """Join `.krec` v2 author records and arrival samples into a deterministic replay match."""
    if not contributor_ids:
        raise ValueError("join_krec_to_replay_match requires explicit trusted contributor_ids")
    records = extract_records_from_krec(decoded)
    header = decoded.header
    player_count, delay = int(header["playerCount"]), int(header["delay"])
    frames_out, arrive_out = _build_replay_frames(decoded.records, decoded.arrival_samples, player_count, delay)
    return JoinedReplayMatch(
        match_id=str(header["matchId"]),
        attempt_id=int(header["attemptId"]),
        game_id=game_id_for_rom(str(header["romSha256"])),
        rom_sha256=str(header["romSha256"]),
        contributor_ids=contributor_ids,
        delay=delay,
        player_count=player_count,
        receiver_slot=receiver_slot,
        frames=frames_out,
        arrive_frames=arrive_out,
        records=tuple(records),
    )


def _normalize_contributor_ids(raw: Any, source: Path) -> tuple[str, ...]:
    if not isinstance(raw, list) or not raw or any(not isinstance(c, str) or not c.strip() for c in raw):
        raise ValueError(f"Trusted non-empty contributorIds list required in {source}")
    return tuple(dict.fromkeys(c.strip() for c in raw))


def _krec_sidecar_candidates(krec_path: Path) -> tuple[Path, ...]:
    name = krec_path.name
    stem = name[:-8] if name.lower().endswith(".krec.gz") else name[:-5] if name.lower().endswith(".krec") else name
    return (Path(f"{krec_path}.meta.json"), krec_path.with_name(f"{stem}.meta.json"))


def _split_components_disjoint(
    items: list[tuple[frozenset[str], int]],
) -> tuple[list[int], list[int]]:
    """Partition indexed items into contributor-disjoint (train_indices, test_indices) (~80/20)."""
    if len(items) < 2:
        return list(range(len(items))), []
    adj: dict[int, set[int]] = {i: set() for i in range(len(items))}
    by_contrib: dict[str, list[int]] = {}
    for idx, (contribs, _) in enumerate(items):
        for c in contribs:
            for prev in by_contrib.get(c, ()):
                adj[idx].add(prev)
                adj[prev].add(idx)
            by_contrib.setdefault(c, []).append(idx)

    seen: set[int] = set()
    components: list[tuple[int, list[int]]] = []
    for idx in range(len(items)):
        if idx in seen:
            continue
        stack, comp = [idx], []
        seen.add(idx)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for nxt in adj[cur]:
                if nxt not in seen:
                    seen.add(nxt)
                    stack.append(nxt)
        components.append((sum(items[i][1] for i in comp), sorted(comp)))

    if len(components) < 2:
        return list(range(len(items))), []
    target_test = max(1, sum(w for _, w in items) // 5)
    components.sort(key=lambda c: c[0])
    test_indices: list[int] = []
    train_indices: list[int] = []
    test_weight = 0
    for weight, comp in components:
        if test_weight < target_test and len(test_indices) + len(comp) < len(items):
            test_indices.extend(comp)
            test_weight += weight
        else:
            train_indices.extend(comp)
    return train_indices, test_indices


def load_v2_dataset_bundle(
    dataset_dir: Path, max_matches: int = 40
) -> tuple[list[RealRecord], list[RealRecord], list[JoinedReplayMatch], int]:
    """Load consented v2 `.krec` (with trusted contributor metadata) and manifests from disk."""
    if not dataset_dir.exists():
        return [], [], [], 0

    meta_by_path: dict[Path, tuple[str, ...]] = {}
    meta_by_match: dict[tuple[str, int], tuple[str, ...]] = {}
    manifests: list[dict[str, Any]] = []
    krec_paths: list[Path] = []

    for path in sorted(dataset_dir.rglob("*")):
        if not path.is_file():
            continue
        low = path.name.lower()
        if low.endswith(".krec") or low.endswith(".krec.gz"):
            krec_paths.append(path)
        elif low.endswith(".meta.json"):
            payload = json.loads(path.read_text(encoding="utf-8"))
            contribs = _normalize_contributor_ids(payload.get("contributorIds") if isinstance(payload, dict) else None, path)
            meta_by_path[path] = contribs
            if "matchId" in payload:
                meta_by_match[(str(payload["matchId"]), int(payload.get("attemptId", 0)))] = contribs
        elif low.endswith(".json"):
            payload = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(payload, dict) and "samples" in payload and "contributorIds" in payload:
                parsed = parse_training_chunk_manifest(payload)
                manifests.append(parsed)
                contribs = _normalize_contributor_ids(parsed["contributorIds"], path)
                meta_by_match[(str(parsed["matchId"]), int(parsed["attemptId"]))] = contribs

    loaded: list[tuple[frozenset[str], list[RealRecord], JoinedReplayMatch]] = []
    seen_match_keys: set[tuple[str, int]] = set()
    for path in krec_paths:
        if len(loaded) >= max_matches:
            break
        decoded = load_krec_v2(path)
        if decoded.header.get("lifecycle") == "diagnostics":
            continue
        key = (str(decoded.header["matchId"]), int(decoded.header["attemptId"]))
        contribs = next((meta_by_path[cand] for cand in _krec_sidecar_candidates(path) if cand in meta_by_path), None)
        if contribs is None:
            contribs = meta_by_match.get(key)
        if not contribs:
            raise ValueError(f"Missing trusted contributorIds metadata for .krec file {path.name}")
        match = join_krec_to_replay_match(decoded, contributor_ids=contribs)
        if match.records:
            seen_match_keys.add(key)
            loaded.append((frozenset(contribs), list(match.records), match))

    for parsed in manifests:
        if len(loaded) >= max_matches:
            break
        key = (str(parsed["matchId"]), int(parsed["attemptId"]))
        if key in seen_match_keys:
            continue
        samples = _parse_arrival_samples(parsed["samples"])
        recs = extract_records_from_samples(samples)
        if not recs:
            continue
        contribs = tuple(str(c) for c in parsed["contributorIds"])
        frames_out, arrive_out = _build_replay_frames((), samples, player_count=2, delay=2)
        match = JoinedReplayMatch(
            match_id=str(parsed["matchId"]),
            attempt_id=int(parsed["attemptId"]),
            game_id=game_id_for_rom(str(parsed["romSha256"])),
            rom_sha256=str(parsed["romSha256"]),
            contributor_ids=contribs,
            delay=2,
            player_count=2,
            receiver_slot=int(parsed["slot"]),
            frames=frames_out,
            arrive_frames=arrive_out,
            records=tuple(recs),
        )
        seen_match_keys.add(key)
        loaded.append((frozenset(contribs), recs, match))

    if not loaded:
        return [], [], [], 0
    tr_idx, te_idx = _split_components_disjoint([(c, len(recs)) for c, recs, _ in loaded])
    return (
        [r for i in tr_idx for r in loaded[i][1]],
        [r for i in te_idx for r in loaded[i][1]],
        [loaded[i][2] for i in te_idx],
        len(loaded),
    )


def load_v2_dataset_dir(dataset_dir: Path, max_matches: int = 40) -> tuple[list[RealRecord], list[RealRecord], int]:
    """Load consented v2 `.krec`/`.krec.gz` and `TrainingChunkManifest` JSON files from disk."""
    train_recs, test_recs, _, match_count = load_v2_dataset_bundle(dataset_dir, max_matches=max_matches)
    return train_recs, test_recs, match_count


def split_matches_by_contributor(
    match_records: list[tuple[frozenset[str], list[RealRecord]]],
) -> tuple[list[RealRecord], list[RealRecord]]:
    """Split consented matches into disjoint-contributor train and held-out sets (~80/20)."""
    tr_idx, te_idx = _split_components_disjoint([(c, len(recs)) for c, recs in match_records])
    return ([r for i in tr_idx for r in match_records[i][1]], [r for i in te_idx for r in match_records[i][1]])


def choose_training_mix(real_train_count: int) -> tuple[str, int, int]:
    """Return (training_mode, synth_matches, real_sample_weight)."""
    if real_train_count <= 0:
        return "synthetic", MAX_SYNTH_MATCHES, 1
    if real_train_count >= ADEQUATE_REAL_TRAIN:
        return "real-only", 0, 1
    synth_matches = max(6, round(MAX_SYNTH_MATCHES * (1.0 - real_train_count / ADEQUATE_REAL_TRAIN)))
    return "hybrid", synth_matches, 2


def profile_from_real_records(records: list[RealRecord], *, matches_sampled: int) -> ProdProfile:
    """Calibrate ProdProfile directly from exact consented human input frames."""
    base = ProdProfile(source="consented-training-store", matches_sampled=matches_sampled)
    if len(records) < 50:
        return base
    depth_counts, gap_counts = [0] * 6, [0] * 4
    btn_changes = stick_changes = snaps = ramps = holds = cstick_active = idle = 0
    for rec in records:
        age, gap, l_btn, l_lx, l_ly, l_cx, l_cy = rec[0], rec[1], rec[2], rec[3], rec[4], rec[5], rec[6]
        p_lx, p_ly, a_btn, a_lx, a_ly, a_cx, a_cy = rec[8], rec[9], rec[12], rec[13], rec[14], rec[15], rec[16]
        depth_counts[max(0, min(5, age - 1))] += 1
        gap_counts[max(0, min(3, gap - 1))] += 1
        btn_changes += int(a_btn != l_btn)
        cstick_active += int(a_cx != 0 or a_cy != 0 or l_cx != 0 or l_cy != 0)
        idle += int(a_btn == 0 and a_lx == 0 and a_ly == 0 and a_cx == 0 and a_cy == 0)
        if a_lx != l_lx or a_ly != l_ly:
            stick_changes += 1
            if a_lx == 0 and a_ly == 0 and max(abs(l_lx), abs(l_ly)) >= 30:
                snaps += 1
            elif (l_lx - p_lx) != 0 or (l_ly - p_ly) != 0:
                ramps += 1
        elif l_lx != 0 or l_ly != 0:
            holds += 1
    n = len(records)
    prior_d = [w * 20.0 for w in base.depth_weights]
    d_sum = sum(depth_counts[i] + prior_d[i] for i in range(6))
    dw = tuple(round((depth_counts[i] + prior_d[i]) / d_sum, 4) for i in range(6))
    prior_g = [w * 20.0 for w in base.gap_weights]
    g_sum = sum(gap_counts[i] + prior_g[i] for i in range(4))
    gw = tuple(round((gap_counts[i] + prior_g[i]) / g_sum, 4) for i in range(4))
    denom = max(1, stick_changes + holds)
    return ProdProfile(
        source="consented-training-store",
        matches_sampled=matches_sampled,
        mispredictions_sampled=n,
        depth_weights=(dw[0], dw[1], dw[2], dw[3], dw[4], dw[5]),
        gap_weights=(gw[0], gw[1], gw[2], gw[3]),
        button_change_rate=round(max(0.05, min(0.60, btn_changes / n)), 4),
        stick_snap_center_rate=round(max(0.10, min(0.60, snaps / denom)), 4),
        stick_ramp_rate=round(max(0.10, min(0.50, ramps / denom)), 4),
        stick_hold_after_move_rate=round(max(0.10, min(0.60, holds / denom)), 4),
        cstick_activity_rate=round(max(0.03, min(0.40, cstick_active / n)), 4),
        idle_fraction=round(max(0.05, min(0.50, idle / n)), 4),
        mean_button_hold=base.mean_button_hold,
    )
