"""
FastAPI application — frontend WebSocket protocol + REST matchmaking API.

V1 endpoints:
  GET  /health
  GET  /list?game_id=...        EmulatorJS-Netplay room listing
  GET  /room/{room_id}          minimal room info (rate-limited)
  GET  /room/{room_id}/frame.jpg latest board frame of a listed, in-game room
  GET  /api/stats/public        front-page numbers (real or absent)
  GET  /ice-servers             WebRTC ICE server config
  GET  /play.html               play page with injected OG meta tags
  GET  /                        homepage with injected OG meta tags
  GET  /api/landing-build       landing build id (landing Worker staleness check)
  POST /api/session-log          HTTP fallback for session log flush
  POST /api/client-event        submit client error/diagnostic event
  POST /api/wake-event          submit landing-page wake timing
  POST /api/feedback            submit user feedback

Admin endpoints (auth via ADMIN_KEY env var):
  GET  /admin/api/stats                    server stats (DB-backed counts)
  GET  /admin/api/session-logs             list session logs (filtered, paged)
  GET  /admin/api/session-logs/{id}        session log detail
  GET  /admin/api/client-events            list client events (filtered, paged)
  GET  /admin/api/client-events/{id}       client event detail
  GET  /admin/api/feedback                 list feedback entries
  GET  /admin/api/feedback/{id}            single feedback entry
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import html as html_lib
import json
import logging
import os
import re
import subprocess as _sp
import time
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import ColumnElement, Select, func, or_, select
from starlette.middleware.gzip import GZipMiddleware

from src import db, known_roms, landing_build, retention, state, stats, training_consent
from src.api import og_card, turn
from src.api.og import (
    GAME_INFO,
    _inject_kn_config,
    build_og_tags,
    feature_enabled_for_host,
    inject_og_tags,
    rom_sharing_raw,
)
from src.api.payloads import FeedbackPayload, canonical_game_mode
from src.api.signaling import (
    MAX_ROOMS,
    MAX_SPECTATORS,
    _sanitize_log_blob,
    _session_log_audit,
    _session_log_context,
    _session_log_entries,
    connected_players,
    host_return_expired,
    host_return_status,
    member_return_status,
    room_frame,
    room_host_name,
    room_is_live,
    rooms,
    verify_upload_token,
    verify_upload_token_claims,
)
from src.log_archive import ArchiveUnreadable
from src.ratelimit import check_ip, extract_ip, ip_hash
from src.schema import ClientEvent, DesyncEvent, Feedback, MatchMetrics, SessionLog
from src.session_modes import reported_session_mode
from src.training_store import TrainingStore

log = logging.getLogger(__name__)

# Mirror the signaling layer's room/game ID format. Used to validate
# untrusted query params before they reach OG renderers / meta tags.
_PUBLIC_ROOM_ID_RE = re.compile(r"^[A-Za-z0-9]{3,16}$")
_PUBLIC_GAME_ID_RE = re.compile(r"^[A-Za-z0-9\-]{1,32}$")

_CLIENT_EVENT_MAX_SIZE = 4 * 1024  # 4KB max per event
_FEEDBACK_MAX_SIZE = 64 * 1024  # 64KB max for feedback submissions
_WAKE_EVENT_MAX_ELAPSED_MS = 60 * 60 * 1000  # one hour


class TrainingConsentChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    noticeVersion: int = Field(ge=1)
    expectedRevision: int = Field(ge=0, lt=2**53 - 1)


def _training_receipt(request: Request) -> str:
    if not check_ip(_client_ip(request), "input-training-consent"):
        raise HTTPException(429, "Rate limited")
    scheme, _sep, receipt = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not receipt:
        raise HTTPException(401, "Training consent receipt required")
    return receipt


async def _read_limited_body(request: Request, max_size: int, too_large_detail: str = "Event too large") -> bytes:
    """Read a request body while enforcing its size limit."""
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            if int(content_length) > max_size:
                raise HTTPException(status_code=413, detail=too_large_detail)
        except ValueError:
            pass

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_size:
            raise HTTPException(status_code=413, detail=too_large_detail)
        chunks.append(chunk)
    return b"".join(chunks)


class WakeEventPayload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    page: Literal["front", "invite"]
    elapsed_ms: int = Field(ge=0, le=_WAKE_EVENT_MAX_ELAPSED_MS)
    direct_wake_sent: bool


_VALID_EVENT_TYPES = {
    "webrtc-fail",
    "wasm-fail",
    "desync",
    "stall",
    "reconnect",
    "audio-fail",
    "unhandled",
    "compat",
    "session-end",
    # Funnel telemetry stages (P0-1) — see project_launch_readiness_plan
    "room_created",
    "peer_joined",
    "webrtc_connected",
    "rom_loaded",
    "emulator_booted",
    "first_frame_rendered",
    "milestone_reached",
    "peer_left",
    "peer_reconnected",
    # play.js caught up with the room after a signaling reconnect: the game
    # had ended, or been replaced, while its socket was down.
    "rejoin-reconciled",
    "rejoin-refused",
    "rejoin-no-answer",
    # A late joiner got no game state from a running host before its deadline.
    "late-join-timeout",
    # The match could not start on a page: its core lacks the C engine, or it
    # never heard the host's delay (netplay-rollback.js _stopAtStart).
    "start-fail",
    # A late joiner that lost its channel to the host got no answer to any of
    # its resync requests and stopped asking (netplay-rollback.js).
    "late-join-lost-host-giveup",
    # A guest's "now" resync request went unanswered after it asked again
    # (netplay-rollback.js, RESYNC-REASK-GIVEUP).
    "resync-reask-giveup",
    # Reports from the page lifecycle machine (web/src/session.ts). Every
    # SessionReport type must be listed: tests/test_session_reports.py.
    # No longer sent: the page flags it compared with the machine are gone.
    # Kept so a page loaded before that still has its report stored.
    "session-disagree",
    "late-join-stranded",
    # A message a page received did not match its schema. No longer sent: the
    # play page and the rollback engine both drop such a message and log it
    # (createBoundary in web/src/socket-boundary.ts). Kept so a page loaded
    # before that still has its report stored: tests/test_session_reports.py.
    "protocol-mismatch",
    # A decision moved out of play.js disagreed with the play.js code then in
    # charge of it (web/src/play/observe.ts). No longer sent: every such
    # decision now decides. Kept so a page loaded before that still has its
    # report stored: tests/test_session_reports.py.
    "play-disagree",
    # A streaming rule in web/src/streaming disagreed with the code in
    # netplay-streaming.js then in charge of it. No longer sent: the engine
    # calls those rules. Kept so a page loaded before that still has its
    # report stored: tests/test_session_reports.py.
    "streaming-disagree",
    # A decision of the peer mesh disagreed with the proved function meant to
    # replace it (web/src/peer-signaling.ts, compared in netplay-rollback.js).
    "mesh-disagree",
    # A resync request rule disagreed with the proved function meant to
    # replace it (web/src/resync-request.ts, compared in netplay-rollback.js).
    "resync-disagree",
}
_ADMIN_EVENT_TYPES = _VALID_EVENT_TYPES | {
    "wake-time",
    "server_disconnect",
    "server_game_started",
    "server_game_ended",
}

_FEEDBACK_CONTEXT_MAX = 4096  # 4KB max for context JSON

# Client events that report a crash; they flag their match (src/retention.py).
# Not "unhandled": it carries browser noise (extension errors, ResizeObserver
# warnings, aborted media promises) that would flag healthy matches.
_CRASH_EVENT_TYPES = frozenset({"wasm-fail"})


async def cleanup_old_data(training: TrainingStore | None = None) -> None:
    """Background task: the tiered retention sweep (src/retention.py).

    Normal matches go LOG_RETENTION_DAYS after they end; flagged matches are
    kept until resolved or stale. Runs a minute after boot (Render restarts
    and naps often) and then every 6 hours; it depends only on timestamps, so
    skipped runs are harmless."""
    await asyncio.sleep(60)
    passes = 0
    while True:
        try:
            # The unregistered-rows cleanup scans whole tables (D1 bills rows
            # read): at boot and then once a day.
            await retention.sweep(include_unregistered=passes % 4 == 0)
        except Exception as e:
            log.warning("Retention sweep error: %s", e)
        if training is not None:
            try:
                for _ in range(10):  # up to 2,000 chunks per pass
                    swept = await training.sweep()
                    if not isinstance(swept, int) or swept < 200:
                        break
            except Exception as e:
                log.warning("Input training retention sweep failed: %s", e)
        passes += 1
        await asyncio.sleep(6 * 3600)


def _client_ip(request: Request) -> str:
    """Extract the real client IP, checking Cloudflare headers first."""
    return extract_ip(request)


# ── Security headers middleware ───────────────────────────────────────────────


class SecurityHeadersMiddleware:
    """Pure ASGI middleware that injects security and cache-control headers."""

    # Permissive CSP — only used for pages that run EmulatorJS. EmulatorJS
    # needs unsafe-eval for its WASM glue, unsafe-inline for legacy bootstrap
    # script blocks, and blob: for dynamically generated worker/media URLs.
    _CSP_PLAY = (
        "default-src 'self'; "
        "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' 'unsafe-inline' blob:; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "connect-src 'self' blob:; "
        "img-src 'self' data: blob:; "
        "media-src 'self' blob:; "
        "worker-src 'self' blob:; "
        "font-src 'self' data: https://fonts.gstatic.com; "
        "object-src 'none'"
    )
    # Strict CSP — applied to homepage, admin, error page, API routes, etc.
    # Keeps unsafe-inline on style-src only (error.html has inline <style>);
    # disallows inline scripts, eval, and blob: URLs entirely.
    _CSP_STRICT = (
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "connect-src 'self'; "
        "img-src 'self' data:; "
        "font-src 'self' data: https://fonts.gstatic.com; "
        "object-src 'none'; "
        "base-uri 'none'; "
        "form-action 'self'; "
        "frame-ancestors 'self'"
    )
    # The front page adds one thing: its click-to-play videos
    # (youtube-nocookie, loaded only when a visitor presses play).
    _CSP_LANDING = _CSP_STRICT + "; frame-src https://www.youtube-nocookie.com"
    # The front, invite, and privacy pages: landing CSP, and no COEP (only the
    # game page needs isolation). The landing Worker sends the same.
    _LANDING_PATHS = frozenset({"/", "/index.html", "/join", "/privacy", "/privacy.html"})

    def __init__(self, app, allow_cache: bool = False) -> None:  # noqa: FBT001, FBT002
        self.app = app
        self._allow_cache = allow_cache

    @classmethod
    def _csp_for(cls, path: str) -> bytes:
        # EmulatorJS pages need eval/inline/blob:. Every other route gets the
        # strict policy by default.
        if path in {"/play.html", "/demo.html"}:
            return cls._CSP_PLAY.encode()
        if path.startswith("/static/ejs/cores/"):
            return cls._CSP_PLAY.encode()
        if path in cls._LANDING_PATHS:
            return cls._CSP_LANDING.encode()
        return cls._CSP_STRICT.encode()

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # Extract the request path for cache-control decisions.
        path: str = scope.get("path", "/")
        query: bytes = scope.get("query_string", b"")

        async def send_with_headers(message: dict) -> None:
            if message["type"] == "http.response.start":
                existing = list(message.get("headers", []))
                existing_names = {k.lower() for k, _ in existing}
                extra: list[tuple[bytes, bytes]] = [
                    (b"content-security-policy", self._csp_for(path)),
                    (b"x-frame-options", b"SAMEORIGIN"),
                    (b"x-content-type-options", b"nosniff"),
                    (b"strict-transport-security", b"max-age=63072000; includeSubDomains"),
                    (b"referrer-policy", b"strict-origin-when-cross-origin"),
                    (b"permissions-policy", b"camera=(), microphone=(), geolocation=()"),
                ]
                if b"cache-control" not in existing_names:
                    extra.append((b"cache-control", self._cache_control(path, query, message["status"]).encode()))
                # COOP/COEP breaks OG image fetches by crawlers. The front page
                # doesn't need cross-origin isolation (only the game does), and
                # COEP would block its click-to-play video.
                if not path.startswith("/static/og/") and path not in self._LANDING_PATHS:
                    extra.append((b"cross-origin-opener-policy", b"same-origin"))
                    extra.append((b"cross-origin-embedder-policy", b"require-corp"))
                message["headers"] = existing + extra
            await send(message)

        await self.app(scope, receive, send_with_headers)

    def _cache_control(self, path: str, query: bytes = b"", status: int = 200) -> str:
        if not self._allow_cache:
            return "no-store, no-cache, must-revalidate, max-age=0"
        if path.startswith(("/api/core-archive/", "/api/core-worker/", "/static/ejs/cores/")):
            if status >= 400:
                return "no-store"
            if path.startswith(("/api/core-archive/", "/api/core-worker/")) or re.fullmatch(rb"h=[0-9a-f]{16}", query):
                return "public, max-age=31536000, immutable"
            return "no-cache"
        # JS/CSS — always revalidate via ETag (304 if unchanged)
        if path.endswith((".js", ".css")):
            return "no-cache"
        # HTML pages — never cache. HTML is small and served locally.
        # no-store prevents aggressive browsers (Brave) from using stale
        # HTML that has outdated ?v= cache-bust params on script tags.
        if path.endswith(".html") or path == "/":
            return "no-store"
        # Board frames: the URL carries the frame's timestamp (/list), so a
        # short private cache lets the featured panel and its row share one
        # fetch without ever showing an old frame under a new URL.
        if path.startswith("/room/") and path.endswith("/frame.jpg"):
            return "private, max-age=60"
        # API responses and everything else
        return "no-store"


# ── Public read-only CORS ─────────────────────────────────────────────────────


def public_origins() -> set[str] | None:
    """Origins allowed to read the public endpoints; None means any origin.

    ALLOWED_ORIGIN (the site itself) plus PUBLIC_ORIGINS, a comma-separated
    list for a static landing page served from another origin (hosting
    option B in deploy/static/README.md).
    """
    raw = os.environ.get("ALLOWED_ORIGIN", "*").strip()
    if raw == "*" or not raw:
        return None
    extra = os.environ.get("PUBLIC_ORIGINS", "")
    return {o.strip().rstrip("/") for o in f"{raw},{extra}".split(",") if o.strip()}


class PublicCorsMiddleware:
    """Lets the static landing page read the board and wake the server.

    Only simple GETs on read-only endpoints, no credentials. Error responses
    carry the header too, so the invite page can tell 404 from a network
    failure while the server is waking.
    """

    _EXACT = ("/health", "/list", "/api/stats/public")
    _PREFIX = "/room/"

    def __init__(self, app) -> None:  # noqa: ANN001
        self.app = app
        self._origins = public_origins()

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http" or scope.get("method") not in ("GET", "HEAD"):
            await self.app(scope, receive, send)
            return
        path: str = scope.get("path", "")
        if path not in self._EXACT and not path.startswith(self._PREFIX):
            await self.app(scope, receive, send)
            return
        origin = dict(scope.get("headers", [])).get(b"origin", b"").decode("latin-1").rstrip("/")
        if not origin or (self._origins is not None and origin not in self._origins):
            await self.app(scope, receive, send)
            return

        async def send_with_cors(message: dict) -> None:
            if message["type"] == "http.response.start":
                message["headers"] = [
                    *message.get("headers", []),
                    (b"access-control-allow-origin", origin.encode("latin-1")),
                    (b"vary", b"Origin"),
                ]
            await send(message)

        await self.app(scope, receive, send_with_cors)


# ── Cache busting middleware ──────────────────────────────────────────────────


_STATIC_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "..", "web", "static")
_VERSION_CACHE: dict = {"key": None, "value": "dev", "prod_locked": False}


def _is_production() -> bool:
    return os.environ.get("ALLOWED_ORIGIN", "*") != "*"


def _git_head_version() -> str:
    """Resolve git HEAD short hash, or empty string if unavailable."""
    v = os.environ.get("GIT_VERSION", "").strip()
    if v:
        return v
    try:
        result = _sp.run(
            ["git", "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
            cwd=os.path.dirname(__file__),
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except Exception:
        pass
    return ""


def _static_mtime_signature() -> tuple[int, int]:
    """Cheap signature of static asset state — (max mtime, file count).

    Stat-only, no content reads. Recomputed every request, but stat is fast
    enough that walking ~30 files is sub-millisecond on local SSD.
    """
    max_mtime = 0
    count = 0
    try:
        for root, _, files in os.walk(_STATIC_DIR):
            for f in files:
                if f.endswith((".js", ".css", ".html", ".json")):
                    try:
                        st = os.stat(os.path.join(root, f))
                        if st.st_mtime_ns > max_mtime:
                            max_mtime = st.st_mtime_ns
                        count += 1
                    except OSError:
                        pass
    except Exception:
        pass
    return (max_mtime, count)


def _asset_version() -> str:
    """Derive a cache-busting version that reflects ACTUAL file state.

    The CacheBustMiddleware appends `?v=<this>` to every /static/ URL in
    served HTML. To force browsers to refetch JS/CSS after a file change,
    this string MUST change whenever the file contents change.

    Resolution order:
      1. GIT_VERSION env var (explicit override, e.g. CI/CD pipeline)
      2. git HEAD short hash combined with static-asset mtime signature.
         The mtime signature catches local edits that haven't been committed
         (the original git-HEAD-only version was stale across hot reloads
         and caused the 2026-04-07 dev test to silently serve cached JS
         despite a verified disk update).
      3. Pure mtime/count signature when git is unavailable.
      4. "dev" fallback.

    Cached once in production (static files are immutable in a deployed
    container, avoiding per-request os.walk and git subprocess calls on the
    event loop), and cached by mtime signature in dev for hot reloads.
    """
    cached = _VERSION_CACHE
    if _is_production() and cached.get("prod_locked"):
        return cached["value"]

    sig = _static_mtime_signature()
    if cached["key"] == sig:
        if _is_production():
            cached["prod_locked"] = True
        return cached["value"]

    git = _git_head_version()
    if sig[0] > 0:
        # 8-char base36 of mtime_ns is plenty unique for cache busting.
        mtime_tag = format(sig[0] & 0xFFFFFFFFFF, "x")[-8:]
        version = f"{git}-{mtime_tag}" if git else f"dev-{mtime_tag}"
    elif git:
        version = git
    else:
        version = "dev"

    _VERSION_CACHE["key"] = sig
    _VERSION_CACHE["value"] = version
    if _is_production():
        _VERSION_CACHE["prod_locked"] = True
    return version


# ── Landing build id ──────────────────────────────────────────────────────────
#
# GET /api/landing-build lets the landing Worker (deploy/static/worker.js)
# notice when its own cached copy of / and /join is stale: it compares this
# id against the one baked into its own build at deploy time
# (dist-landing/static/landing-build.json). Computed once from web/'s current
# contents via server/src/landing_build.py — the same module
# scripts/build_landing.py uses — and cached: the server's web/ directory
# doesn't change at runtime in production, and this only needs to be cheap.

_WEB_DIR = Path(os.path.dirname(__file__)).parent.parent.parent / "web"
_landing_build_id_cache: str | None = None


def _get_landing_build_id() -> str:
    """Returns the cached id, or raises if it can't be computed (unreadable
    web/ directory). Never caches a failure — the id is one line, and a
    transient read error shouldn't wedge the server into permanently
    reporting itself broken to the landing Worker."""
    global _landing_build_id_cache
    if _landing_build_id_cache is None:
        _landing_build_id_cache = landing_build.landing_build_id(_WEB_DIR)
    return _landing_build_id_cache


# ── WASM core auto-discovery + content hash ──────────────────────────────────
#
# The archive URL binds its SHA-256 prefix to the bytes served. Older tabs
# can still request the legacy static URL with the same hash in the query.
_CORE_RELATIVE_PATH = "static/ejs/cores/mupen64plus_next-wasm.data"
_core_path = os.path.join(os.path.dirname(__file__), "..", "..", "..", "web", _CORE_RELATIVE_PATH)
# The Mode 2 shadow worker loads the standalone core, not the .data archive.
# `workerHash` covers everything it loads, so its URLs change whenever any
# of these files does.
_WORKER_CORE_PATHS = [
    _core_path,
    os.path.join(os.path.dirname(_core_path), "mupen64plus_next_libretro.js"),
    os.path.join(os.path.dirname(_core_path), "mupen64plus_next_libretro.wasm"),
]
_core_info_cache: dict | None = None
_core_info_mtime: tuple = ()


def _neural_predictor_model() -> str | None:
    from src.neural_predictor import get_neural_predictor_model

    expected_sha256 = os.environ.get("KN_ROLLBACK_NEURAL_MODEL_SHA256", "").strip() or None
    return get_neural_predictor_model(expected_env_sha256=expected_sha256)


def _compute_core_info() -> dict:
    """Read the WASM core file and compute a content-addressed URL."""
    try:
        archive = Path(_core_path).read_bytes()
    except FileNotFoundError:
        return {
            "url": "/" + _CORE_RELATIVE_PATH,
            "hash": "",
            "size": 0,
            "available": False,
        }
    # Both identities describe the same read even if the archive is replaced.
    wh = hashlib.sha256(archive)
    hash_prefix = wh.hexdigest()[:16]
    worker_files = {}
    for path in _WORKER_CORE_PATHS[1:]:
        member = Path(path)
        try:
            data = member.read_bytes()
        except FileNotFoundError:
            wh.update(b"missing:" + member.name.encode())
        else:
            wh.update(data)
            worker_files[member.name] = hashlib.sha256(data).hexdigest()[:16]
    return {
        "url": f"/api/core-archive/{hash_prefix}",
        "hash": hash_prefix,
        "workerHash": wh.hexdigest()[:16],
        "workerFiles": worker_files,
        "size": len(archive),
        "available": True,
    }


def _core_stat_key(path: str) -> tuple[int, int, int]:
    try:
        st = os.stat(path)
    except OSError:
        return (0, 0, 0)
    return (st.st_mtime_ns, st.st_size, st.st_ino)


def _get_core_info() -> dict:
    """Returns cached core info, recomputing only when any core file's stat changes."""
    global _core_info_cache, _core_info_mtime
    stat_key = tuple(_core_stat_key(p) for p in _WORKER_CORE_PATHS)
    if _core_info_cache is None or stat_key != _core_info_mtime:
        _core_info_cache = _compute_core_info()
        _core_info_mtime = stat_key
    return _core_info_cache


