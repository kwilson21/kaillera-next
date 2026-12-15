"""Standalone v2 dataset parser & arrival-to-author joiner (zero server/ dependencies).

Parses v2 `.krec` files (`KREC2\\0\\0\\x02`, raw or gzip-compressed) and
`TrainingChunkManifest` payloads validated against the Zod v4 exported JSON Schemas
(`tools/training/validate_schemas.py`), enforces D15 lifecycle/consent rules, and
joins receiver arrival timestamps to authoritative controller inputs.
"""

from __future__ import annotations

import gzip
import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from tools.training.validate_schemas import (
    parse_krec_markers_section,
    validate_krec_header,
    validate_training_chunk_manifest,
)

KREC_MAGIC = b"KREC2\x00\x00\x02"
GZIP_MAGIC = b"\x1f\x8b"
MAX_KREC_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

_HEADER_LEN_STRUCT = struct.Struct("<I")
_RECORD_STRUCT = struct.Struct("<IBHbbbb")
_CHECKPOINT_STRUCT = struct.Struct("<III")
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
class N64Input:
    buttons: int
    lx: int
    ly: int
    cx: int
    cy: int

    def as_tuple(self) -> tuple[int, int, int, int, int]:
        return (self.buttons, self.lx, self.ly, self.cx, self.cy)


@dataclass(frozen=True)
class KrecFrameRecord:
    frame: int
    slot: int
    input: N64Input


@dataclass(frozen=True)
class KrecHashCheckpoint:
    frame: int
    rdram_hash: int
    cpu_hash: int


@dataclass(frozen=True)
class TrainingArrivalSample:
    slot: int
    frame: int
    input: N64Input
    received_at_ms: int
    emulated_frame_at_arrival: int


@dataclass(frozen=True)
class DecodedKrecFile:
    header: dict[str, Any]
    records: tuple[KrecFrameRecord, ...]
    checkpoints: tuple[KrecHashCheckpoint, ...]
    arrival_samples: tuple[TrainingArrivalSample, ...]
    markers: tuple[dict[str, Any], ...] = ()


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


class _BytesView:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if n < 0:
            chunk = self._data[self._pos :]
            self._pos = len(self._data)
            return chunk
        chunk = self._data[self._pos : self._pos + n]
        self._pos += len(chunk)
        return chunk


def _gunzip_bounded(raw: bytes) -> bytes:
    if raw[:2] != GZIP_MAGIC:
        return raw
    with gzip.GzipFile(fileobj=_BytesView(raw)) as gz:
        out = gz.read(MAX_KREC_UNCOMPRESSED_BYTES + 1)
    if len(out) > MAX_KREC_UNCOMPRESSED_BYTES:
        raise ValueError("Decompressed .krec payload exceeds maximum size")
    return out


def _parse_arrival_samples(raw_samples: Any) -> tuple[TrainingArrivalSample, ...]:
    if not isinstance(raw_samples, list):
        raise ValueError("arrivalSamples must be a JSON list")
    out: list[TrainingArrivalSample] = []
    for idx, item in enumerate(raw_samples):
        if not isinstance(item, dict):
            raise ValueError(f"arrivalSamples[{idx}] must be an object")
        slot, frame = item.get("slot"), item.get("frame")
        inp, received_ms, emu_frame = item.get("input"), item.get("receivedAtMs"), item.get("emulatedFrameAtArrival")
        if (
            isinstance(slot, bool)
            or not isinstance(slot, int)
            or not 0 <= slot <= 3
            or isinstance(frame, bool)
            or not isinstance(frame, int)
            or frame < 0
            or not isinstance(inp, list)
            or len(inp) != 5
            or any(isinstance(v, bool) or not isinstance(v, int) for v in inp)
            or isinstance(received_ms, bool)
            or not isinstance(received_ms, int)
            or received_ms < 0
            or isinstance(emu_frame, bool)
            or not isinstance(emu_frame, int)
            or emu_frame < 0
        ):
            raise ValueError(f"Invalid arrivalSamples[{idx}] payload")
        out.append(TrainingArrivalSample(slot, frame, N64Input(inp[0], inp[1], inp[2], inp[3], inp[4]), received_ms, emu_frame))
    return tuple(out)


