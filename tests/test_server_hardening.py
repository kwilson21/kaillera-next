"""Regression tests for Phase 1 server security, concurrency, and middleware hardening.

Covers:
  - C1: Room-bound reconnect tokens & cross-room leave before reconnect
  - C2/H2: Removed /api/desync-vision and /api/cache(d)-state endpoints
  - C3: Bounded LRU rate-limit table, per-event cleanup, IPv6 /64 bucketing, TRUSTED_PROXY_IPS
  - H1/M8: form-action 'self' CSP, ErrorPageMiddleware innermost, latin-1 Accept, no dup Cache-Control
  - H3: Role/slot-scoped upload tokens, claim/release-slot re-emit, authenticated room on client-event
  - H4: Admin screenshot image auth via _require_admin (rate-limited, no ?key= query auth)
  - H5: start-game/end-game rate limits & authenticated-only feedback retention pinning
  - H6/M9/M11/M15: Non-blocking DB audit in _leave, slot-None rejection, admin paging/validation, spectator guards
  - H7: Cancelled waiter in db.append_session_flush does not leak _append_lock_refcounts
"""

from __future__ import annotations

import asyncio
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[1]


def _run(coro):
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(lambda: asyncio.run(coro)).result()


# ── C1: Room-bound reconnect tokens ──────────────────────────────────────────


def test_c1_cross_room_reconnect_token_cannot_hijack_victim_room(monkeypatch):
    """A reconnect-token minted for (pid, TEMP1) must never authenticate on ROOM1."""
    from src.api import signaling
    from src.api.payloads import JoinRoomPayload, OpenRoomPayload

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    monkeypatch.setattr(signaling, "_sid_host", {"sid-host": "example", "sid-attacker": "example"})
    monkeypatch.setattr(signaling, "check", lambda sid, event: True)
    emitted: list[tuple[str, dict, dict]] = []

    async def fake_emit(event, data=None, **kw):
        emitted.append((event, data, kw))

    async def scenario():
        with (
            patch.object(signaling.sio, "emit", new=AsyncMock(side_effect=fake_emit)),
            patch.object(signaling.sio, "enter_room", new=AsyncMock()),
            patch.object(signaling.sio, "leave_room", new=AsyncMock()),
            patch.object(signaling.state, "save_room", new=AsyncMock()),
            patch.object(signaling.state, "delete_room", new=AsyncMock()),
            patch.object(signaling.db, "insert_client_event", new=AsyncMock()),
            patch.object(signaling.db, "set_session_ended", new=AsyncMock()),
        ):
            # Host opens ROOM1 with password
            err = await signaling._open_room_locked(
                "sid-host",
                OpenRoomPayload(
                    extra={"sessionid": "ROOM1", "persistentId": "host-pid"},
                    password="secret",
                ),
            )
            assert err is None
            signaling.rooms["ROOM1"].status = "playing"
            signaling.rooms["ROOM1"].match_id = "match-live"

            # Attacker opens throwaway room TEMP1 using victim's persistentId
            err = await signaling._open_room_locked(
                "sid-attacker",
                OpenRoomPayload(extra={"sessionid": "TEMP1", "persistentId": "host-pid"}),
            )
            assert err is None
            forged_token = next(
                data["token"]
                for event, data, kw in emitted
                if event == "reconnect-token" and kw.get("to") == "sid-attacker"
            )
            assert signaling.verify_reconnect_token("TEMP1", "host-pid", forged_token) is True
            assert signaling.verify_reconnect_token("ROOM1", "host-pid", forged_token) is False

            # Attempt open-room takeover with fresh=True on ROOM1 -> rejected
            takeover_err = await signaling._open_room_locked(
                "sid-attacker",
                OpenRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "host-pid",
                        "reconnectToken": forged_token,
                        "fresh": True,
                    }
                ),
            )
            assert takeover_err == "Invalid reconnect token"

            # Attempt join-room takeover on ROOM1 -> rejected
            join_err, join_ack = await signaling._join_room_locked(
                "sid-attacker",
                JoinRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "host-pid",
                        "reconnectToken": forged_token,
                    }
                ),
            )
            assert join_err == "Invalid reconnect token"
            assert join_ack is None

            # Legitimate host still owns ROOM1 and the match is untouched
            room = signaling.rooms["ROOM1"]
            assert room.owner == "sid-host"
            assert room.status == "playing"
            assert room.match_id == "match-live"

    _run(scenario())