def _serve_core_file(
    path: Path,
    digest: str,
    media_type: str,
    *,
    method: str = "GET",
    expected_digest: str | None = None,
) -> Response:
    if digest and not re.fullmatch(r"[0-9a-f]{16}", digest):
        raise HTTPException(404, "Unknown core file")
    try:
        st = path.stat()
    except OSError:
        raise HTTPException(404, "Core unavailable") from None
    if not path.is_file():
        raise HTTPException(404, "Core unavailable")
    if digest:
        if expected_digest is not None:
            if expected_digest != digest:
                raise HTTPException(409, "Core changed; reload to get the current version")
        else:
            try:
                data = path.read_bytes()
            except FileNotFoundError:
                raise HTTPException(404, "Core unavailable") from None
            if hashlib.sha256(data).hexdigest()[:16] != digest:
                raise HTTPException(409, "Core changed; reload to get the current version")
            if method == "HEAD":
                return Response(status_code=200, media_type=media_type, headers={"content-length": str(len(data))})
            return Response(data, media_type=media_type)
    if method == "HEAD":
        return Response(status_code=200, media_type=media_type, headers={"content-length": str(st.st_size)})
    return FileResponse(path, media_type=media_type)


class CacheBustMiddleware:
    """Appends ?v=<version> to /static/ asset references in HTML responses.

    The version is recomputed per-request via the `version_fn` callback so
    that hot-edited files in dev (and any production rolling restart) get a
    fresh URL immediately, without needing the server to restart.
    """

    _STATIC_REF = re.compile(rb'((?:src|href)=["\'])(/static/[^"\'?\s]+)(["\'])')

    def __init__(self, app, version_fn) -> None:  # noqa: ANN001
        self.app = app
        self._version_fn = version_fn

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope.get("path", "/")
        if path.startswith(("/static/", "/api/", "/socket.io/", "/admin/api/")):
            await self.app(scope, receive, send)
            return

        start_message = None
        body_chunks: list[bytes] = []
        is_html = False

        async def capture_send(message: dict) -> None:
            nonlocal start_message, is_html
            if message["type"] == "http.response.start":
                headers = dict(message.get("headers", []))
                is_html = b"text/html" in headers.get(b"content-type", b"")
                if is_html:
                    start_message = message
                else:
                    await send(message)
            elif message["type"] == "http.response.body":
                if not is_html:
                    await send(message)
                else:
                    body_chunks.append(message.get("body", b""))
                    if not message.get("more_body", False):
                        body = b"".join(body_chunks)
                        version_bytes = self._version_fn().encode()
                        body = self._STATIC_REF.sub(
                            lambda m: m.group(1) + m.group(2) + b"?v=" + version_bytes + m.group(3),
                            body,
                        )
                        # Inject current asset version as a <meta> tag. The
                        # client-side version-mismatch guard reads this on page
                        # load and polls /api/version to detect stale JS
                        # sessions across deploys / hot edits, force-reloading
                        # if they diverge. Using a meta tag (instead of inline
                        # <script>) keeps the strict CSP (script-src 'self')
                        # on non-/play.html routes from blocking the value.
                        version_meta = b'<meta name="kn-asset-version" content="' + version_bytes + b'">'
                        if b"</head>" in body:
                            body = body.replace(b"</head>", version_meta + b"</head>", 1)
                        new_headers = [
                            (k, str(len(body)).encode()) if k == b"content-length" else (k, v)
                            for k, v in start_message.get("headers", [])
                        ]
                        start_message["headers"] = new_headers
                        await send(start_message)
                        await send({"type": "http.response.body", "body": body})

        await self.app(scope, receive, capture_send)


