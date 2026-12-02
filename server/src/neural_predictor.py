"""Verified neural input predictor model loader.

Loads the committed prod-calibrated synthetic model from
`server/config/neural_predictor_model.json` by default so deployments work
automatically with zero manual env-var setup.

Optional `KN_ROLLBACK_NEURAL_MODEL` env-var overrides:
  - `off` / `0` / `false` / `disabled`: immediately disable serving the model.
  - A valid base64-encoded 692-int32 payload: serve that override model instead.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
from pathlib import Path

log = logging.getLogger(__name__)

NEURAL_PREDICTOR_WORDS = 692
NEURAL_PREDICTOR_BYTES = NEURAL_PREDICTOR_WORDS * 4
NEURAL_PREDICTOR_B64_LEN = (NEURAL_PREDICTOR_BYTES + 2) // 3 * 4

_MODEL_PATH = Path(__file__).resolve().parents[1] / "config" / "neural_predictor_model.json"
_DISABLED_VALUES = {"0", "off", "false", "no", "disabled", "none"}

_cache_mtime: float | None = None
_cache_model: str | None = None


def _validate_b64(encoded: str, expected_sha256: str | None = None) -> str | None:
    if not isinstance(encoded, str) or len(encoded) != NEURAL_PREDICTOR_B64_LEN:
        return None
    try:
        raw = base64.b64decode(encoded, validate=True)
    except ValueError:
        return None
    if len(raw) != NEURAL_PREDICTOR_BYTES:
        return None
    if expected_sha256 is not None and hashlib.sha256(raw).hexdigest() != expected_sha256:
        return None
    return encoded


def get_neural_predictor_model(
    model_path: Path | None = None,
    *,
    expected_env_sha256: str | None = None,
) -> str | None:
    """Return the validated base64 neural predictor model, or None if disabled/invalid."""
    env_override = os.environ.get("KN_ROLLBACK_NEURAL_MODEL")
    if env_override is not None:
        stripped = env_override.strip()
        if stripped.lower() in _DISABLED_VALUES:
            return None
        if stripped:
            validated = _validate_b64(stripped, expected_sha256=expected_env_sha256)
            if validated is None:
                log.warning(
                    "KN_ROLLBACK_NEURAL_MODEL env override rejected (invalid base64, length, or SHA-256 mismatch)"
                )
            return validated

    path = model_path or _MODEL_PATH
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None

    global _cache_mtime, _cache_model
    if model_path is None and _cache_mtime == mtime:
        return _cache_model

    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None

    model = _validate_b64(data.get("model_b64", ""), expected_sha256=data.get("sha256"))
    if model_path is None:
        _cache_mtime = mtime
        _cache_model = model
    return model