def test_c1_reconnect_leaves_previous_room_first(monkeypatch):
    """If a socket is currently in ROOM2 and reconnects to ROOM1, it leaves ROOM2 first."""
    from src.api import signaling
    from src.api.payloads import JoinRoomPayload

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    monkeypatch.setattr(signaling, "_sid_host", {"sid-a": "example", "sid-b": "example"})

    r1 = signaling.Room(owner="sid-host1", room_name="R1", game_id="ssb64", password=None, max_players=4)
    r1.players["pid-me"] = {"socketId": "sid-old", "playerName": "Me"}
    r1.slots[0] = "pid-me"
    r2 = signaling.Room(owner="sid-b", room_name="R2", game_id="ssb64", password=None, max_players=4)
    r2.players["pid-other"] = {"socketId": "sid-b", "playerName": "Other"}
    r2.slots[0] = "pid-other"
    signaling.rooms["ROOM1"] = r1
    signaling.rooms["ROOM2"] = r2
    signaling._sid_to_room["sid-b"] = ("ROOM2", "pid-other", False)

    token = signaling.make_reconnect_token("ROOM1", "pid-me")

    async def scenario():
        with (
            patch.object(signaling.sio, "emit", new=AsyncMock()),
            patch.object(signaling.sio, "enter_room", new=AsyncMock()),
            patch.object(signaling.sio, "leave_room", new=AsyncMock()),
            patch.object(signaling.state, "save_room", new=AsyncMock()),
            patch.object(signaling.state, "delete_room", new=AsyncMock()),
            patch.object(signaling.db, "insert_client_event", new=AsyncMock()),
            patch.object(signaling.db, "set_session_ended", new=AsyncMock()),
        ):
            err, _ack = await signaling._join_room_locked(
                "sid-b",
                JoinRoomPayload(extra={"sessionid": "ROOM1", "persistentId": "pid-me", "reconnectToken": token}),
            )
            assert err is None
            assert "ROOM2" not in signaling.rooms
            assert signaling._sid_to_room["sid-b"] == ("ROOM1", "pid-me", False)

    _run(scenario())


# ── C3: Rate-limit LRU eviction, per-event cleanup, IPv6 /64, trusted proxies ─


def test_c3_lru_eviction_does_not_lock_out_new_ips(monkeypatch):
    from collections import OrderedDict

    from src import ratelimit

    monkeypatch.setattr(ratelimit, "_disabled", False)
    monkeypatch.setattr(ratelimit, "_counters", OrderedDict())
    monkeypatch.setattr(ratelimit, "_MAX_TRACKED_IPS", 5)

    for i in range(10):
        assert ratelimit.check_ip(f"198.51.100.{i + 1}", "board") is True
    assert len(ratelimit._counters) == 5
    # New IP is admitted; oldest tracked IPs were evicted
    assert "198.51.100.1" not in ratelimit._counters
    assert "198.51.100.10" in ratelimit._counters


def test_c3_cleanup_uses_per_event_window(monkeypatch):
    from collections import OrderedDict

    from src import ratelimit

    monkeypatch.setattr(ratelimit, "_disabled", False)
    monkeypatch.setattr(ratelimit, "_counters", OrderedDict())
    now = [10_000.0]
    monkeypatch.setattr(ratelimit.time, "monotonic", lambda: now[0])

    assert ratelimit.check_ip("203.0.113.10", "board") is True
    assert ratelimit.check_ip("203.0.113.11", "feedback") is True

    # Advance 120s: board (60s window) must be pruned even though feedback is 3600s
    now[0] += 120.0
    ratelimit.cleanup()
    assert "203.0.113.10" not in ratelimit._counters
    assert "203.0.113.11" in ratelimit._counters