# ── Error page middleware ─────────────────────────────────────────────────────


class ErrorPageMiddleware:
    """ASGI middleware that serves custom HTML error pages for browser requests.

    Intercepts 404/500/429 responses for requests that accept text/html and
    are not on API paths. Injects the status code into the HTML template.
    """

    _API_PREFIXES = ("/api/", "/admin/api/", "/socket.io/", "/health", "/list", "/room/", "/ice-servers")

    def __init__(self, app, error_html: str) -> None:  # noqa: ANN001
        self.app = app
        self._error_html = error_html

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path: str = scope.get("path", "")
        # Skip API paths — they return JSON
        if any(path.startswith(p) for p in self._API_PREFIXES):
            await self.app(scope, receive, send)
            return

        # Only intercept browser navigation (Accept: text/html)
        headers = dict(scope.get("headers", []))
        accept = headers.get(b"accept", b"").decode("latin-1")
        if "text/html" not in accept:
            await self.app(scope, receive, send)
            return

        # Capture response; replace error status with custom page
        intercepted = False

        async def capture_send(message: dict) -> None:
            nonlocal intercepted
            if message["type"] == "http.response.start":
                status = message["status"]
                if status in (404, 500, 429):
                    intercepted = True
                    html = self._error_html.replace("{{CODE}}", str(status))
                    body = html.encode()
                    await send(
                        {
                            "type": "http.response.start",
                            "status": status,
                            "headers": [
                                (b"content-type", b"text/html; charset=utf-8"),
                                (b"content-length", str(len(body)).encode()),
                            ],
                        }
                    )
                    await send({"type": "http.response.body", "body": body})
                    return
                await send(message)
            elif message["type"] == "http.response.body" and not intercepted:
                await send(message)

        await self.app(scope, receive, capture_send)


# ── Session-log rendering (run in worker threads) ─────────────────────────────
# Each log entry is serialized by its own json.dumps call. One call over a
# whole log would hold the GIL, and so the event loop, until it returned, even
# from a worker thread; between small calls the loop gets its turn.


def _jsonl_lines(entries: list, per_line_meta: dict) -> bytes:
    """Export lines for `entries`: each dict entry with the session's per-line metadata merged in."""
    return "".join(
        json.dumps({**per_line_meta, **e}, separators=(",", ":")) + "\n" for e in entries if isinstance(e, dict)
    ).encode("utf-8")


def _detail_json(entry: dict) -> bytes:
    """The session-log detail response: `entry` as JSON, its `log_data` list serialized entry by entry."""
    log_data = entry.pop("log_data")
    head = json.dumps(entry, ensure_ascii=False, separators=(",", ":"))
    items = ",".join(json.dumps(e, ensure_ascii=False, separators=(",", ":")) for e in log_data)
    return f'{head[:-1]},"log_data":[{items}]}}'.encode()


# ── App factory ───────────────────────────────────────────────────────────────