def parse_krec_v2(raw_bytes: bytes) -> DecodedKrecFile:
    """Decode and schema-validate a raw or gzipped `.krec` v2 payload."""
    data = _gunzip_bounded(raw_bytes)
    if len(data) < len(KREC_MAGIC) + 16:
        raise ValueError("Truncated .krec v2 file")
    if data[: len(KREC_MAGIC)] != KREC_MAGIC:
        raise ValueError("Invalid .krec v2 magic header")

    off = len(KREC_MAGIC)
    (header_len,) = _HEADER_LEN_STRUCT.unpack_from(data, off)
    off += 4
    if off + header_len + 12 > len(data):
        raise ValueError("Truncated .krec v2 header payload")

    header = json.loads(data[off : off + header_len].decode("utf-8"))
    header_errors = validate_krec_header(header)
    if header_errors:
        raise ValueError(f"Invalid .krec v2 header: {header_errors[0]}")
    off += header_len

    (record_count,) = _HEADER_LEN_STRUCT.unpack_from(data, off)
    off += 4
    rec_bytes = record_count * _RECORD_STRUCT.size
    if off + rec_bytes + 8 > len(data):
        raise ValueError("Truncated .krec v2 input records")
    records = tuple(
        KrecFrameRecord(frame=f, slot=s, input=N64Input(b, lx, ly, cx, cy))
        for f, s, b, lx, ly, cx, cy in _RECORD_STRUCT.iter_unpack(data[off : off + rec_bytes])
    )
    off += rec_bytes

    (cp_count,) = _HEADER_LEN_STRUCT.unpack_from(data, off)
    off += 4
    cp_bytes = cp_count * _CHECKPOINT_STRUCT.size
    if off + cp_bytes + 4 > len(data):
        raise ValueError("Truncated .krec v2 checkpoints")
    checkpoints = tuple(
        KrecHashCheckpoint(frame=f, rdram_hash=rh, cpu_hash=ch)
        for f, rh, ch in _CHECKPOINT_STRUCT.iter_unpack(data[off : off + cp_bytes])
    )
    off += cp_bytes

    (arrival_len,) = _HEADER_LEN_STRUCT.unpack_from(data, off)
    off += 4
    if off + arrival_len > len(data):
        raise ValueError("Truncated bytes in .krec v2 arrival samples")
    arrival_samples = _parse_arrival_samples(json.loads(data[off : off + arrival_len].decode("utf-8")))
    off += arrival_len
    markers = parse_krec_markers_section(data, off)
    if header.get("lifecycle") == "training" and not arrival_samples:
        raise ValueError("Decoded training .krec is missing required arrival samples (D15)")
    return DecodedKrecFile(header=header, records=records, checkpoints=checkpoints, arrival_samples=arrival_samples, markers=markers)


def encode_krec_v2(
    header: dict[str, Any],
    records: list[KrecFrameRecord] | tuple[KrecFrameRecord, ...],
    checkpoints: list[KrecHashCheckpoint] | tuple[KrecHashCheckpoint, ...],
    arrival_samples: list[TrainingArrivalSample] | tuple[TrainingArrivalSample, ...],
    *,
    compress: bool = False,
) -> bytes:
    """Encode a schema-validated `.krec` v2 binary payload."""
    errs = validate_krec_header(header)
    if errs:
        raise ValueError(f"Invalid .krec v2 header: {errs[0]}")
    if header.get("lifecycle") == "training" and not arrival_samples:
        raise ValueError("Cannot encode training .krec without per-receiver arrival samples (D15)")

    header_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    arrivals_json = [
        {
            "slot": s.slot,
            "frame": s.frame,
            "input": list(s.input.as_tuple()),
            "receivedAtMs": s.received_at_ms,
            "emulatedFrameAtArrival": s.emulated_frame_at_arrival,
        }
        for s in arrival_samples
    ]
    arrival_bytes = json.dumps(arrivals_json, separators=(",", ":")).encode("utf-8")
    raw = b"".join(
        [
            KREC_MAGIC,
            _HEADER_LEN_STRUCT.pack(len(header_bytes)),
            header_bytes,
            _HEADER_LEN_STRUCT.pack(len(records)),
            b"".join(
                _RECORD_STRUCT.pack(
                    r.frame, r.slot & 0x03, r.input.buttons & 0xFFFF, r.input.lx, r.input.ly, r.input.cx, r.input.cy
                )
                for r in records
            ),
            _HEADER_LEN_STRUCT.pack(len(checkpoints)),
            b"".join(
                _CHECKPOINT_STRUCT.pack(c.frame, c.rdram_hash & 0xFFFFFFFF, c.cpu_hash & 0xFFFFFFFF)
                for c in checkpoints
            ),
            _HEADER_LEN_STRUCT.pack(len(arrival_bytes)),
            arrival_bytes,
        ]
    )
    return gzip.compress(raw, mtime=0) if compress else raw


