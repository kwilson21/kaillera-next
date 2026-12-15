"""Schema contract validator for v2 `.krec` headers and training chunk manifests.

Reads the generated JSON Schemas in `tools/training/schemas/` (exported from
`shared/protocol/krec-schemas.ts`) with zero runtime imports from frozen `server/`.
"""

from __future__ import annotations

import json
import math
import re
import struct
from pathlib import Path
from typing import Any

SCHEMAS_DIR = Path(__file__).resolve().parent / "schemas"
KREC_HEADER_SCHEMA_PATH = SCHEMAS_DIR / "krec-header.schema.json"
TRAINING_MANIFEST_SCHEMA_PATH = SCHEMAS_DIR / "training-chunk-manifest.schema.json"


def load_schema(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _ecma_regex_matches(pattern: str, value: str) -> bool:
    """Match ECMAScript regex semantics where `$` never matches before a trailing newline."""
    py_pattern = pattern[:-1] + r"\Z" if pattern.endswith("$") and not pattern.endswith(r"\$") else pattern
    return re.search(py_pattern, value) is not None


def _is_json_integer(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    if isinstance(value, float):
        return math.isfinite(value) and value.is_integer()
    return False


def _validate_node(value: Any, schema: dict[str, Any], path: str, errors: list[str]) -> None:
    if "anyOf" in schema:
        branch_errors: list[list[str]] = []
        for branch in schema["anyOf"]:
            sub: list[str] = []
            _validate_node(value, branch, path, sub)
            if not sub:
                return
            branch_errors.append(sub)
        errors.append(f"{path}: failed anyOf branches ({branch_errors})")
        return

    if "const" in schema and value != schema["const"]:
        errors.append(f"{path}: expected const {schema['const']!r}, got {value!r}")
        return

    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: value {value!r} not in enum {schema['enum']!r}")
        return

    expected_type = schema.get("type")
    if expected_type == "null":
        if value is not None:
            errors.append(f"{path}: expected null, got {type(value).__name__}")
        return
    if expected_type == "boolean":
        if not isinstance(value, bool):
            errors.append(f"{path}: expected boolean, got {type(value).__name__}")
        return
    if expected_type == "integer":
        if not _is_json_integer(value):
            errors.append(f"{path}: expected integer, got {type(value).__name__}")
            return
    elif expected_type == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            errors.append(f"{path}: expected finite number, got {type(value).__name__}")
            return
    elif expected_type == "string":
        if not isinstance(value, str):
            errors.append(f"{path}: expected string, got {type(value).__name__}")
            return
    elif expected_type == "object":
        if not isinstance(value, dict):
            errors.append(f"{path}: expected object, got {type(value).__name__}")
            return
    elif expected_type == "array":
        if not isinstance(value, list):
            errors.append(f"{path}: expected array, got {type(value).__name__}")
            return

    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{path}: {value} < minimum {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{path}: {value} > maximum {schema['maximum']}")

    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append(f"{path}: length {len(value)} < minLength {schema['minLength']}")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{path}: length {len(value)} > maxLength {schema['maxLength']}")
        if "pattern" in schema and not _ecma_regex_matches(schema["pattern"], value):
            errors.append(f"{path}: value {value!r} does not match pattern {schema['pattern']!r}")

    if isinstance(value, dict):
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                errors.append(f"{path}.{req}: missing required property")
        if schema.get("additionalProperties") is False:
            for key in value:
                if key not in props:
                    errors.append(f"{path}.{key}: unexpected additional property")
        for key, prop_schema in props.items():
            if key in value:
                _validate_node(value[key], prop_schema, f"{path}.{key}", errors)

    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path}: len {len(value)} < minItems {schema['minItems']}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path}: len {len(value)} > maxItems {schema['maxItems']}")
        prefix_items = schema.get("prefixItems")
        if prefix_items is not None:
            for idx, item_schema in enumerate(prefix_items):
                if idx < len(value):
                    _validate_node(value[idx], item_schema, f"{path}[{idx}]", errors)
            if schema.get("items") is False and len(value) > len(prefix_items):
                errors.append(f"{path}: extra tuple items beyond {len(prefix_items)}")
        elif isinstance(schema.get("items"), dict):
            for idx, item in enumerate(value):
                _validate_node(item, schema["items"], f"{path}[{idx}]", errors)


def validate_krec_header(payload: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    _validate_node(payload, load_schema(KREC_HEADER_SCHEMA_PATH), "krecHeader", errors)
    if not errors:
        lifecycle = payload.get("lifecycle")
        if lifecycle in ("training", "shared") and payload.get("allPlayersConsented") is not True:
            errors.append(f"krecHeader.allPlayersConsented: lifecycle {lifecycle!r} requires allPlayersConsented=True")
        if lifecycle == "shared" and payload.get("coldBoot") is not True:
            errors.append("krecHeader.coldBoot: lifecycle 'shared' requires coldBoot=True")
    return errors


def validate_training_chunk_manifest(payload: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    _validate_node(payload, load_schema(TRAINING_MANIFEST_SCHEMA_PATH), "trainingChunkManifest", errors)
    return errors


_ALLOWED_MARKER_KEYS = frozenset({"kind", "frame", "detail"})
_ALLOWED_MARKER_KINDS = frozenset({"rollback", "stall", "resync"})


def validate_krec_markers(raw_markers: Any) -> tuple[dict[str, Any], ...]:
    """Validate `.krec` v2 trailing marker records against `KrecMarkerSchema.strict()`."""
    if not isinstance(raw_markers, list):
        raise ValueError("markers must be a JSON list")
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_markers):
        if not isinstance(item, dict) or not set(item.keys()).issubset(_ALLOWED_MARKER_KEYS):
            raise ValueError(f"Invalid .krec marker keys at index {idx}")
        kind, frame = item.get("kind"), item.get("frame")
        if kind not in _ALLOWED_MARKER_KINDS or not _is_json_integer(frame) or frame < 0 or frame > 0xFFFFFFFF:
            raise ValueError(f"Invalid .krec marker fields at index {idx}")
        if "detail" in item and (not isinstance(item["detail"], str) or len(item["detail"]) > 128):
            raise ValueError(f"Invalid .krec marker detail at index {idx}")
        out.append(item)
    return tuple(out)


def parse_krec_markers_section(data: bytes, off: int) -> tuple[dict[str, Any], ...]:
    """Decode optional trailing marker section after `.krec` v2 arrival samples."""
    if off >= len(data):
        return ()
    if off + 4 > len(data):
        raise ValueError("Truncated .krec v2 marker length")
    (marker_len,) = struct.unpack_from("<I", data, off)
    off += 4
    if off + marker_len != len(data):
        raise ValueError("Truncated or trailing bytes in .krec v2 markers")
    return validate_krec_markers(json.loads(data[off : off + marker_len].decode("utf-8")))