def create_app(lifespan=None) -> FastAPI:
    """Create and return the FastAPI app."""
    app = FastAPI(
        title="kaillera-next",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    production = _is_production()
    version = _asset_version()
    if production:
        _get_core_info()
        with contextlib.suppress(OSError, ValueError):
            _get_landing_build_id()

    # add_middleware wraps inside-out: the first add is the innermost layer.
    # Register ErrorPageMiddleware innermost so intercepted 404/429/500 pages
    # still pass through CacheBustMiddleware, GZipMiddleware, and
    # SecurityHeadersMiddleware (preserving CSP and security headers).
    _error_html_path = Path(os.path.dirname(__file__)).parent.parent.parent / "web" / "error.html"
    if _error_html_path.exists():
        _error_html = _error_html_path.read_text()
        app.add_middleware(ErrorPageMiddleware, error_html=_error_html)
        log.info("Custom error pages loaded")
    else:
        log.warning("web/error.html not found — using default error responses")

    app.add_middleware(CacheBustMiddleware, version_fn=_asset_version)
    app.add_middleware(GZipMiddleware, minimum_size=500)
    app.add_middleware(SecurityHeadersMiddleware, allow_cache=production)
    app.add_middleware(PublicCorsMiddleware)

    @app.exception_handler(ArchiveUnreadable)
    async def _archive_unreadable(_request: Request, exc: ArchiveUnreadable) -> JSONResponse:
        # An evicted match's chunks are no longer in the database, so an
        # archive that can't be read is an error, not an empty log.
        return JSONResponse(status_code=502, content={"detail": str(exc)})

    log.info("Cache bust version: %s", version)

    # Pre-compute allowed hosts set once at app creation time
    _raw_origin = os.environ.get("ALLOWED_ORIGIN", "").strip()
    _allowed_hosts: set[str] | None = None
    # Host for absolute URLs (og:image, og:url) when the request's Host isn't
    # allowed: the first configured origin, e.g. the public domain. A set
    # has no stable order, so picking from it could yield "localhost".
    _fallback_host = "localhost"
    if _raw_origin and _raw_origin != "*":
        _allowed_hosts = set()
        for _origin in _raw_origin.split(","):
            _origin = _origin.strip().rstrip("/")
            if "://" in _origin:
                _origin = _origin.split("://", 1)[1]
            if not _origin:
                continue
            if not _allowed_hosts:
                _fallback_host = _origin
            _allowed_hosts.add(_origin)
            if ":" in _origin:
                _allowed_hosts.add(_origin.split(":")[0])
        _allowed_hosts.add("localhost")

    def _validated_host(request: Request) -> str:
        """Return the Host header if it matches ALLOWED_ORIGIN, else a safe fallback."""
        host = request.headers.get("host", "localhost")
        if _allowed_hosts is None:
            return host
        if host in _allowed_hosts:
            return host
        return _fallback_host

    @app.get("/favicon.ico", include_in_schema=False)
    @app.get("/apple-touch-icon.png", include_in_schema=False)
    @app.get("/apple-touch-icon-precomposed.png", include_in_schema=False)
    async def favicon_redirect() -> RedirectResponse:
        return RedirectResponse(url="/static/favicon.svg", status_code=302)

    # The static mount only maps directories to index.html, so the dashboard
    # is otherwise reachable only as /admin.html.
    @app.get("/admin", include_in_schema=False)
    @app.get("/admin/", include_in_schema=False)
    async def admin_redirect() -> RedirectResponse:
        return RedirectResponse(url="/admin.html", status_code=302)

    @app.get("/health")
    async def health() -> dict:
        redis_ok = await state.ping()
        return {
            "status": "ok" if redis_ok else "degraded",
            "redis": redis_ok,
            "rooms": len(rooms),
            "players": sum(len(r.players) for r in rooms.values()),
        }

    # Patched WASM core auto-discovery. Returns the canonical URL of the
    # current archive and the identity of the standalone worker files.
    @app.get("/api/core-info")
    async def core_info() -> dict:
        return _get_core_info()

    @app.api_route("/api/core-archive/{h}", methods=["GET", "HEAD"])
    @app.api_route(f"/{_CORE_RELATIVE_PATH}", methods=["GET", "HEAD"])
    def core_archive(request: Request, h: str = "") -> Response:
        info = _get_core_info()
        expected = info.get("hash") if info.get("available") else None
        return _serve_core_file(
            Path(_core_path),
            h,
            "application/octet-stream",
            method=request.method,
            expected_digest=expected,
        )

    @app.api_route("/api/core-worker/{h}/{name}", methods=["GET", "HEAD"])
    @app.api_route("/static/ejs/cores/mupen64plus_next_libretro.js", methods=["GET", "HEAD"])
    @app.api_route("/static/ejs/cores/mupen64plus_next_libretro.wasm", methods=["GET", "HEAD"])
    def worker_core(request: Request, h: str = "") -> Response:
        name = request.url.path.rsplit("/", 1)[-1]
        types = {
            "mupen64plus_next_libretro.js": "text/javascript",
            "mupen64plus_next_libretro.wasm": "application/wasm",
        }
        if name not in types:
            raise HTTPException(404, "Unknown core file")
        info = _get_core_info()
        digest = ""
        expected = info.get("workerFiles", {}).get(name) if info.get("available") else None
        if h:
            if h != info.get("workerHash"):
                raise HTTPException(409, "Worker build changed")
            digest = expected or ""
            if not digest:
                raise HTTPException(404, "Core unavailable")
        return _serve_core_file(
            Path(_core_path).with_name(name),
            digest,
            types[name],
            method=request.method,
            expected_digest=expected,
        )

    # Older EJS loaders still consult buildStart as their cache version.
    @app.get("/static/ejs/cores/reports/{core_name}.json")
    async def core_report(core_name: str, h: str = "") -> dict:  # noqa: ARG001
        current = _get_core_info().get("hash", "")
        if h and h != current:
            raise HTTPException(409, "Core report changed")
        # Thirteen hex digits fit exactly in a JavaScript Number.
        build_start = int(current[:13], 16) if current else 1
        return {"buildStart": build_start}

    # Asset version endpoint — used by the client-side stale-JS guard.
    # Every page load records `window.__KN_ASSET_VERSION` from a script
    # tag the middleware injects. The client polls this endpoint and
    # force-reloads if the server's current version differs from the
    # version the page was loaded with. Solves the edge case where a
    # browser session holds a stale tab open across deploys or local
    # edits and silently runs pre-fix JS.
    @app.get("/api/version")
    async def asset_version() -> dict:
        return {"version": _asset_version()}

    # The landing Worker's staleness check (see `_get_landing_build_id`
    # above). Same-origin through the Worker, so no public CORS is needed.
    # On an unreadable web/ directory this 503s rather than returning an
    # empty id — the Worker must be able to tell "can't compute" from "this
    # is the id" without special-casing an empty string.
    @app.get("/api/landing-build")
    async def landing_build_endpoint() -> dict:
        try:
            return {"id": _get_landing_build_id()}
        except (OSError, ValueError):
            raise HTTPException(status_code=503, detail="landing build id unavailable") from None

    @app.get("/api/input-training/consent")
    async def read_training_consent(receipt: str = Depends(_training_receipt)) -> dict:
        try:
            consent = await training_consent.get_consent(receipt)
        except ValueError:
            raise HTTPException(401, "Invalid training consent receipt") from None
        return {
            "enabled": training_consent.enabled(),
            "noticeVersion": training_consent.NOTICE_VERSION,
            "acceptedNoticeVersion": consent.notice_version if consent else None,
            "revision": consent.revision if consent else 0,
        }

    @app.post("/api/input-training/consent")
    async def grant_training_consent(request: Request, receipt: str = Depends(_training_receipt)) -> Response:
        if not training_consent.enabled():
            raise HTTPException(404, "Input training is unavailable")
        try:
            choice = TrainingConsentChoice.model_validate_json(await _read_limited_body(request, 512))
        except ValidationError:
            raise HTTPException(400, "Invalid training consent choice") from None
        if choice.noticeVersion != training_consent.NOTICE_VERSION:
            raise HTTPException(409, "Training consent notice has changed")
        try:
            granted = await training_consent.grant_consent(receipt, choice.expectedRevision, choice.noticeVersion)
        except ValueError:
            raise HTTPException(401, "Invalid training consent receipt") from None
        if not granted:
            raise HTTPException(409, "Training consent has changed")
        return Response(status_code=204)

    @app.post("/api/input-training/withdraw")
    async def withdraw_training_consent(receipt: str = Depends(_training_receipt)) -> Response:
        try:
            await training_consent.withdraw_consent(receipt, create_tombstone=training_consent.enabled())
        except ValueError:
            raise HTTPException(401, "Invalid training consent receipt") from None
        return Response(status_code=204)

    @app.get("/ice-servers")
    async def ice_servers(request: Request, response: Response) -> list:
        if not check_ip(_client_ip(request), "ice-servers"):
            raise HTTPException(status_code=429, detail="Rate limited")

        # Public STUN servers (free, no auth needed)
        stun_servers = [
            {"urls": "stun:stun.cloudflare.com:3478"},
            {"urls": "stun:stun.l.google.com:19302"},
            {"urls": "stun:stun1.l.google.com:19302"},
        ]

        # Verify request is from an active room participant
        token = request.query_params.get("token", "")
        room_id = request.query_params.get("room", "")
        if not token or not room_id or room_id not in rooms or not verify_upload_token(room_id, token):
            return stun_servers

        response.headers["Cache-Control"] = "private, no-store"
        # Check for legacy static ICE_SERVERS (backwards compatible)
        legacy = os.environ.get("ICE_SERVERS")
        if legacy:
            try:
                servers = json.loads(legacy)
            except json.JSONDecodeError:
                log.warning("ICE_SERVERS env var contains invalid JSON")
            else:
                ttl = turn.legacy_relay_ttl(servers)
                if ttl is not None:
                    response.headers["X-KN-Relay-Ttl"] = str(ttl)
                return servers

        # Cloudflare Realtime TURN (managed): short-lived generated credentials.
        # If Cloudflare can't supply any, fall through to the HMAC TURN path.
        managed_turn = turn.configured()
        if managed_turn:
            cf_turn = await turn.ice_servers()
            if cf_turn:
                response.headers["X-KN-Relay-Ttl"] = str(turn.MIN_REMAINING_SECONDS)
                return stun_servers + cf_turn

        # Generate HMAC time-limited TURN credentials
        turn_secret = os.environ.get("TURN_SECRET", "")
        turn_urls_raw = os.environ.get("TURN_SERVERS", "")
        if not turn_secret or not turn_urls_raw:
            if managed_turn:
                response.headers["X-KN-Relay-Retry-After"] = str(turn.failure_retry_after_seconds())
            return stun_servers

        # Credentials expire in 24 hours (username = expiry:random_id)
        expiry = int(time.time()) + turn.TTL_SECONDS
        username = f"{expiry}:{room_id}"
        mac = hmac.new(turn_secret.encode(), username.encode(), hashlib.sha1)
        credential = base64.b64encode(mac.digest()).decode()

        # Build TURN server entries from comma-separated TURN_SERVERS env
        turn_entries = []
        for url in turn_urls_raw.split(","):
            url = url.strip()
            if url:
                turn_entries.append(
                    {
                        "urls": url,
                        "username": username,
                        "credential": credential,
                    }
                )

        if any(entry["urls"].startswith(("turn:", "turns:")) for entry in turn_entries):
            response.headers["X-KN-Relay-Ttl"] = str(turn.TTL_SECONDS - 1)
        elif managed_turn:
            response.headers["X-KN-Relay-Retry-After"] = str(turn.failure_retry_after_seconds())
        return stun_servers + turn_entries

    @app.get("/room/{room_id}")
    def get_room(room_id: str, request: Request) -> dict:
        client_ip_val = _client_ip(request)
        if not check_ip(client_ip_val, "room-lookup"):
            raise HTTPException(status_code=429, detail="Rate limited")
        # Reject malformed room IDs without consulting the room map — keeps
        # enumeration probes from looking like cache misses on the table.
        if not _PUBLIC_ROOM_ID_RE.match(room_id):
            check_ip(client_ip_val, "room-lookup-miss")
            raise HTTPException(status_code=404, detail="Room not found")
        room = rooms.get(room_id)
        if not room or host_return_expired(room):
            # Enumerators accumulate 404s; they hit the tighter miss budget first.
            if not check_ip(client_ip_val, "room-lookup-miss"):
                raise HTTPException(status_code=429, detail="Rate limited")
            raise HTTPException(status_code=404, detail="Room not found")
        private = {}
        if authorization := request.headers.get("Authorization"):
            scheme, _, token = authorization.partition(" ")
            private = member_return_status(room_id, room, token) if scheme.lower() == "bearer" else None
            if private is None:
                raise HTTPException(status_code=404, detail="Room member not found")
        return {
            "status": room.status,
            "room_name": room.room_name,
            "player_count": len(room.players),
            "max_players": room.max_players,
            "has_password": room.password is not None,
            "game_id": room.game_id,
            "gameId": room.game_id,
            "rom_hash": room.rom_hash,
            "romName": room.rom_name,
            "rom_name": room.rom_name,
            "romSize": room.rom_size,
            "rom_size": room.rom_size,
            "hostRom": {
                "hash": room.rom_hash,
                "name": room.rom_name,
                "size": room.rom_size,
                "gameId": room.game_id,
                "game_id": room.game_id,
                "changing": room.rom_changing,
            },
            "rom_sharing": room.rom_sharing,
            "mode": room.mode,
            "host_name": room_host_name(room),
            "listed": room.listed,
            # Nobody connected (restored after a restart): new joiners are
            # refused with "Room closed"; its own members may still return.
            "closed": room.host_return_deadline is not None or not room_is_live(room),
            **host_return_status(room),
            **private,
        }

    @app.get("/room/{room_id}/frame.jpg")
    def get_room_frame(room_id: str, request: Request) -> Response:
        if not check_ip(_client_ip(request), "room-frame"):
            raise HTTPException(status_code=429, detail="Rate limited")
        if not _PUBLIC_ROOM_ID_RE.match(room_id):
            raise HTTPException(status_code=404, detail="No frame")
        frame = room_frame(room_id)
        if frame is None:
            raise HTTPException(status_code=404, detail="No frame")
        return Response(
            content=frame[0],
            media_type="image/jpeg",
            headers={"cross-origin-resource-policy": "cross-origin"},
        )

    def _live_card_url(host: str, code: str, room) -> str | None:  # noqa: ANN001
        """Invite card from the latest frame, for listed in-game rooms that have one."""
        frame = room_frame(code)
        if frame is None:
            return None
        return f"https://{host}/room/{quote(code, safe='')}/card.jpg?t={int(frame[1])}"

    @app.get("/room/{room_id}/card.jpg")
    def get_room_card(room_id: str, request: Request) -> Response:
        if not check_ip(_client_ip(request), "room-frame"):
            raise HTTPException(status_code=429, detail="Rate limited")
        if not _PUBLIC_ROOM_ID_RE.match(room_id):
            raise HTTPException(status_code=404, detail="No card")
        frame = room_frame(room_id)
        room = rooms.get(room_id)
        if frame is None or room is None:
            raise HTTPException(status_code=404, detail="No card")
        info = GAME_INFO.get(room.game_id)
        game = info["name"] if info else (room.rom_name or room.game_id)
        try:
            jpeg = og_card.card_for(room_id, frame, game, room_host_name(room))
        except Exception:
            log.exception("og card: compose failed for room %s", room_id)
            raise HTTPException(status_code=404, detail="No card") from None
        return Response(
            content=jpeg,
            media_type="image/jpeg",
            headers={"cross-origin-resource-policy": "cross-origin"},
        )

    @app.get("/list")
    def list_rooms(request: Request, game_id: str | None = None) -> list:
        if not check_ip(_client_ip(request), "board"):
            raise HTTPException(status_code=429, detail="Rate limited")
        now = time.time()
        result = []
        for code, room in rooms.items():
            if room.host_return_deadline is not None:
                continue
            if game_id and room.game_id != game_id:
                continue
            if room.listed and not room.password:
                # Ghost rooms (nobody connected) never reach the board.
                if room_is_live(room):
                    result.append(_listed_row(code, room, now))
                continue
            first_player = next(iter(room.players.values()), {})
            result.append(
                {
                    "room_name": room.room_name,
                    "host_name": first_player.get("playerName", ""),
                    "game_id": room.game_id,
                    "player_count": len(room.players),
                    "max_players": room.max_players,
                    "status": room.status,
                    "has_password": room.password is not None,
                }
            )
        return result

    def _listed_row(code: str, room, now: float) -> dict:  # noqa: ANN001
        """Board row for a listed room: today's fields plus what the board needs."""
        frame = room_frame(code)
        info = GAME_INFO.get(room.game_id)
        return {
            "room_name": room.room_name,
            "room_code": code,
            "game_id": room.game_id,
            "game": info["name"] if info else (room.rom_name or room.game_id),
            "host_name": room_host_name(room),
            "player_count": len(room.players),
            "max_players": room.max_players,
            "spectator_count": len(room.spectators),
            "max_spectators": MAX_SPECTATORS,
            "status": room.status,
            "has_password": False,
            "listed": True,
            "started_at": room.started_at if room.status == "playing" else None,
            # The timestamp lets the page tell a new frame from the one it
            # already shows without fetching it, and keys the frame's cache.
            "frame_url": f"/room/{code}/frame.jpg?t={int(frame[1])}" if frame else None,
            "frame_age_s": round(now - frame[1], 1) if frame else None,
        }

    @app.get("/api/stats/public")
    async def public_stats(request: Request) -> dict:
        if not check_ip(_client_ip(request), "board"):
            raise HTTPException(status_code=429, detail="Rate limited")
        return {
            # None until a full week has been recorded; the page then shows no number.
            "matches_this_week": await stats.matches_this_week(),
            "people_playing_now": sum(connected_players(r) for r in rooms.values() if r.status == "playing"),
        }

    # ── Auth dependencies ─────────────────────────────────────────────

    def _require_upload_token(request: Request) -> None:
        """Dependency: rate limit + verify upload token against room query param."""
        if not check_ip(_client_ip(request), "client-event"):
            raise HTTPException(status_code=429, detail="Rate limited")
        token = request.query_params.get("token", "")
        room_id = request.query_params.get("room", "")
        if not token or not room_id or room_id not in rooms or not verify_upload_token(room_id, token):
            raise HTTPException(status_code=403, detail="Invalid token")

    def _require_admin(request: Request) -> None:
        """Dependency: rate limit + admin key verification."""
        if not check_ip(_client_ip(request), "admin"):
            raise HTTPException(status_code=429, detail="Rate limited")
        _admin_auth(request)

    # ── Session log HTTP fallback ─────────────────────────────────────────
    # Mirrors the Socket.IO session-log handler but over HTTP.
    # Used when socket.emit fails (browser quirks, transport issues).

    # 2MB — the Socket.IO handler's own cap (_SESSION_LOG_MAX in signaling.py)
    # is 12MB; this HTTP fallback path keeps a tighter limit since it only
    # exists to catch flushes the socket path couldn't deliver.
    _SESSION_LOG_HTTP_MAX = 2 * 1024 * 1024

    def _require_upload_token_relaxed(request: Request) -> dict:
        """Verify upload token HMAC without requiring the room to still exist."""
        if not check_ip(_client_ip(request), "session-log"):
            raise HTTPException(status_code=429, detail="Rate limited")
        token = request.query_params.get("token", "")
        room_id = request.query_params.get("room", "")
        claims = verify_upload_token_claims(room_id, token) if token and room_id else None
        if claims is None:
            raise HTTPException(status_code=403, detail="Invalid token")
        return claims

    @app.post("/api/session-log")
    async def session_log_http(request: Request) -> dict:
        claims = _require_upload_token_relaxed(request)
        if claims.get("role") == "spectator":
            raise HTTPException(status_code=403, detail="Spectators cannot upload session logs")
        body = await _read_limited_body(request, _SESSION_LOG_HTTP_MAX, "Payload too large")
        if len(body) == 0:
            raise HTTPException(status_code=400, detail="Empty payload")
        try:
            data = json.loads(body)
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON") from exc
        if not isinstance(data, dict):
            raise HTTPException(status_code=400, detail="Invalid JSON")

        match_id = data.get("matchId", "")
        # Match ids are server-issued UUIDs; anything else (it becomes a cache key) is refused.
        if not isinstance(match_id, str) or len(match_id) > 64:
            raise HTTPException(status_code=400, detail="Invalid matchId")
        if not match_id:
            raise HTTPException(status_code=400, detail="Missing matchId")

        room_id = request.query_params.get("room", "")
        # Rooms hold at most 4 players (OpenRoomPayload.maxPlayers), slots 0-3.
        slot = data.get("slot")
        if isinstance(slot, bool) or not isinstance(slot, int) or not 0 <= slot <= 3:
            raise HTTPException(status_code=400, detail="Invalid slot")
        token_slot = claims.get("slot")
        if token_slot is not None and token_slot != slot:
            raise HTTPException(status_code=403, detail="Slot does not match token")
        # The room's live match is accepted in memory (covers matches running
        # across a deploy, or whose registration failed); otherwise the match
        # must be registered and within its upload window.
        live = rooms.get(room_id)
        if not (live and live.match_id == match_id) and not await db.match_accepts_uploads(match_id, room_id):
            raise HTTPException(status_code=403, detail="Unknown or closed match")
        # Turned away before sanitizing; the client resends unacked entries.
        if db.session_log_busy(match_id, slot):
            raise HTTPException(status_code=429, detail="Session log busy")
        player_name = str(data.get("playerName", ""))[:32]
        mode = canonical_game_mode(str(data.get("mode", ""))[:16])
        epoch = str(data.get("epoch", ""))[:64]

        def _sanitize_http_flush() -> tuple[list, str, list, str, str]:
            # Newest entries win, as in the Socket.IO handler.
            entries = _session_log_entries(data.get("entries", []), _SESSION_LOG_HTTP_MAX)
            audit_epoch, audit_entries = _session_log_audit(data.get("audit"))

            summary = _sanitize_log_blob(data.get("summary", {}) if isinstance(data.get("summary"), dict) else {})
            # context carries an older client's whole inputAudit, capped to fit
            # a D1 row as in the Socket.IO handler. Current clients send audit
            # deltas in `audit` instead.
            context_str = _session_log_context(data.get("context"), data.get("inputAudit"))
            summary_str = json.dumps(summary) if isinstance(summary, dict) else "{}"
            if len(summary_str) > 4096:
                summary_str = "{}"
            return entries, audit_epoch, audit_entries, context_str, summary_str

        entries, audit_epoch, audit_entries, context_str, summary_str = await asyncio.to_thread(_sanitize_http_flush)

        hashed_ip = ip_hash(_client_ip(request))
        acks = await db.append_session_flush(
            {
                "match_id": match_id,
                "room": room_id,
                "slot": slot,
                "player_name": player_name,
                "mode": mode,
                "entries": entries,
                "epoch": epoch,
                "summary": summary_str,
                "context": context_str,
                "ip_hash": hashed_ip,
                "audit_epoch": audit_epoch,
                "audit_entries": audit_entries,
            }
        )
        if acks is None:
            raise HTTPException(status_code=429, detail="Session log busy")
        log.info("Session log (HTTP fallback): match=%s room=%s slot=%s", match_id[:8], room_id, slot)
        return {"status": "saved", **acks}

    # ── ROM hash table ──────────────────────────────────────────────────

    _known_roms_json = json.dumps(known_roms.catalog())

    @app.get("/api/rom-hashes")
    async def get_rom_hashes() -> Response:
        """Return known ROM hash table for client-side verification."""
        return Response(
            content=_known_roms_json,
            media_type="application/json",
            headers={"Cache-Control": "public, max-age=3600"},
        )

    # ── Client event beacon ─────────────────────────────────────────────

    @app.post("/api/client-event")
    async def client_event(request: Request, _auth: None = Depends(_require_upload_token)) -> dict:
        body = await _read_limited_body(request, _CLIENT_EVENT_MAX_SIZE)
        if len(body) == 0:
            raise HTTPException(status_code=400, detail="Empty event")
        try:
            data = json.loads(body)
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON") from exc
        if not isinstance(data, dict):
            raise HTTPException(status_code=400, detail="Invalid JSON")
        evt_type = data.get("type", "")
        if evt_type not in _VALID_EVENT_TYPES:
            raise HTTPException(status_code=400, detail="Invalid event type")
        msg = str(data.get("msg", ""))[:500]
        meta = data.get("meta", {})
        if not isinstance(meta, dict) or len(json.dumps(meta)) > 2048:
            raise HTTPException(status_code=400, detail="Meta too large")
        raw_slot = data.get("slot")
        if raw_slot is None:
            slot: int | None = None
        elif not isinstance(raw_slot, bool) and isinstance(raw_slot, int) and -1 <= raw_slot <= 3:
            slot = None if raw_slot == -1 else raw_slot
        else:
            raise HTTPException(status_code=400, detail="Invalid slot")
        raw_ua = data.get("ua", "")
        if raw_ua is None:
            ua = ""
        elif isinstance(raw_ua, str):
            ua = raw_ua[:512]
        else:
            raise HTTPException(status_code=400, detail="Invalid user agent")
        # Always bind stored room to the token-authenticated query param, never
        # the unvalidated JSON body (prevents cross-room timeline poisoning).
        room = request.query_params.get("room", "")[:32]
        hashed_ip = ip_hash(_client_ip(request))
        row_id = await db.insert_client_event(
            {
                "type": evt_type,
                "message": msg,
                "meta": json.dumps(meta),
                "room": room,
                "slot": slot,
                "ip_hash": hashed_ip,
                "user_agent": ua,
            }
        )
        log.info("Client event: %s room=%s msg=%s id=%d", evt_type, room, msg[:100], row_id)
        # A crash report keeps its match until someone resolves it (retention).
        match_id = meta.get("match_id")
        if (
            evt_type in _CRASH_EVENT_TYPES
            and isinstance(match_id, str)
            and 0 < len(match_id) <= 64
            and await db.match_accepts_uploads(match_id, room)
        ):
            reason = {
                "signal": f"client-{evt_type}",
                "count": 1,
                "slot": slot,
                "detail": msg[:200],
            }
            try:
                await db.flag_match(match_id, [reason])
            except Exception as exc:
                log.warning("Flagging %s for a %s event failed: %s", match_id[:8], evt_type, exc)
        return {"status": "saved", "id": row_id}

    @app.post("/api/wake-event", status_code=204)
    async def wake_event(request: Request) -> Response:
        """Store anonymous landing-page wake timing in the existing event log."""
        client_ip = _client_ip(request)
        if not check_ip(client_ip, "wake-event"):
            raise HTTPException(status_code=429, detail="Rate limited")
        body = await _read_limited_body(request, _CLIENT_EVENT_MAX_SIZE)
        try:
            event = WakeEventPayload.model_validate_json(body)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail="Invalid wake event") from exc
        await db.insert_client_event(
            {
                "type": "wake-time",
                "message": f"{event.page} powered on in {event.elapsed_ms} ms",
                "meta": json.dumps(
                    {
                        "page": event.page,
                        "elapsed_ms": event.elapsed_ms,
                        "direct_wake_sent": event.direct_wake_sent,
                    }
                ),
                "room": "",
                "slot": None,
                "ip_hash": ip_hash(client_ip),
                "user_agent": request.headers.get("user-agent", ""),
            }
        )
        return Response(status_code=204)

    # ── Feedback submission ──────────────────────────────────────────────

    @app.post("/api/feedback")
    async def submit_feedback(request: Request) -> dict:
        if not check_ip(_client_ip(request), "feedback"):
            raise HTTPException(status_code=429, detail="Rate limited")
        body_bytes = await _read_limited_body(request, _FEEDBACK_MAX_SIZE, "Payload too large")
        try:
            body = json.loads(body_bytes)
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON") from exc
        try:
            payload = FeedbackPayload.model_validate(body)
        except Exception:
            raise HTTPException(status_code=422, detail="Invalid feedback data") from None

        # Honeypot check — silent discard
        if payload.company_fax:
            return {"status": "saved", "id": 0}

        # Context size check — drop if over 4KB
        context_str = None
        if payload.context is not None:
            context_str = json.dumps(payload.context)
            if len(context_str) > _FEEDBACK_CONTEXT_MAX:
                context_str = None

        # Hash IP for correlation without tracking
        hashed_ip = ip_hash(_client_ip(request))

        row_id = await db.insert_feedback(
            {
                "category": payload.category,
                "message": payload.message,
                "email": payload.email,
                "page": payload.page,
                "context": context_str,
                "ip_hash": hashed_ip,
            }
        )
        log.info("Feedback saved: id=%d category=%s page=%s", row_id, payload.category, payload.page)
        # Feedback keeps the match it's about until someone resolves it
        # (retention): by the matchId the client sends, else the room's
        # most recent match.
        ctx = payload.context if isinstance(payload.context, dict) else {}
        match_id = ctx.get("matchId")
        room_code = ctx.get("roomCode")
        looked_up_room: str | None = None
        try:
            if not (isinstance(match_id, str) and 0 < len(match_id) <= 64):
                # Only a bug report is assumed to be about the room's latest match.
                cand_room = room_code if payload.category == "bug" else None
                valid_room = isinstance(cand_room, str) and _PUBLIC_ROOM_ID_RE.match(cand_room)
                if valid_room:
                    match_id = await db.find_recent_match(cand_room)
                    looked_up_room = cand_room
                else:
                    match_id = None
            if match_id:
                token = request.query_params.get("token", "")
                q_room = request.query_params.get("room", "")
                auth_room = q_room or (room_code if isinstance(room_code, str) else "")
                pinned = False
                if token and auth_room and verify_upload_token(auth_room, token):
                    if looked_up_room is not None:
                        pinned = auth_room == looked_up_room
                    else:
                        live = rooms.get(auth_room)
                        pinned = bool(
                            (live is not None and live.match_id == match_id)
                            or await db.match_accepts_uploads(match_id, auth_room)
                        )
                await db.flag_match(
                    match_id,
                    [{"signal": "feedback", "count": 1, "feedback_id": row_id}],
                    auto=not pinned,
                )
        except Exception as exc:
            log.warning("Flagging the match for feedback %d failed: %s", row_id, exc)
        return {"status": "saved", "id": row_id}

    # ── Admin API ─────────────────────────────────────────────────────────

    def _events_of(match_id: str | None, room: str | None) -> ColumnElement[bool] | None:
        """Client events of one session: in-game events carry the match id in
        meta, pre-game ones only the room. None when neither is given."""
        terms = []
        if match_id:
            terms.append(db.json_field(ClientEvent.meta, "$.match_id") == match_id)
        if room:
            terms.append(ClientEvent.room == room)
        return or_(*terms) if terms else None

    async def _client_events(match_id: str | None, room: str | None) -> list[dict]:
        """A session's client events (DC failures, WebRTC state, milestones),
        oldest first, at most 200, with meta decoded."""
        either = _events_of(match_id, room)
        if either is None:
            return []
        rows = await db.fetch(
            select(
                ClientEvent.id,
                ClientEvent.type,
                ClientEvent.message,
                ClientEvent.meta,
                ClientEvent.slot,
                ClientEvent.created_at,
            )
            .where(either)
            .order_by(ClientEvent.created_at, ClientEvent.id)
            .limit(200)
        )
        for row in rows:
            if row.get("meta") and isinstance(row["meta"], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    row["meta"] = json.loads(row["meta"])
        return rows

    def _desync_verdicts(match_id: str) -> Select:
        """A match's desync events with their vision verdicts, in frame order."""
        return (
            select(
                DesyncEvent.id,
                DesyncEvent.frame,
                DesyncEvent.field,
                DesyncEvent.slot,
                DesyncEvent.trigger,
                DesyncEvent.vision_equal,
                DesyncEvent.vision_confidence,
                DesyncEvent.vision_verdict_json,
                DesyncEvent.replay_meta_json,
                DesyncEvent.created_at,
            )
            .where(DesyncEvent.match_id == match_id)
            .order_by(DesyncEvent.frame)
        )

    def _admin_auth(request: Request) -> None:
        """Check admin key. ADMIN_KEY must be set — blocks all access if unset."""
        admin_key = os.environ.get("ADMIN_KEY")
        if not admin_key:
            raise HTTPException(status_code=403, detail="Admin access disabled (ADMIN_KEY not configured)")
        key = request.headers.get("x-admin-key")
        if not key or not hmac.compare_digest(admin_key.encode("utf-8"), key.encode("utf-8")):
            raise HTTPException(status_code=401, detail="Invalid admin key")

    @app.get("/admin/api/stats")
    async def admin_stats(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        session_log_count = await db.count(select(SessionLog.id))
        client_event_count = await db.count(select(ClientEvent.id))
        feedback_count = await db.count(select(Feedback.id))
        return {
            "rooms": len(rooms),
            "max_rooms": MAX_ROOMS,
            "players": sum(len(r.players) for r in rooms.values()),
            "spectators": sum(len(r.spectators) for r in rooms.values()),
            "session_log_count": session_log_count,
            "client_event_count": client_event_count,
            "feedback_count": feedback_count,
            "retention_days": retention.window_days("LOG_RETENTION_DAYS", 7),
        }

    # ── Admin session logs API ───────────────────────────────────────────

    def _parse_admin_paging(
        request: Request, *, default_days: int = 30, default_limit: int = 50, max_limit: int = 200
    ) -> tuple[int, int, int]:
        try:
            days = int(request.query_params.get("days", str(default_days)))
            limit = int(request.query_params.get("limit", str(default_limit)))
            offset = int(request.query_params.get("offset", "0"))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid pagination parameter") from exc
        return max(1, min(days, 3650)), max(1, min(limit, max_limit)), max(0, offset)

    @app.get("/admin/api/session-logs")
    async def admin_session_logs_list(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        search = request.query_params.get("q", "").strip()
        room = request.query_params.get("room")
        match_id = request.query_params.get("match_id")
        mode = canonical_game_mode(request.query_params.get("mode"))
        has_desyncs = request.query_params.get("has_desyncs")
        player_name = request.query_params.get("player_name")
        days, limit, offset = _parse_admin_paging(request)

        reported_mode = reported_session_mode()
        matching = select(
            SessionLog.id,
            SessionLog.match_id,
            SessionLog.room,
            SessionLog.slot,
            SessionLog.player_name,
            SessionLog.mode,
            reported_mode.label("reported_mode"),
            SessionLog.summary,
            SessionLog.ended_by,
            SessionLog.created_at,
            SessionLog.updated_at,
        ).where(SessionLog.created_at > db.ago(f"-{days} days"))
        if search:
            matching = matching.where(
                or_(
                    SessionLog.room.contains(search, autoescape=True),
                    SessionLog.player_name.contains(search, autoescape=True),
                    SessionLog.match_id.contains(search, autoescape=True),
                )
            )
        if room:
            matching = matching.where(SessionLog.room == room)
        if match_id:
            matching = matching.where(SessionLog.match_id == match_id)
        if mode in ("rollback", "classic", "streaming"):
            matching = matching.where(reported_mode == mode)
        if has_desyncs == "true":
            matching = matching.where(db.json_field(SessionLog.summary, "$.desyncs") > 0)
        if player_name:
            matching = matching.where(SessionLog.player_name.contains(player_name, autoescape=True))

        total = await db.count(matching)
        visual_count = (
            select(func.count())
            .select_from(DesyncEvent)
            .where(DesyncEvent.match_id == SessionLog.match_id, DesyncEvent.vision_equal == 0)
            .correlate(SessionLog)
            .scalar_subquery()
            .label("visual_desync_count")
        )
        page = matching.add_columns(MatchMetrics.gameplay_diagnosis, visual_count).outerjoin(
            MatchMetrics, MatchMetrics.match_id == SessionLog.match_id
        )
        entries = await db.fetch(
            page.order_by(SessionLog.updated_at.desc(), SessionLog.id.desc()).limit(limit).offset(offset)
        )
        for entry in entries:
            if entry.get("summary") and isinstance(entry["summary"], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    entry["summary"] = json.loads(entry["summary"])
            if not entry.get("visual_desync_count"):
                entry.pop("visual_desync_count", None)

        return {"total": total, "entries": entries}

    @app.get("/admin/api/session-logs/{log_id}/summary")
    async def admin_session_log_summary(log_id: int, _auth: None = Depends(_require_admin)) -> dict:
        """Metadata only; do not select the legacy raw log or load any chunks."""
        rows = await db.fetch(
            select(
                MatchMetrics.gameplay_diagnosis,
                SessionLog.id,
                SessionLog.match_id,
                SessionLog.room,
                SessionLog.slot,
                SessionLog.player_name,
                SessionLog.mode,
                reported_session_mode().label("reported_mode"),
                SessionLog.summary,
                SessionLog.ended_by,
                SessionLog.created_at,
                SessionLog.updated_at,
            )
            .outerjoin(MatchMetrics, MatchMetrics.match_id == SessionLog.match_id)
            .where(SessionLog.id == log_id)
        )
        if not rows:
            raise HTTPException(status_code=404, detail="Session log not found")
        entry = rows[0]
        if isinstance(entry.get("summary"), str):
            with contextlib.suppress(json.JSONDecodeError):
                entry["summary"] = json.loads(entry["summary"])
        return entry

    @app.get("/admin/api/session-logs/{log_id}/client-events")
    async def admin_session_log_client_events(log_id: int, _auth: None = Depends(_require_admin)) -> dict:
        """The client events the detail endpoint bundles, without the session's
        log: tools/analyze_match.py already has the log from the export."""
        rows = await db.fetch(select(SessionLog.match_id, SessionLog.room).where(SessionLog.id == log_id))
        if not rows:
            raise HTTPException(status_code=404, detail="Session log not found")
        return {"client_events": await _client_events(rows[0].get("match_id"), rows[0].get("room"))}

    @app.get("/admin/api/session-logs/{log_id}")
    async def admin_session_log_detail(
        request: Request, log_id: int, _auth: None = Depends(_require_admin)
    ) -> Response:
        rows = await db.fetch(
            select(SessionLog, reported_session_mode().label("reported_mode")).where(SessionLog.id == log_id)
        )
        if not rows:
            raise HTTPException(status_code=404, detail="Session log not found")
        entry = rows[0]
        raw_log_data = entry.get("log_data")
        # `context` is cleared when a match's log moves to the archive
        # (src/log_archive.py); read it back from there.
        entry["context"] = await db.get_session_context(entry.get("match_id"), entry.get("slot"), entry.get("context"))
        for field in ("summary", "context"):
            if entry.get(field) and isinstance(entry[field], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    entry[field] = json.loads(entry[field])
        # log_data is now legacy full-blob entries (if any) plus appended
        # session_log_chunks — assembled here so the response shape (a plain
        # list of entries) is unchanged for callers.
        entry["log_data"] = await db.get_full_log_entries(entry.get("match_id"), entry.get("slot"), raw_log_data)

        # Bundle client events for the same match/room so the full picture
        # is visible in one API call (DC failures, WebRTC state, milestones).
        match_id = entry.get("match_id")
        entry["client_events"] = await _client_events(match_id, entry.get("room"))

        # Bundle vision desync verdicts for this match.
        if match_id:
            entry["desync_events"] = await db.fetch(_desync_verdicts(match_id).limit(200))
        else:
            entry["desync_events"] = []

        # Megabytes of JSON for a long match: rendered in a worker thread, not
        # by FastAPI on the event loop.
        return Response(await asyncio.to_thread(_detail_json, entry), media_type="application/json")

    @app.get("/admin/api/session-logs/{log_id}/export")
    async def admin_session_log_export(
        log_id: int,
        format: str = "jsonl",
        _auth: None = Depends(_require_admin),
    ) -> StreamingResponse:
        """Stream a session log's entries as newline-delimited JSON.

        Designed for analysis tools that load the data via Polars
        `pl.scan_ndjson` or DuckDB `read_json_auto` — line-oriented
        formats avoid loading the entire log_data array into memory
        on either side and let downstream tools push down filters and
        aggregations efficiently.

        Each line is one entry from `log_data` augmented with the
        parent session metadata (id, match_id, room, slot, player_name,
        mode) so the analyzer can do cross-peer joins without a second
        request. The first line is a metadata header marked
        `{"_kind":"meta", ...}` containing the session-level summary.
        """
        if format != "jsonl":
            raise HTTPException(status_code=400, detail="Only format=jsonl is supported")
        rows = await db.fetch(
            select(SessionLog, reported_session_mode().label("reported_mode")).where(SessionLog.id == log_id)
        )
        if not rows:
            raise HTTPException(status_code=404, detail="Session log not found")
        entry = rows[0]

        # log_data is legacy full-blob entries (if any) plus appended
        # session_log_chunks, streamed a page of chunks at a time and
        # serialized in worker threads. Done in one piece on the event loop,
        # a 19-minute match's export kept /health from answering for 5 s and
        # Render restarted the server. SQLite counts the chunks' entries for
        # the meta line and header, and the stream reads no chunk added after
        # the count. For a live log at its size cap, the count can exceed
        # what is streamed: the cap may delete counted chunks meanwhile.
        match_id, slot = entry.get("match_id"), entry.get("slot")
        legacy = await db.legacy_log_entries(match_id, entry.get("log_data"))
        stored, through_id = await db.count_log_entries(match_id, slot)
        entry_count = len(legacy) + stored

        summary = entry.get("summary") or "{}"
        if isinstance(summary, str):
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                summary = json.loads(summary)

        context_obj = await db.get_session_context(match_id, slot, entry.get("context")) or "{}"
        if isinstance(context_obj, str):
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                context_obj = json.loads(context_obj)

        meta = {
            "_kind": "meta",
            "id": entry.get("id"),
            "match_id": match_id,
            "room": entry.get("room"),
            "slot": slot,
            "player_name": entry.get("player_name"),
            "mode": entry.get("mode"),
            "reported_mode": entry.get("reported_mode"),
            "ended_by": entry.get("ended_by"),
            "created_at": str(entry.get("created_at")),
            "updated_at": str(entry.get("updated_at")),
            "summary": summary,
            "context": context_obj,
            "entry_count": entry_count,
        }

        # Stable per-line metadata included on every entry so the
        # downstream analyzer can group by match/peer without joining
        # back to the meta line.
        per_line_meta = {
            "session_id": entry.get("id"),
            "match_id": match_id,
            "slot": slot,
        }

        async def generate():
            yield (json.dumps(meta) + "\n").encode("utf-8")
            if legacy:
                yield await asyncio.to_thread(_jsonl_lines, legacy, per_line_meta)
            async for page in db.iter_chunk_entries(match_id, slot, through_id=through_id):
                lines = await asyncio.to_thread(_jsonl_lines, page, per_line_meta)
                if lines:
                    yield lines

        return StreamingResponse(
            generate(),
            media_type="application/x-ndjson",
            headers={
                "content-disposition": f'attachment; filename="session-{log_id}.jsonl"',
                "x-entry-count": str(entry_count),
            },
        )

    # ── Admin match metrics ───────────────────────────────────────────────
    # These endpoints read precomputed rows from the `match_metrics` table
    # so listings/detail stay cheap without re-parsing JSON log blobs on
    # every request.

    @app.get("/admin/api/matches")
    async def admin_matches_list(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        """List recently-rotated matches with their precomputed metrics."""
        days, limit, _ = _parse_admin_paging(request, default_days=7, default_limit=50, max_limit=200)

        rows = await db.fetch(
            select(MatchMetrics)
            .where(MatchMetrics.created_at > db.ago(f"-{days} days"))
            .order_by(MatchMetrics.created_at.desc())
            .limit(limit)
        )
        return {"matches": rows, "count": len(rows)}

    @app.get("/admin/api/matches/{match_id}")
    async def admin_match_detail(match_id: str, _auth: None = Depends(_require_admin)) -> dict:
        """Return one match's precomputed metrics row."""
        rows = await db.fetch(select(MatchMetrics).where(MatchMetrics.match_id == match_id))
        if not rows:
            # Fall back to prefix match so CLI tools can pass a short id.
            rows = await db.fetch(
                select(MatchMetrics).where(MatchMetrics.match_id.startswith(match_id, autoescape=True)).limit(1)
            )
        if not rows:
            raise HTTPException(status_code=404, detail="Match not rotated yet")
        return rows[0]

    # ── Admin input-audit diff (Option G) ────────────────────────────────
    # Pulls the delta-encoded input history from both peers of a given match
    # and diffs them. Each peer's history is assembled as
    #   local  = array of { f, b, lx, ly, cx, cy }
    #   remote = { slot: [ ... ] }
    # from its streamed audit records (db.get_input_audit), or, for matches
    # uploaded by older clients, from the whole audit in context.inputAudit.
    # "local" = inputs this peer generated. "remote" = inputs this peer
    # received from each other peer. For a 2-player match, peer 0's local
    # should equal peer 1's remote[0], and peer 1's local should equal
    # peer 0's remote[1]. Both streams are normalized first (see
    # normalize below) and each received change may land anywhere in the
    # sender's run of that value (see the diff loop), so arrival order
    # doesn't count; if they still don't match, the input protocol is
    # dropping or corrupting inputs — the emulator determinism hypothesis
    # is wrong.
    def _audit_from_records(records: list) -> dict | None:
        """The {local, remote} audit shape from streamed records (s='L' or a slot)."""
        if not records:
            return None
        audit: dict = {"local": [], "remote": {}}
        for r in records:
            if not isinstance(r, dict):
                continue
            entry = {k: r.get(k) for k in ("f", "b", "lx", "ly", "cx", "cy")}
            if r.get("s") == "L":
                audit["local"].append(entry)
            else:
                audit["remote"].setdefault(str(r.get("s")), []).append(entry)
        return audit

    @app.get("/admin/api/input-audit/{match_id}")
    async def admin_input_audit(match_id: str, _auth: None = Depends(_require_admin)) -> dict:
        rows = await db.fetch(
            select(SessionLog.slot, SessionLog.player_name, SessionLog.context)
            .where(SessionLog.match_id == match_id)
            .order_by(SessionLog.slot)
        )
        if not rows:
            raise HTTPException(status_code=404, detail="No session logs for match")

        peers: dict = {}
        for row in rows:
            ctx = await db.get_session_context(match_id, row.get("slot"), row.get("context")) or "{}"
            if isinstance(ctx, str):
                try:
                    ctx = json.loads(ctx)
                except json.JSONDecodeError:
                    ctx = {}
            audit = _audit_from_records(await db.get_input_audit(match_id, row["slot"]))
            if audit is None:
                audit = ctx.get("inputAudit") if isinstance(ctx, dict) else None
            peers[row["slot"]] = {
                "player_name": row.get("player_name"),
                "audit": audit,
            }

        value_keys = ("b", "lx", "ly", "cx", "cy")

        def frame_of(e):
            # Records come from clients: a non-integer frame counts as 0.
            f = e.get("f")
            return f if isinstance(f, int) else 0

        def normalize(entries):
            # Receivers record remote inputs in arrival order, deduped only
            # against the last recorded value. Inputs also ride the unordered
            # rollback-input DC, so one late packet adds a stale "change"
            # back to the older value and then the newer one again, shifting
            # every later index. Sort by frame (stable) and drop records that
            # repeat the previous value: one record per real change. The
            # sender's stream goes through the same step.
            ordered = sorted((e for e in entries if isinstance(e, dict)), key=frame_of)
            out = []
            for e in ordered:
                if out and all(out[-1].get(k) == e.get(k) for k in value_keys):
                    continue
                out.append(e)
            return out

        diffs = []
        for sender_slot, sender in peers.items():
            sender_audit = sender.get("audit") or {}
            sender_local = normalize(sender_audit.get("local") or [])
            for receiver_slot, receiver in peers.items():
                if receiver_slot == sender_slot:
                    continue
                receiver_audit = receiver.get("audit") or {}
                remote_map = receiver_audit.get("remote") or {}
                receiver_remote = normalize(remote_map.get(str(sender_slot)) or remote_map.get(sender_slot) or [])
                # The server caps each peer's audit by dropping its oldest
                # chunks, so two histories can start at different frames:
                # compare them from the later start. The sender keeps the
                # record in effect at that frame, so a receiver change
                # recorded past the sender's change frame still has its run.
                from_frame = max((frame_of(h[0]) for h in (sender_local, receiver_remote) if h), default=0)
                run_start = max((frame_of(e) for e in sender_local if frame_of(e) <= from_frame), default=from_frame)
                sender_cmp = [e for e in sender_local if frame_of(e) >= run_start]
                receiver_cmp = [e for e in receiver_remote if frame_of(e) >= from_frame]
                min_len = min(len(sender_cmp), len(receiver_cmp))
                mismatches = []
                late_matches = 0
                for i in range(min_len):
                    sent, got = sender_cmp[i], receiver_cmp[i]
                    # Values must match exactly; the frame may land anywhere
                    # in the sender's run of that value, from its change
                    # frame up to the next change. When the change frame's
                    # packet arrives after a later one with the same value,
                    # the client drops it as a repeat and records the later
                    # frame, though the input applied was the sender's. A
                    # change that really reached the receiver late (old value
                    # still at the change frame) leaves the same records, so
                    # matches past the change frame are counted, not hidden.
                    run_end = frame_of(sender_cmp[i + 1]) if i + 1 < len(sender_cmp) else None
                    in_run = frame_of(sent) <= frame_of(got) and (run_end is None or frame_of(got) < run_end)
                    if in_run and all(sent.get(k) == got.get(k) for k in value_keys):
                        if frame_of(got) > frame_of(sent):
                            late_matches += 1
                        continue
                    mismatches.append({"index": i, "sender": sent, "receiver": got})
                    if len(mismatches) >= 20:
                        break
                verdict = "IDENTICAL"
                if mismatches:
                    verdict = "MISMATCH"
                elif len(sender_cmp) != len(receiver_cmp):
                    verdict = "PARTIAL"
                diffs.append(
                    {
                        "sender_slot": sender_slot,
                        "receiver_slot": receiver_slot,
                        "sender_entries": len(sender_local),
                        "receiver_entries": len(receiver_remote),
                        "from_frame": from_frame,
                        "compared": min_len,
                        "mismatch_count": len(mismatches),
                        "late_matches": late_matches,
                        "first_mismatches": mismatches[:20],
                        "verdict": verdict,
                    }
                )

        return {
            "match_id": match_id,
            "peer_count": len(peers),
            "peers": {
                s: {
                    "player_name": p["player_name"],
                    "local_entries": len((p.get("audit") or {}).get("local") or []),
                    "remote_entries": {
                        k: len(v or []) for k, v in ((p.get("audit") or {}).get("remote") or {}).items()
                    },
                }
                for s, p in peers.items()
            },
            "diffs": diffs,
        }

    # ── Admin client events API ──────────────────────────────────────────

    @app.get("/admin/api/client-events")
    async def admin_client_events_list(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        evt_type = request.query_params.get("type")
        room = request.query_params.get("room")
        days, limit, offset = _parse_admin_paging(request)

        matching = select(ClientEvent).where(ClientEvent.created_at > db.ago(f"-{days} days"))
        if evt_type and evt_type in _ADMIN_EVENT_TYPES:
            matching = matching.where(ClientEvent.type == evt_type)
        if room:
            matching = matching.where(ClientEvent.room == room)

        total = await db.count(matching)
        entries = await db.fetch(matching.order_by(ClientEvent.created_at.desc()).limit(limit).offset(offset))
        for entry in entries:
            if entry.get("meta") and isinstance(entry["meta"], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    entry["meta"] = json.loads(entry["meta"])
        return {"total": total, "entries": entries}

    @app.get("/admin/api/client-events/{event_id}")
    async def admin_client_event_detail(request: Request, event_id: int, _auth: None = Depends(_require_admin)) -> dict:
        rows = await db.fetch(select(ClientEvent).where(ClientEvent.id == event_id))
        if not rows:
            raise HTTPException(status_code=404, detail="Client event not found")
        entry = rows[0]
        if entry.get("meta") and isinstance(entry["meta"], str):
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                entry["meta"] = json.loads(entry["meta"])
        return entry

    # ── Admin feedback API ───────────────────────────────────────────────

    @app.get("/admin/api/feedback")
    async def admin_feedback_list(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        category = request.query_params.get("category")
        days, limit, offset = _parse_admin_paging(request)

        matching = select(Feedback).where(Feedback.created_at > db.ago(f"-{days} days"))
        if category and category in ("bug", "feature", "general"):
            matching = matching.where(Feedback.category == category)

        total = await db.count(matching)
        entries = await db.fetch(matching.order_by(Feedback.created_at.desc()).limit(limit).offset(offset))
        # Parse context JSON strings back to dicts for the response
        for entry in entries:
            if entry.get("context") and isinstance(entry["context"], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    entry["context"] = json.loads(entry["context"])
        return {"total": total, "entries": entries}

    @app.get("/admin/api/feedback/{feedback_id}")
    async def admin_feedback_single(request: Request, feedback_id: int, _auth: None = Depends(_require_admin)) -> dict:
        rows = await db.fetch(select(Feedback).where(Feedback.id == feedback_id))
        if not rows:
            raise HTTPException(status_code=404, detail="Feedback not found")
        entry = rows[0]
        if entry.get("context") and isinstance(entry["context"], str):
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                entry["context"] = json.loads(entry["context"])
        return entry

    # ── Session timeline (P0-1 reliability telemetry) ────────────────────
    # Returns all client_events for a single session (correlated by room and
    # match_id) in chronological order. Consumed by the admin session detail
    # view to render the per-session funnel checklist + event timeline.
    # See docs/superpowers/specs/2026-04-07-reliability-funnel-telemetry-design.md

    @app.get("/admin/api/session-timeline")
    async def admin_session_timeline(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        match_id = request.query_params.get("match_id")
        room = request.query_params.get("room")
        if not match_id and not room:
            raise HTTPException(status_code=400, detail="match_id or room required")

        # A session's events span both pre-game (keyed by room, no match_id in
        # meta) and in-game (match_id present in meta). We union both paths so
        # the timeline shows the full sequence from room_created through
        # milestone_reached plus any failure events.
        rows = await db.fetch(
            select(
                ClientEvent.id,
                ClientEvent.type,
                ClientEvent.message,
                ClientEvent.meta,
                ClientEvent.room,
                ClientEvent.slot,
                ClientEvent.created_at,
            )
            .where(_events_of(match_id, room))
            .order_by(ClientEvent.created_at, ClientEvent.id)
            .limit(500)
        )
        # Parse meta JSON for client consumption; tolerate malformed rows.
        for row in rows:
            if row.get("meta") and isinstance(row["meta"], str):
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    row["meta"] = json.loads(row["meta"])
        return {"events": rows, "count": len(rows)}

    # ── Screenshot routes ──────────────────────────────────────────────────

    @app.get("/admin/api/screenshots/{match_id}/frame")
    async def admin_screenshot_frame(
        match_id: str,
        frame: int | None = Query(default=None, ge=0, le=2**53 - 1),
        _auth: None = Depends(_require_admin),
    ) -> dict:
        return {"matchId": match_id, **await db.get_screenshot_frame(match_id, frame)}

    @app.get("/admin/api/screenshots/{match_id}")
    async def admin_screenshots_list(request: Request, match_id: str, _auth: None = Depends(_require_admin)) -> dict:
        """List all screenshots for a given match (metadata only, no blobs)."""
        screenshots = await db.get_screenshots(match_id)
        return {"matchId": match_id, "screenshots": screenshots}

    def _vision_capture_evidence(row: dict) -> tuple[int | None, list[int]]:
        # Vision compares the first two submitted pictures, not the suspected
        # frame. Historical rows and postmortems may not have exact frame tags.
        # These are client-reported labels, not authenticated player identities.
        try:
            peers = json.loads(row.pop("capture_evidence") or "null")
        except (TypeError, ValueError):
            return None, []
        if not isinstance(peers, list) or len(peers) < 2 or not all(isinstance(p, dict) for p in peers[:2]):
            return None, []
        first, second = peers[:2]
        frame = first.get("captured_frame")
        slots = [first.get("slot"), second.get("slot")]
        if (
            type(frame) is not int
            or frame < row["frame"]
            or type(second.get("captured_frame")) is not int
            or second["captured_frame"] != frame
            or any(type(slot) is not int or not 0 <= slot < 4 for slot in slots)
            or slots[0] == slots[1]
        ):
            return None, []
        return frame, slots

    @app.get("/admin/api/desync-events")
    async def admin_desync_events(request: Request, _auth: None = Depends(_require_admin)) -> dict:
        """List vision-validated desync events for a match."""
        match_id = request.query_params.get("match_id", "")
        if not match_id:
            raise HTTPException(status_code=400, detail="match_id required")
        verdicts = _desync_verdicts(match_id)
        compact = request.query_params.get("compact") == "true"
        if compact:
            verdicts = verdicts.with_only_columns(
                DesyncEvent.frame, DesyncEvent.vision_equal, DesyncEvent.vision_confidence
            )
        else:
            verdicts = verdicts.add_columns(DesyncEvent.match_id)
        verdicts = verdicts.add_columns(DesyncEvent.hashes_json.label("capture_evidence"))
        rows = await db.fetch(verdicts)
        for row in rows:
            row["captured_frame"], row["capture_slots"] = _vision_capture_evidence(row)
        # DB fetches return raw SQLite 0/1 rather than SQLAlchemy-coerced booleans.
        for row in rows:
            equal = row["vision_equal"]
            row["vision_equal"] = bool(equal) if equal in (0, 1) else None
        return {
            "match_id": match_id,
            "events": rows,
            "count": len(rows),
        }

    @app.get("/admin/api/screenshots/img/{screenshot_id}")
    async def admin_screenshot_image(
        request: Request, screenshot_id: int, _auth: None = Depends(_require_admin)
    ) -> Response:
        """Serve a single screenshot JPEG from the database (header auth only)."""
        data = await db.get_screenshot_data(screenshot_id)
        if not data:
            raise HTTPException(status_code=404, detail="Screenshot not found")
        return Response(content=data, media_type="image/jpeg")

    # ── OG card routes ────────────────────────────────────────────────────

    _web_dir = Path(os.path.dirname(__file__)).parent.parent.parent / "web"
    _play_html: str | None = None
    _index_html: str | None = None
    _join_html: str | None = None

    def _get_play_html() -> str:
        nonlocal _play_html
        if _play_html is None:
            _play_html = (_web_dir / "play.html").read_text()
        return _play_html

    def _get_index_html() -> str:
        nonlocal _index_html
        if _index_html is None:
            _index_html = (_web_dir / "index.html").read_text()
        return _index_html

    def _get_join_html() -> str:
        nonlocal _join_html
        if _join_html is None:
            _join_html = (_web_dir / "join.html").read_text()
        return _join_html

    def _owner_name(room) -> str:  # noqa: ANN001
        """Get room owner's display name."""
        for p in room.players.values():
            if p.get("socketId") == room.owner:
                return p.get("playerName", room.room_name)
        return room.room_name

    @app.get("/privacy")
    @app.get("/privacy.html")
    def privacy_page() -> Response:
        return Response(content=(_web_dir / "privacy.html").read_text(), media_type="text/html")

    def _is_public_og_room(room) -> bool:  # noqa: ANN001
        """Only listed, unpassworded, non-expired rooms may enrich OG previews."""
        return bool(room and room.listed and not room.password and not host_return_expired(room))

    @app.get("/play.html")
    def play_page(request: Request) -> Response:
        room_id = request.query_params.get("room")
        spectate = request.query_params.get("spectate") == "1"
        host = _validated_host(request)
        game_hint = request.query_params.get("game")
        # Treat query params as untrusted: only feed room_id/game_id into OG
        # tag builders if they pass the same alnum format the signaling layer
        # enforces. Private, passworded, expired, and missing rooms all share
        # the miss budget and generic tags so OG cannot leak or enumerate them.
        valid_room = bool(room_id and _PUBLIC_ROOM_ID_RE.match(room_id))
        valid_game = bool(game_hint and _PUBLIC_GAME_ID_RE.match(game_hint))
        safe_game = game_hint if valid_game else None
        room = rooms.get(room_id) if valid_room else None
        if room and _is_public_og_room(room):
            game_id = room.game_id or safe_game
            tags = build_og_tags(
                host, room_id, _owner_name(room), game_id, spectate, image_url=_live_card_url(host, room_id, room)
            )
        else:
            if valid_room and not check_ip(_client_ip(request), "room-lookup-miss"):
                return Response(content="Rate limited", status_code=429, media_type="text/plain")
            tags = build_og_tags(host)
        html = inject_og_tags(_get_play_html(), tags)
        html = _inject_kn_config(
            html,
            rom_sharing_enabled=feature_enabled_for_host(rom_sharing_raw(), host),
            training_notice_version=training_consent.NOTICE_VERSION if training_consent.enabled() else 0,
            neural_predictor=None if spectate else _neural_predictor_model(),
        )
        return Response(content=html, media_type="text/html")

    @app.get("/join")
    def join_page(request: Request) -> Response:
        """Invite page (landing-design §7.2 M2). Static HTML; the room's link
        preview tags are filled in here only for listed, unpassworded rooms."""
        room_id = request.query_params.get("room")
        spectate = request.query_params.get("spectate") == "1"
        host = _validated_host(request)
        valid_room = bool(room_id and _PUBLIC_ROOM_ID_RE.match(room_id))
        room = rooms.get(room_id) if valid_room else None
        if room and _is_public_og_room(room):
            tags = build_og_tags(
                host,
                room_id,
                _owner_name(room),
                room.game_id,
                spectate,
                image_url=_live_card_url(host, room_id, room),
                join_page=True,
            )
        else:
            if valid_room and not check_ip(_client_ip(request), "room-lookup-miss"):
                return Response(content="Rate limited", status_code=429, media_type="text/plain")
            tags = build_og_tags(host)
        html = inject_og_tags(_get_join_html(), tags)
        return Response(content=html, media_type="text/html")

    @app.get("/")
    def index_page(request: Request) -> Response:
        host = _validated_host(request)
        tags = build_og_tags(host)
        html = inject_og_tags(_get_index_html(), tags)
        html = html.replace("https://__KN_HOST__/", f"https://{html_lib.escape(host, quote=True)}/")
        return Response(content=html, media_type="text/html")

    return app