def test_c3_ipv6_addresses_in_same_slash64_share_bucket(monkeypatch):
    from collections import OrderedDict, defaultdict

    from src import ratelimit

    monkeypatch.setattr(ratelimit, "_disabled", False)
    monkeypatch.setattr(ratelimit, "_counters", OrderedDict())
    monkeypatch.setattr(ratelimit, "_connections", defaultdict(int))
    monkeypatch.setattr(ratelimit, "_sid_ip", {})

    # open-room limit is 5 per 60s
    for i in range(5):
        assert ratelimit.check_ip(f"2001:db8:abcd:1::{i + 1:x}", "open-room") is True
    # 6th address in the same /64 must be rate-limited
    assert ratelimit.check_ip("2001:db8:abcd:1::ffff", "open-room") is False
    # Different /64 is unaffected
    assert ratelimit.check_ip("2001:db8:abcd:2::1", "open-room") is True


def test_c3_untrusted_proxy_cannot_spoof_forwarding_headers(monkeypatch):
    from types import SimpleNamespace

    from src import ratelimit

    monkeypatch.setattr(ratelimit, "_ON_RENDER", False)
    monkeypatch.setattr(ratelimit, "_PROXY_SECRET", "")
    monkeypatch.delenv("TRUST_CF_CONNECTING_IP", raising=False)

    untrusted = SimpleNamespace(
        headers={"cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "5.6.7.8"},
        client=SimpleNamespace(host="203.0.113.99"),
    )
    loopback_cf_only = SimpleNamespace(
        headers={"cf-connecting-ip": "1.2.3.4"},
        client=SimpleNamespace(host="127.0.0.1"),
    )
    loopback_xff = SimpleNamespace(
        headers={"cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9, 9.8.7.6, 127.0.0.1"},
        client=SimpleNamespace(host="::1"),
    )

    # Default (TRUSTED_PROXY_IPS unset): only loopback is trusted; remote peers cannot spoof;
    # CF-Connecting-IP is ignored unless TRUST_CF_CONNECTING_IP=1; XFF picks rightmost untrusted hop.
    monkeypatch.delenv("TRUSTED_PROXY_IPS", raising=False)
    assert ratelimit.extract_ip(untrusted) == "203.0.113.99"
    assert ratelimit.extract_ip(loopback_cf_only) == "127.0.0.1"
    assert ratelimit.extract_ip(loopback_xff) == "9.8.7.6"

    # Explicit TRUST_CF_CONNECTING_IP=1 honors CF-Connecting-IP behind trusted proxy
    monkeypatch.setenv("TRUST_CF_CONNECTING_IP", "1")
    assert ratelimit.extract_ip(loopback_cf_only) == "1.2.3.4"
    monkeypatch.delenv("TRUST_CF_CONNECTING_IP", raising=False)

    # Explicit TRUSTED_PROXY_IPS allowlist
    monkeypatch.setenv("TRUSTED_PROXY_IPS", "127.0.0.1")
    assert ratelimit.extract_ip(untrusted) == "203.0.113.99"
    assert ratelimit.extract_ip(loopback_xff) == "::1"

    invalid = SimpleNamespace(
        headers={"x-forwarded-for": "not-an-ip"},
        client=SimpleNamespace(host="127.0.0.1"),
    )
    assert ratelimit.extract_ip(invalid) == "127.0.0.1"

    # Explicit opt-in wildcard uses rightmost XFF hop (not spoofed leftmost or CF header)
    monkeypatch.setenv("TRUSTED_PROXY_IPS", "*")
    assert ratelimit.extract_ip(untrusted) == "5.6.7.8"

    # IPv4-mapped IPv6 addresses unwrap to distinct IPv4 buckets instead of collapsing to ::/64
    assert ratelimit._bucket_key("::ffff:192.0.2.1") == "192.0.2.1"
    assert ratelimit._bucket_key("::ffff:198.51.100.2") == "198.51.100.2"


# ── H1 / H2 / C2 / M8: CSP, removed routes, ErrorPageMiddleware, Cache-Control ─


def test_h1_m8_csp_error_middleware_and_removed_routes(monkeypatch):
    from src.api import app as appmod

    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    client = TestClient(appmod.create_app())

    assert "form-action 'self'" in appmod.SecurityHeadersMiddleware._CSP_STRICT
    assert "form-action 'self'" in appmod.SecurityHeadersMiddleware._CSP_LANDING

    # Removed endpoints (C2 / H2)
    assert client.post("/api/desync-vision", json={}).status_code == 404
    assert client.get("/api/cached-state/abcdef1234567890").status_code == 404
    assert client.post("/api/cache-state/abcdef1234567890", content=b"x").status_code == 404

    # M8: 404 HTML error page keeps security headers & cache-busted error.js
    r404 = client.get("/does-not-exist", headers={"Accept": "text/html"})
    assert r404.status_code == 404
    assert "content-security-policy" in r404.headers
    assert "form-action 'self'" in r404.headers["content-security-policy"]
    assert r404.headers["x-content-type-options"] == "nosniff"
    assert "/static/error.js?v=" in r404.text
    assert "<script>" not in r404.text

    # M8: Non-UTF-8 (latin-1) Accept header does not 500 in ErrorPageMiddleware
    async def _call_latin1() -> int:
        sent: list[dict] = []

        async def _inner(_scope, _receive, send):
            await send({"type": "http.response.start", "status": 404, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        async def _send(msg):
            sent.append(msg)

        mw = appmod.ErrorPageMiddleware(_inner, "<html>{{CODE}}</html>")
        scope = {"type": "http", "path": "/missing", "headers": [(b"accept", b"text/html; q=\xff")]}
        await mw(scope, AsyncMock(), _send)
        return sent[0]["status"]

    assert _run(_call_latin1()) == 404

    # M8: /api/rom-hashes does not emit duplicate Cache-Control headers
    r_roms = client.get("/api/rom-hashes")
    assert r_roms.status_code == 200
    cc_values = r_roms.headers.get_list("cache-control")
    assert cc_values == ["public, max-age=3600"]

    # M8: web/error.html has no inline <script> blocks
    error_html = (REPO_ROOT / "web" / "error.html").read_text()
    assert re.search(r"<script(?![^>]*\bsrc=)[^>]*>", error_html) is None
    assert (REPO_ROOT / "web" / "static" / "error.js").is_file()


# ── H3: Scoped upload tokens & authenticated client-event room ───────────────


def test_h3_session_log_rejects_spectator_and_wrong_slot(monkeypatch):
    import src.db as db
    from src.api import app as appmod
    from src.api.signaling import Room, make_upload_token

    room = Room(owner="sid-h", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.status = "playing"
    room.match_id = "m-123"
    monkeypatch.setitem(appmod.rooms, "ROOM1", room)
    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    monkeypatch.setattr(db, "append_session_flush", AsyncMock(return_value={"lastSeq": 0, "auditLastSeq": -1}))
    monkeypatch.setattr(db, "session_log_busy", lambda m, s: False)
    client = TestClient(appmod.create_app())

    spec_tok = make_upload_token("ROOM1", persistent_id="pid-s", role="spectator", slot=None)
    p1_tok = make_upload_token("ROOM1", persistent_id="pid-p1", role="player", slot=1)

    body = {"matchId": "m-123", "slot": 0, "entries": [], "epoch": "e1"}

    # Spectator cannot upload session logs
    r_spec = client.post(f"/api/session-log?room=ROOM1&token={spec_tok}", json=body)
    assert r_spec.status_code == 403

    # Player in slot 1 cannot upload logs for slot 0
    r_cross = client.post(f"/api/session-log?room=ROOM1&token={p1_tok}", json=body)
    assert r_cross.status_code == 403

    # Player in slot 1 succeeds for slot 1
    r_ok = client.post(f"/api/session-log?room=ROOM1&token={p1_tok}", json={**body, "slot": 1})
    assert r_ok.status_code == 200


def test_h3_client_event_binds_room_to_authenticated_query_param(monkeypatch):
    import src.db as db
    from src.api import app as appmod
    from src.api.signaling import make_upload_token

    stored = AsyncMock(return_value=1)
    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    monkeypatch.setitem(appmod.rooms, "ROOMA", object())
    monkeypatch.setattr(db, "insert_client_event", stored)
    client = TestClient(appmod.create_app())

    tok = make_upload_token("ROOMA", persistent_id="pid-1", role="player", slot=0)
    r = client.post(
        f"/api/client-event?room=ROOMA&token={tok}",
        json={"type": "desync", "room": "ROOMB", "msg": "spoofed"},
    )
    assert r.status_code == 200
    assert stored.await_args.args[0]["room"] == "ROOMA"


def test_h3_claim_and_release_slot_reemit_scoped_upload_token(monkeypatch):
    from src.api import signaling
    from src.api.payloads import ClaimSlotPayload

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    monkeypatch.setattr(signaling, "check", lambda sid, event: True)

    room = signaling.Room(owner="sid-host", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.players["pid-host"] = {"socketId": "sid-host", "playerName": "Host"}
    room.slots[0] = "pid-host"
    room.spectators["pid-spec"] = {"socketId": "sid-spec", "playerName": "Spec"}
    signaling.rooms["ROOM1"] = room
    signaling._sid_to_room["sid-host"] = ("ROOM1", "pid-host", False)
    signaling._sid_to_room["sid-spec"] = ("ROOM1", "pid-spec", True)

    emitted: list[tuple[str, dict, dict]] = []

    async def fake_emit(event, data=None, **kw):
        emitted.append((event, data, kw))

    async def scenario():
        with (
            patch.object(signaling.sio, "emit", new=AsyncMock(side_effect=fake_emit)),
            patch.object(signaling.state, "save_room", new=AsyncMock()),
        ):
            assert await signaling._claim_slot_locked("sid-spec", ClaimSlotPayload(slot=1)) is None
            claim_tok = next(d["token"] for e, d, kw in emitted if e == "upload-token" and kw.get("to") == "sid-spec")
            claims = signaling.verify_upload_token_claims("ROOM1", claim_tok)
            assert claims is not None and claims["role"] == "player" and claims["slot"] == 1

            emitted.clear()
            assert await signaling._release_slot_locked("sid-spec") is None
            rel_tok = next(d["token"] for e, d, kw in emitted if e == "upload-token" and kw.get("to") == "sid-spec")
            claims2 = signaling.verify_upload_token_claims("ROOM1", rel_tok)
            assert claims2 is not None and claims2["role"] == "spectator" and claims2.get("slot") is None

    _run(scenario())


# ── H4: Admin screenshot image auth & rate limiting ──────────────────────────


def test_h4_admin_screenshot_img_requires_header_and_rate_limits(monkeypatch):
    import src.db as db
    from src.api import app as appmod

    monkeypatch.setenv("ADMIN_KEY", "top-secret-admin-key")
    monkeypatch.setattr(db, "get_screenshot_data", AsyncMock(return_value=b"\xff\xd8jpeg"))
    calls = {"n": 0}

    def limit_after_two(ip, event):
        if event == "admin":
            calls["n"] += 1
            return calls["n"] <= 2
        return True

    monkeypatch.setattr(appmod, "check_ip", limit_after_two)
    client = TestClient(appmod.create_app())

    # Query-string ?key= is no longer accepted
    r_query = client.get("/admin/api/screenshots/img/1?key=top-secret-admin-key")
    assert r_query.status_code == 401

    # Header auth works
    r_hdr = client.get("/admin/api/screenshots/img/1", headers={"x-admin-key": "top-secret-admin-key"})
    assert r_hdr.status_code == 200
    assert r_hdr.content == b"\xff\xd8jpeg"

    # 3rd request hits admin rate limit
    r_rl = client.get("/admin/api/screenshots/img/1", headers={"x-admin-key": "wrong"})
    assert r_rl.status_code == 429


# ── H5: start-game/end-game rate limit & feedback retention pinning ──────────


def test_h5_start_and_end_game_are_rate_limited(monkeypatch):
    from src.api import signaling

    monkeypatch.setattr(signaling, "check", lambda sid, event: False)
    assert _run(signaling.start_game("sid-1", {})) == "Rate limited"
    assert _run(signaling.end_game("sid-1", {})) == "Rate limited"


def test_h5_feedback_only_pins_auto_false_with_valid_room_token(monkeypatch):
    import src.db as db
    from src.api import app as appmod
    from src.api.signaling import make_upload_token

    flag = AsyncMock()
    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    monkeypatch.setattr(db, "insert_feedback", AsyncMock(return_value=7))
    monkeypatch.setattr(db, "find_recent_match", AsyncMock(return_value="m-room1"))
    monkeypatch.setattr(db, "match_accepts_uploads", AsyncMock(side_effect=lambda m, r: r == "ROOM1"))
    monkeypatch.setattr(db, "flag_match", flag)
    client = TestClient(appmod.create_app())

    # Unauthenticated -> auto=True (subject to auto-flag budget)
    r1 = client.post("/api/feedback", json={"category": "bug", "message": "oops", "context": {"roomCode": "ROOM1"}})
    assert r1.status_code == 200
    assert flag.await_args.kwargs["auto"] is True

    # Token for wrong room -> auto=True
    wrong_tok = make_upload_token("ROOM2")
    r2 = client.post(
        f"/api/feedback?room=ROOM2&token={wrong_tok}",
        json={"category": "bug", "message": "oops", "context": {"roomCode": "ROOM1"}},
    )
    assert r2.status_code == 200
    assert flag.await_args.kwargs["auto"] is True

    # Valid upload token for ROOM1 -> auto=False (pinned)
    good_tok = make_upload_token("ROOM1")
    r3 = client.post(
        f"/api/feedback?room=ROOM1&token={good_tok}",
        json={"category": "bug", "message": "oops", "context": {"roomCode": "ROOM1"}},
    )
    assert r3.status_code == 200
    assert flag.await_args.kwargs["auto"] is False


# ── H6 / M11 / M15: Concurrency, DB errors, validation ───────────────────────


def test_h6_db_error_in_leave_does_not_abort_ownership_transfer(monkeypatch):
    from src.api import signaling

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    room = signaling.Room(owner="sid-h", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.players["pid-h"] = {"socketId": "sid-h", "playerName": "Host"}
    room.players["pid-g"] = {"socketId": "sid-g", "playerName": "Guest"}
    room.slots[0] = "pid-h"
    room.slots[1] = "pid-g"
    signaling.rooms["ROOM1"] = room
    signaling._sid_to_room["sid-h"] = ("ROOM1", "pid-h", False)
    signaling._sid_to_room["sid-g"] = ("ROOM1", "pid-g", False)

    async def scenario():
        with (
            patch.object(signaling.sio, "emit", new=AsyncMock()),
            patch.object(signaling.sio, "leave_room", new=AsyncMock()),
            patch.object(signaling.state, "save_room", new=AsyncMock()),
            patch.object(signaling.db, "insert_client_event", new=AsyncMock(side_effect=RuntimeError("D1 down"))),
            patch.object(signaling.db, "set_session_ended", new=AsyncMock(side_effect=RuntimeError("D1 down"))),
        ):
            await signaling._leave("sid-h", "disconnect")
            if signaling._bg_tasks:
                await asyncio.gather(*list(signaling._bg_tasks))

    _run(scenario())
    assert room.owner == "sid-g"
    assert room.slots[0] == "pid-g"


def test_m11_session_log_rejects_slot_none(monkeypatch):
    from src.api import signaling

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    monkeypatch.setattr(signaling, "check", lambda sid, event: True)
    room = signaling.Room(owner="sid-h", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.players["pid-noslot"] = {"socketId": "sid-h", "playerName": "NoSlot"}
    room.status = "playing"
    room.match_id = "m-noslot"
    signaling.rooms["ROOM1"] = room
    signaling._sid_to_room["sid-h"] = ("ROOM1", "pid-noslot", False)

    append_mock = AsyncMock()
    with (
        patch.object(signaling.db, "append_session_flush", new=append_mock),
        patch.object(signaling, "_register_match_soon"),
    ):
        res = _run(signaling.session_log_handler("sid-h", {"matchId": "m-noslot", "entries": [], "epoch": "e"}))
    assert res is None
    append_mock.assert_not_awaited()


def test_m15_admin_paging_validation_and_spectator_renegotiate_blocked(monkeypatch):
    import src.db as db
    from src.api import app as appmod
    from src.api import signaling

    monkeypatch.setenv("ADMIN_KEY", "k")
    monkeypatch.setattr(appmod, "check_ip", lambda ip, event: True)
    monkeypatch.setattr(db, "count", AsyncMock(return_value=0))
    monkeypatch.setattr(db, "fetch", AsyncMock(return_value=[]))
    client = TestClient(appmod.create_app())

    assert client.get("/admin/api/session-logs?limit=abc", headers={"x-admin-key": "k"}).status_code == 400
    assert client.get("/admin/api/session-logs?limit=-5", headers={"x-admin-key": "k"}).status_code == 200

    # Spectator cannot send webrtc-signal requestRenegotiate
    monkeypatch.setattr(signaling, "_sid_to_room", {"sid-spec": ("R1", "ps", True), "sid-host": ("R1", "ph", False)})
    monkeypatch.setattr(signaling, "check", lambda sid, event: True)
    emit = AsyncMock()
    with patch.object(signaling.sio, "emit", new=emit):
        _run(signaling.webrtc_signal("sid-spec", {"target": "sid-host", "requestRenegotiate": True}))
    emit.assert_not_awaited()


# ── H7: append_session_flush cancellation refcount ───────────────────────────


def test_h7_cancelled_append_waiter_does_not_leak_refcount(tmp_path):
    from src import db

    async def scenario():
        await db.init_db(str(tmp_path / "h7.db"))
        try:
            key = ("m-h7", 0)
            # Hold the per-(match, slot) lock via _acquire_append_lock
            lock = await db._acquire_append_lock(key)
            assert lock is not None
            await lock.acquire()
            try:
                payload = {"match_id": "m-h7", "room": "R1", "slot": 0, "epoch": "e1", "entries": []}
                # Queue a waiter and cancel it while waiting on `async with lock:`
                waiter = asyncio.create_task(db.append_session_flush(payload))
                await asyncio.sleep(0.02)
                waiter.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await waiter
                # Refcount should be back to 1 (only our held lock), NOT leaked to 2
                assert db._append_lock_refcounts.get(key) == 1
                assert db.session_log_busy("m-h7", 0) is False
            finally:
                lock.release()
                await db._release_append_lock(key)
            assert key not in db._append_lock_refcounts
            assert key not in db._append_locks
        finally:
            await db.close_db()

    _run(scenario())


def test_review_fixes_rom_signal_owner_only_forbidden_pid_and_og_card_gen(monkeypatch):
    from src.api import og_card, signaling
    from src.api.payloads import JoinRoomExtra, JoinRoomPayload, OpenRoomExtra, OpenRoomPayload

    # Forbidden prototype-polluting persistentId keys rejected on open-room and join-room
    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    for bad in ("__proto__", "constructor", "prototype"):
        assert (
            _run(
                signaling._open_room_locked(
                    "sid-bad", OpenRoomPayload(extra=OpenRoomExtra(sessionid="ABC123", persistentId=bad))
                )
            )
            == "Invalid persistentId"
        )
        assert _run(
            signaling._join_room_locked(
                "sid-bad", JoinRoomPayload(extra=JoinRoomExtra(sessionid="ABC123", persistentId=bad))
            )
        ) == ("Invalid persistentId", None)

    # Non-owner cannot originate rom-signal offers even when rom_sharing is enabled
    room = signaling.Room(owner="sid-host", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.rom_sharing = True
    monkeypatch.setattr(signaling, "rooms", {"R1": room})
    monkeypatch.setattr(
        signaling,
        "_sid_to_room",
        {"sid-host": ("R1", "p-host", False), "sid-guest": ("R1", "p-guest", False)},
    )
    monkeypatch.setattr(signaling, "_room_rom_sharing", lambda _r: True)
    monkeypatch.setattr(signaling, "check", lambda _sid, _ev: True)
    emit = AsyncMock()
    with patch.object(signaling.sio, "emit", new=emit):
        _run(signaling.rom_signal("sid-guest", {"target": "sid-host", "offer": {"type": "offer"}}))
    emit.assert_not_awaited()

    # og_card._forget_gen is a bounded monotonic int (not an unbounded per-room dict)
    assert isinstance(og_card._forget_gen, int)
    before = og_card._forget_gen
    og_card.forget("SOME_ROOM")
    assert og_card._forget_gen == before + 1
