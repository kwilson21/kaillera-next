"""Standalone `.krec` v2 binary codec and schemas bridge (zero `server/` dependencies)."""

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
)

KNREC_MAGIC = b"KNREC\x00\x00\x02"
LEGACY_KREC_MAGIC = b"KREC2\x00\x00\x02"
KREC_MAGIC = KNREC_MAGIC
GZIP_MAGIC = b"\x1f\x8b"
MAX_KREC_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

_HEADER_LEN_STRUCT = struct.Struct("<I")
_RECORD_STRUCT = struct.Struct("<IBHbbbb")
_CHECKPOINT_STRUCT = struct.Struct("<III")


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
    if len(data) < len(KNREC_MAGIC) + 16:
        raise ValueError("Truncated .knrec file")
    if data[: len(KNREC_MAGIC)] not in (KNREC_MAGIC, LEGACY_KREC_MAGIC):
        raise ValueError("Invalid .knrec magic header")

    off = len(KNREC_MAGIC)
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
