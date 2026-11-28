"""The recognized ROM revisions shared by the play page and trace collector."""

from __future__ import annotations

import json
import logging
from functools import cache
from pathlib import Path

log = logging.getLogger(__name__)


@cache
def catalog() -> dict[str, dict[str, str | None]]:
    path = Path(__file__).resolve().parent.parent / "config" / "known_roms.json"
    try:
        entries = json.loads(path.read_text())
        return {
            entry["sha256"]: {
                "game": entry["game"],
                "game_id": entry.get("game_id"),
                "region": entry.get("region"),
                "format": entry.get("format"),
            }
            for entry in entries
        }
    except (OSError, json.JSONDecodeError, KeyError) as error:
        log.warning("Failed to load known ROMs: %s", error)
        return {}