def load_krec_v2(path: Path) -> DecodedKrecFile:
    return parse_krec_v2(path.read_bytes())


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
    """Join receiver arrival samples to authoritative author inputs into 17-int RealRecords."""
    by_slot: dict[int, list[TrainingArrivalSample]] = {}
    for s in samples:
        by_slot.setdefault(s.slot, []).append(s)

    records: list[RealRecord] = []
    for slot, slot_samples in sorted(by_slot.items()):
        ordered = sorted(slot_samples, key=lambda item: (item.frame, item.emulated_frame_at_arrival))
        for idx in range(2, len(ordered)):
            prev_s, last_s, cur_s = ordered[idx - 2], ordered[idx - 1], ordered[idx]
            if cur_s.frame < warmup_frames:
                continue
            age = max(cur_s.frame, cur_s.emulated_frame_at_arrival) - last_s.frame
            gap = last_s.frame - prev_s.frame
            if age < 1 or age > 8 or gap < 1 or gap > 8:
                continue
            last_in = author_inputs.get((last_s.frame, slot), last_s.input) if author_inputs else last_s.input
            prev_in = author_inputs.get((prev_s.frame, slot), prev_s.input) if author_inputs else prev_s.input
            act_in = author_inputs.get((cur_s.frame, slot), cur_s.input) if author_inputs else cur_s.input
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


def join_krec_to_replay_match(
    decoded: DecodedKrecFile,
    *,
    contributor_ids: tuple[str, ...] = (),
    receiver_slot: int = 0,
) -> JoinedReplayMatch:
    """Join `.krec` v2 author records and arrival samples into a deterministic replay match."""
    records = extract_records_from_krec(decoded)
    header = decoded.header
    player_count, delay = int(header["playerCount"]), int(header["delay"])
    by_frame: dict[int, dict[int, N64Input]] = {}
    max_frame = -1
    for rec in decoded.records:
        by_frame.setdefault(rec.frame, {})[rec.slot] = rec.input
        max_frame = max(max_frame, rec.frame)
    arrivals: dict[tuple[int, int], int] = {}
    for sample in decoded.arrival_samples:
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
    return JoinedReplayMatch(
        match_id=str(header["matchId"]),
        attempt_id=int(header["attemptId"]),
        game_id=game_id_for_rom(str(header["romSha256"])),
        rom_sha256=str(header["romSha256"]),
        contributor_ids=contributor_ids or (f"match:{header['matchId']}",),
        delay=delay,
        player_count=player_count,
        receiver_slot=receiver_slot,
        frames=frames_out,
        arrive_frames=arrive_out,
        records=tuple(records),
    )


def load_v2_dataset_dir(dataset_dir: Path, max_matches: int = 40) -> tuple[list[RealRecord], list[RealRecord], int]:
    """Load consented v2 `.krec`/`.krec.gz` and `TrainingChunkManifest` JSON files from disk."""
    if not dataset_dir.exists():
        return [], [], 0
    match_records: list[tuple[frozenset[str], list[RealRecord]]] = []
    for path in sorted(dataset_dir.rglob("*")):
        if len(match_records) >= max_matches or not path.is_file():
            continue
        name = path.name.lower()
        if name.endswith(".krec") or name.endswith(".krec.gz"):
            decoded = load_krec_v2(path)
            if decoded.header.get("lifecycle") == "diagnostics":
                continue
            recs = extract_records_from_krec(decoded)
            if recs:
                match_records.append((frozenset({f"krec:{decoded.header['matchId']}"}), recs))
        elif name.endswith(".manifest.json") or name.endswith(".json"):
            payload = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(payload, dict) and "samples" in payload and "contributorIds" in payload:
                recs = extract_records_from_manifest(payload)
                if recs:
                    match_records.append((frozenset(str(c) for c in payload["contributorIds"]), recs))
    if not match_records:
        return [], [], 0
    train_recs, test_recs = split_matches_by_contributor(match_records)
    return train_recs, test_recs, len(match_records)


def split_matches_by_contributor(
    match_records: list[tuple[frozenset[str], list[RealRecord]]],
) -> tuple[list[RealRecord], list[RealRecord]]:
    """Split consented matches into disjoint-contributor train and held-out sets (~80/20)."""
    if len(match_records) < 2:
        return [rec for _, recs in match_records for rec in recs], []
    target_test = max(1, sum(len(recs) for _, recs in match_records) // 5)
    test_contributors: set[str] = set()
    test_records: list[RealRecord] = []
    train_records: list[RealRecord] = []
    for contributors, recs in sorted(match_records, key=lambda item: len(item[1])):
        if len(test_records) < target_test and not contributors.intersection(test_contributors):
            test_contributors.update(contributors)
            test_records.extend(recs)
        elif contributors.isdisjoint(test_contributors):
            train_records.extend(recs)
        else:
            test_records.extend(recs)
    return (test_records, []) if not train_records else (train_records, test_records)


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
