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


# ── Audit v2: H7–H12, M1–M8, Low & Docker/Deploy regressions ────────────────


def test_v2_h7_classify_match_and_sweep_auto_flag_and_populate_diagnosis(tmp_path, monkeypatch):
    """H7: Lightweight classifier auto-flags issues and populates match_metrics.gameplay_diagnosis."""
    import json

    from src import db, retention
    from src.blobstore import LocalBlobStore

    monkeypatch.setenv("LOG_RETENTION_DAYS", "7")
    monkeypatch.setenv("FLAGGED_STALE_DAYS", "180")

    async def scenario():
        await db.init_db(str(tmp_path / "h7.db"), blobs=LocalBlobStore(tmp_path / "blobs"))
        try:
            await db.register_match("m-desync", "ROOM1")
            await db.append_session_flush(
                {
                    "match_id": "m-desync",
                    "room": "ROOM1",
                    "slot": 0,
                    "player_name": "P0",
                    "mode": "rollback",
                    "epoch": "e0",
                    "summary": json.dumps({"frames": 600, "duration_sec": 10.0, "rollback": {"rollbacks": 3}}),
                    "entries": [
                        {
                            "seq": 0,
                            "f": 300,
                            "msg": "RB-CHECK f=300 MISMATCH peer=0x2 local=0x1 lastGood=280 slot=1",
                        },
                        {"seq": 1, "f": 320, "msg": "TICK-STUCK severity=warn f=320 stuckMs=5000"},
                    ],
                }
            )
            await db.append_session_flush(
                {
                    "match_id": "m-desync",
                    "room": "ROOM1",
                    "slot": 1,
                    "player_name": "P1",
                    "mode": "rollback",
                    "epoch": "e1",
                    "summary": json.dumps({"frames": 600, "duration_sec": 10.0, "rollback": {"rollbacks": 2}}),
                    "entries": [
                        {
                            "seq": 0,
                            "f": 300,
                            "msg": "RB-CHECK f=300 MISMATCH peer=0x1 local=0x2 lastGood=280 slot=0",
                        },
                    ],
                }
            )
            # Age past 7-day normal retention window without flagging yet:
            # retention.sweep() must classify BEFORE mark_expired() so the desynced match is saved.
            await db.execute_write(
                "UPDATE match_retention SET created_at = datetime('now', '-8 days'),"
                " ended_at = datetime('now', '-8 days') WHERE match_id = 'm-desync'",
                (),
            )
            await retention.sweep(include_unregistered=False)

            ret_rows = await db.query("SELECT tier, flag_reasons FROM match_retention WHERE match_id = 'm-desync'", ())
            assert len(ret_rows) == 1
            assert ret_rows[0]["tier"] == "flagged"
            signals = {r["signal"] for r in json.loads(ret_rows[0]["flag_reasons"])}
            assert {"RB-CHECK-MISMATCH", "TICK-STUCK"} <= signals

            metric_rows = await db.query(
                "SELECT mismatch_count, first_divergence_frame, last_clean_frame, rollbacks, gameplay_diagnosis"
                " FROM match_metrics WHERE match_id = 'm-desync'",
                (),
            )
            assert len(metric_rows) == 1
            m = metric_rows[0]
            assert m["mismatch_count"] == 2
            assert m["first_divergence_frame"] == 300
            assert m["last_clean_frame"] == 280
            assert m["rollbacks"] == 5
            assert "Gameplay hashes differed at compared frame 300." in m["gameplay_diagnosis"]
            assert "P0 and P1 logged reversed local and remote hash values" in m["gameplay_diagnosis"]
        finally:
            await db.close_db()

    _run(scenario())


def test_v2_h8_readmit_dropped_player_blocks_stranger_and_non_live_room(monkeypatch):
    """H8: Strangers/spectators cannot hijack free slots via resume; open-room resume requires live room."""
    from src.api import signaling
    from src.api.payloads import JoinRoomPayload, OpenRoomPayload

    monkeypatch.setattr(signaling, "rooms", {})
    monkeypatch.setattr(signaling, "_sid_to_room", {})
    monkeypatch.setattr(signaling, "_sid_host", {"sid-host": "example"})

    room = signaling.Room(owner="sid-host", room_name="Test", game_id="ssb64", password=None, max_players=4)
    room.players["pid-host"] = {"socketId": "sid-host", "playerName": "Host"}
    room.slots[0] = "pid-host"
    room.status = "playing"
    room.match_id = "match-live"
    room.match_participants = {0: "pid-host", 1: "pid-dropped"}
    signaling.rooms["ROOM1"] = room
    signaling._sid_to_room["sid-host"] = ("ROOM1", "pid-host", False)

    async def scenario():
        with (
            patch.object(signaling.sio, "emit", new=AsyncMock()),
            patch.object(signaling.sio, "enter_room", new=AsyncMock()),
            patch.object(signaling.state, "save_room", new=AsyncMock()),
            patch.object(signaling.db, "reopen_session", new=AsyncMock()),
        ):
            # 1. Stranger tries to hijack empty slot 2 (never a participant) with empty token -> refused
            err, ack = await signaling._join_room_locked(
                "sid-attacker",
                JoinRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "pid-attacker",
                        "matchId": "match-live",
                        "slot": 2,
                        "resume": True,
                        "reconnectToken": "",
                    }
                ),
            )
            assert err == signaling.NOT_IN_ROOM and ack is None
            assert 2 not in room.slots

            # 2. Attacker impersonating pid-dropped in slot 1 WITHOUT valid reconnectToken -> refused
            err, ack = await signaling._join_room_locked(
                "sid-attacker",
                JoinRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "pid-dropped",
                        "matchId": "match-live",
                        "slot": 1,
                        "resume": True,
                        "reconnectToken": "forged",
                    }
                ),
            )
            assert err == signaling.NOT_IN_ROOM and ack is None
            assert 1 not in room.slots

            # 3. Non-participant with a valid token for ROOM1 still cannot take slot 2 -> refused
            err, ack = await signaling._join_room_locked(
                "sid-spec",
                JoinRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "pid-spec",
                        "matchId": "match-live",
                        "slot": 2,
                        "resume": True,
                        "reconnectToken": signaling.make_reconnect_token("ROOM1", "pid-spec"),
                    }
                ),
            )
            assert err == signaling.NOT_IN_ROOM and ack is None

            # 4. open-room resume against a non-live (zombie) room is refused even with valid token
            signaling._sid_host.clear()
            room.slots.clear()
            room.players.clear()
            err = await signaling._open_room_locked(
                "sid-host-2",
                OpenRoomPayload(
                    extra={
                        "sessionid": "ROOM1",
                        "persistentId": "pid-host",
                        "matchId": "match-live",
                        "slot": 0,
                        "resume": True,
                        "reconnectToken": signaling.make_reconnect_token("ROOM1", "pid-host"),
                    }
                ),
            )
            assert err == signaling.NOT_IN_ROOM

    _run(scenario())


def test_v2_h9_claim_slot_rejects_slot_at_or_above_max_players(monkeypatch):
    """H9: Spectators cannot claim slot >= room.max_players."""
    from src.api import signaling
    from src.api.payloads import ClaimSlotPayload

    room = signaling.Room(owner="sid-host", room_name="2P", game_id="ssb64", password=None, max_players=2)
    room.players["pid-host"] = {"socketId": "sid-host", "playerName": "Host"}
    room.players["pid-p2"] = {"socketId": "sid-p2", "playerName": "P2"}
    room.slots = {0: "pid-host", 1: "pid-p2"}
    room.spectators["pid-spec"] = {"socketId": "sid-spec", "playerName": "Spec"}
    monkeypatch.setattr(signaling, "rooms", {"ROOM2P": room})
    monkeypatch.setattr(signaling, "_sid_to_room", {"sid-spec": ("ROOM2P", "pid-spec", True)})

    err = _run(signaling._claim_slot_locked("sid-spec", ClaimSlotPayload(slot=2)))
    assert err == "Invalid slot"
    assert 2 not in room.slots
    assert "pid-spec" in room.spectators


def test_v2_h10_training_upload_releases_room_lock_across_publish(tmp_path, monkeypatch):
    """H10: _training_upload must not hold global _room_lock across store.publish()."""
    from src import db, known_roms, training_capture, training_consent
    from src.api import signaling
    from src.blobstore import LocalBlobStore
    from src.training_store import TrainingStore

    rom = next(sha for sha, meta in known_roms.catalog().items() if meta["game_id"] == "ssb64")
    host_receipt = "33" * 32
    room = signaling.Room(
        owner="host",
        room_name="LockTest",
        game_id="ssb64",
        password=None,
        max_players=4,
        players={
            "h": {"socketId": "host", "playerName": "Host"},
            "g": {"socketId": "guest", "playerName": "Guest"},
        },
        slots={0: "h", 1: "g"},
        status="playing",
        mode="rollback",
        rom_hash=rom,
        match_id="12345678-1234-4123-8123-1234567890ab",
    )
    store = TrainingStore(LocalBlobStore(tmp_path / "training"))
    lock = asyncio.Lock()
    monkeypatch.setenv("KN_INPUT_TRAINING_ENABLED", "1")
    monkeypatch.setattr(signaling, "rooms", {"LOCK1": room})
    monkeypatch.setattr(signaling, "_sid_to_room", {"host": ("LOCK1", "h", False), "guest": ("LOCK1", "g", False)})
    monkeypatch.setattr(signaling, "_room_lock", lock)
    monkeypatch.setattr(signaling, "check", lambda _sid, _ev: True)
    monkeypatch.setattr(training_capture, "store", store)

    lock_was_held_during_publish = None
    real_publish = store.publish

    async def observing_publish(staged):
        nonlocal lock_was_held_during_publish
        lock_was_held_during_publish = lock.locked()
        return await real_publish(staged)

    monkeypatch.setattr(store, "publish", observing_publish)

    async def scenario():
        await db.init_db(str(tmp_path / "h10.db"))
        try:
            assert await training_consent.grant_consent(host_receipt, 0, 1)
            seg = await signaling.training_segment(
                "host",
                {
                    "matchId": room.match_id,
                    "receipt": host_receipt,
                    "revision": 1,
                    "epoch": "aa" * 16,
                    "firstTag": 10,
                    "build": "test-build",
                },
            )
            assert seg is not None
            ack = await signaling.training_owner_chunk(
                "host",
                {
                    "segment": seg["segment"],
                    "sequence": 0,
                    "firstTag": 10,
                    "lastTag": 10,
                    "frames": [{"buttons": 0, "lx": 0, "ly": 0, "cx": 0, "cy": 0}],
                },
            )
            assert ack == {"status": "saved"}
            assert lock_was_held_during_publish is False
        finally:
            await db.close_db()

    _run(scenario())


def test_v2_h11_neural_predictor_env_override_and_warning(monkeypatch, caplog):
    """H11: Env override works without hardcoded SHA-256 and logs a warning when rejected."""
    import base64
    import hashlib
    import logging

    from src.api.app import _neural_predictor_model

    raw = bytes(692 * 4)
    b64 = base64.b64encode(raw).decode("ascii")
    sha = hashlib.sha256(raw).hexdigest()

    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL", b64)
    monkeypatch.delenv("KN_ROLLBACK_NEURAL_MODEL_SHA256", raising=False)
    assert _neural_predictor_model() == b64

    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL_SHA256", sha)
    assert _neural_predictor_model() == b64

    monkeypatch.setenv("KN_ROLLBACK_NEURAL_MODEL_SHA256", "f" * 64)
    with caplog.at_level(logging.WARNING, logger="src.neural_predictor"):
        assert _neural_predictor_model() is None
    assert any("KN_ROLLBACK_NEURAL_MODEL" in rec.message for rec in caplog.records)


def test_v2_m1_h12_training_stage_retry_recovers_and_cleanup_loops_batches(tmp_path, monkeypatch):
    """M1 & H12: Transient BlobStoreError on put_once recovers on retry; cleanup_old_data loops batches."""
    import time

    from src import db
    from src.api import app as appmod
    from src.blobstore import BlobStoreError, LocalBlobStore
    from src.training_consent import NOTICE_VERSION, get_consent, grant_consent
    from src.training_store import CaptureChunk, StagedChunk, TrainingStore

    class FlakyStore(LocalBlobStore):
        def __init__(self, root):
            super().__init__(root)
            self.fail_next = True

        async def put_once(self, key, data, content_type="application/octet-stream"):
            if self.fail_next:
                self.fail_next = False
                raise BlobStoreError("transient R2 outage")
            return await super().put_once(key, data, content_type)

    async def scenario():
        await db.init_db(str(tmp_path / "m1.db"))
        try:
            receipt = "44" * 32
            assert await grant_consent(receipt, 0, NOTICE_VERSION)
            grant = await get_consent(receipt)
            assert grant is not None
            capture = CaptureChunk(
                "c1" * 16, "c2" * 16, 0, "owner", 0, 1, 1, "ssb64", "usa", int(time.time()), (grant,)
            )
            blobs = FlakyStore(tmp_path / "training")
            store = TrainingStore(blobs)
            payload = b'{"inputs":[[1,0,0,0,0,0]]}'
            with pytest.raises(BlobStoreError, match="transient R2 outage"):
                await store.stage(capture, payload)
            # Retry must re-attempt put_once and return StagedChunk so publish() succeeds (no livelock).
            staged = await store.stage(capture, payload)
            assert isinstance(staged, StagedChunk)
            assert await store.publish(staged)
            assert len(await store.eligible()) == 1
        finally:
            await db.close_db()

    _run(scenario())

    # Verify cleanup_old_data loops full batches up to 10 passes (2,000 chunks) and stops on short batch
    async def loop_scenario():
        training = AsyncMock()
        training.sweep = AsyncMock(side_effect=[200, 200, 42])
        sleeps = AsyncMock(side_effect=[None, asyncio.CancelledError])
        monkeypatch.setattr(appmod.asyncio, "sleep", sleeps)
        monkeypatch.setattr(appmod.retention, "sweep", AsyncMock())
        with pytest.raises(asyncio.CancelledError):
            await appmod.cleanup_old_data(training)
        assert training.sweep.await_count == 3

    _run(loop_scenario())


def test_v2_m2_withdraw_when_disabled_does_not_insert_new_rows(tmp_path, monkeypatch):
    """M2: POST /api/input-training/withdraw does not create D1 rows when training is disabled."""
    import httpx
    from src import db
    from src.api.app import create_app

    monkeypatch.delenv("KN_INPUT_TRAINING_ENABLED", raising=False)

    async def scenario():
        await db.init_db(str(tmp_path / "m2.db"))
        try:
            transport = httpx.ASGITransport(app=create_app())
            async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
                unknown = "55" * 32
                resp = await client.post("/api/input-training/withdraw", headers={"Authorization": f"Bearer {unknown}"})
                assert resp.status_code == 204
            rows = await db.query("SELECT COUNT(*) AS n FROM training_consent", ())
            assert rows[0]["n"] == 0
        finally:
            await db.close_db()

    _run(scenario())


def test_v2_m3_m4_m5_signaling_guards(monkeypatch, caplog):
    """M3 (set-game-id rate limit + lobby-only), M4 (debug-logs gate), M5 (screenshot validation & cap)."""
    import base64
    import logging

    from src import ratelimit
    from src.api import signaling

    # M3: set-game-id in rate limits and rejected during active match
    assert "set-game-id" in ratelimit._LIMITS
    room = signaling.Room(owner="sid-host", room_name="R", game_id="ssb64", password=None, max_players=4)
    room.players["pid-host"] = {"socketId": "sid-host", "playerName": "Host"}
    room.slots[0] = "pid-host"
    room.status = "playing"
    room.match_id = "m-active"
    monkeypatch.setattr(signaling, "rooms", {"R1": room})
    monkeypatch.setattr(
        signaling,
        "_sid_to_room",
        {"sid-host": ("R1", "pid-host", False), "sid-spec": ("R1", "pid-spec", True)},
    )
    monkeypatch.setattr(signaling, "_room_lock", asyncio.Lock())
    monkeypatch.setattr(signaling, "check", lambda _sid, _ev: True)

    err = _run(signaling.set_game_id("sid-host", {"game_id": "smash-remix"}))
    assert err == "Cannot change game during active game"
    assert room.game_id == "ssb64"

    # M4: debug-logs ignored without DEBUG_MODE=1 and rejected for spectators even with DEBUG_MODE=1
    monkeypatch.delenv("DEBUG_MODE", raising=False)
    with caplog.at_level(logging.INFO, logger="src.api.signaling"):
        _run(signaling.debug_logs("sid-host", {"info": {"slot": 0}, "logs": ["SECRET-SHOULD-NOT-LOG"]}))
    assert not any("SECRET-SHOULD-NOT-LOG" in r.message for r in caplog.records)

    monkeypatch.setenv("DEBUG_MODE", "1")
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="src.api.signaling"):
        _run(signaling.debug_logs("sid-spec", {"info": {"slot": 0}, "logs": ["SPEC-SHOULD-NOT-LOG"]}))
    assert not any("SPEC-SHOULD-NOT-LOG" in r.message for r in caplog.records)

    # M5: screenshot validation (oversized b64, non-JPEG magic, bad frame, per-match cap)
    insert = AsyncMock()
    valid_jpeg_b64 = base64.b64encode(b"\xff\xd8validjpeg").decode()
    bad_magic_b64 = base64.b64encode(b"\x89PNGnotjpeg").decode()
    with patch.object(signaling.db, "insert_screenshot", new=insert):
        # Non-JPEG magic rejected
        _run(
            signaling.game_screenshot(
                "sid-host", {"matchId": "m-active", "slot": 0, "frame": 10, "data": bad_magic_b64}
            )
        )
        # Oversized b64 rejected before decode
        _run(
            signaling.game_screenshot("sid-host", {"matchId": "m-active", "slot": 0, "frame": 10, "data": "A" * 70_001})
        )
        # Negative / bool / huge frame rejected
        for bad_frame in (-1, True, 2**31, "100"):
            _run(
                signaling.game_screenshot(
                    "sid-host", {"matchId": "m-active", "slot": 0, "frame": bad_frame, "data": valid_jpeg_b64}
                )
            )
        insert.assert_not_awaited()

        # Per-match cap enforced
        room._screenshot_count = signaling._MAX_SCREENSHOTS_PER_MATCH
        _run(
            signaling.game_screenshot(
                "sid-host", {"matchId": "m-active", "slot": 0, "frame": 10, "data": valid_jpeg_b64}
            )
        )
        insert.assert_not_awaited()


def test_v2_m6_core_file_head_and_cached_digest(tmp_path, monkeypatch):
    """M6: _serve_core_file uses cached digest + FileResponse and skips body on HEAD."""
    import hashlib

    from src.api import app as api

    monkeypatch.setenv("ALLOWED_ORIGIN", "https://prod.example")
    asset = tmp_path / "mupen64plus_next-wasm.data"
    body = b"wasm-core-bytes-1234"
    asset.write_bytes(body)
    digest = hashlib.sha256(body).hexdigest()[:16]
    monkeypatch.setattr(api, "_core_path", str(asset))
    monkeypatch.setattr(api, "_WORKER_CORE_PATHS", [str(asset)])
    monkeypatch.setattr(api, "_core_info_cache", None)
    monkeypatch.setattr(api, "_core_info_mtime", ())

    client = TestClient(api.create_app())
    head = client.head(f"/api/core-archive/{digest}")
    assert head.status_code == 200
    assert head.content == b""
    assert head.headers["content-length"] == str(len(body))

    get_resp = client.get(f"/api/core-archive/{digest}")
    assert get_resp.status_code == 200
    assert get_resp.content == body


def test_v2_low_client_event_validation_admin_types_gzip_stats_and_static_checks(tmp_path, monkeypatch):
    """Low items: client-event slot/ua validation, _ADMIN_EVENT_TYPES, corrupt gzip, admin_stats, pytest.ini, Docker, M7."""
    from src import db, log_archive
    from src.api import app as appmod
    from src.api import signaling
    from src.api.signaling import make_upload_token
    from src.blobstore import LocalBlobStore

    # _ADMIN_EVENT_TYPES includes server_* events
    assert {"server_disconnect", "server_game_started", "server_game_ended"} <= appmod._ADMIN_EVENT_TYPES

    # client-event validates slot & ua (returns 400, not 500) and accepts -1 / None / 0..3
    monkeypatch.setattr(appmod, "check_ip", lambda _ip, _ev: True)
    dummy_room = signaling.Room(owner="s0", room_name="R", game_id="ssb64", password=None, max_players=4)
    monkeypatch.setitem(appmod.rooms, "ROOM1", dummy_room)
    insert = AsyncMock(return_value=1)
    monkeypatch.setattr(db, "insert_client_event", insert)
    monkeypatch.setenv("ADMIN_KEY", "test-admin-key")
    monkeypatch.setenv("LOG_RETENTION_DAYS", "not-a-number")

    client = TestClient(appmod.create_app())
    tok = make_upload_token("ROOM1")
    url = f"/api/client-event?room=ROOM1&token={tok}"
    for bad_payload in (
        {"type": "stall", "slot": "bad"},
        {"type": "stall", "slot": True},
        {"type": "stall", "slot": 99},
        {"type": "stall", "slot": {"x": 1}},
        {"type": "stall", "ua": {"x": 1}},
    ):
        assert client.post(url, json=bad_payload).status_code == 400
    assert client.post(url, json={"type": "stall", "slot": -1, "ua": "x" * 1000}).status_code == 200
    assert insert.await_args.args[0]["slot"] is None
    assert len(insert.await_args.args[0]["user_agent"]) == 512

    # admin_stats does not crash on invalid LOG_RETENTION_DAYS
    monkeypatch.setattr(db, "count", AsyncMock(return_value=0))
    stats_resp = client.get("/admin/api/stats", headers={"x-admin-key": "test-admin-key"})
    assert stats_resp.status_code == 200
    assert stats_resp.json()["retention_days"] == 7

    # archived_entry_count raises ArchiveUnreadable on corrupt gzip
    async def corrupt_gzip_scenario():
        store = LocalBlobStore(tmp_path / "blobs")
        await db.init_db(str(tmp_path / "corrupt.db"), blobs=store)
        try:
            key = log_archive.entries_key("m-bad", 0, "tok1")
            await store.put(key, b"not-valid-gzip-data", "application/gzip")
            with pytest.raises(log_archive.ArchiveUnreadable, match="corrupt gzip"):
                await log_archive.archived_entry_count("m-bad", 0, (1, "2026-01-01 00:00:00", "tok1"))
        finally:
            await db.close_db()

    _run(corrupt_gzip_scenario())

    # M7 & Low config checks: cloud-init, kn-update.sh, pytest.ini, Dockerfile
    cloud_init = (REPO_ROOT / "deploy/vps/cloud-init.yaml").read_text()
    assert "KN_BRANCH=@@KN_BRANCH@@" in cloud_init.splitlines()[-2]
    kn_update = (REPO_ROOT / "deploy/vps/kn-update.sh").read_text()
    assert "flock" in kn_update
    pytest_ini = (REPO_ROOT / "server/pytest.ini").read_text()
    assert "timeout =" not in pytest_ini
    dockerfile = (REPO_ROOT / "Dockerfile").read_text()
    assert "chown -R appuser:appuser /app/server/logs /app/server/data" in dockerfile
    assert "chown -R appuser:appuser /app\n" not in dockerfile


def test_non_ascii_admin_key_and_room_password_do_not_raise_type_error(monkeypatch):
    """Non-ASCII secrets/inputs must return 401/False instead of raising TypeError in hmac.compare_digest."""
    from src.api import app as appmod
    from src.api import signaling

    monkeypatch.setattr(appmod, "check_ip", lambda _ip, _ev: True)
    monkeypatch.setenv("ADMIN_KEY", "ascii-admin-key")
    client = TestClient(appmod.create_app())
    # Latin-1 non-ASCII header value (é = 0xe9) previously raised TypeError in hmac.compare_digest(str, str)
    resp = client.get("/admin/api/stats", headers=[(b"x-admin-key", b"caf\xe9")])
    assert resp.status_code == 401

    monkeypatch.setenv("ADMIN_KEY", "secret-🔑")
    resp2 = client.get("/admin/api/stats", headers={"x-admin-key": "wrong"})
    assert resp2.status_code == 401

    room = signaling.Room(owner="s0", room_name="R", game_id="ssb64", password="secret-🔑", max_players=4)
    assert signaling._password_ok(room, "wrong-🔑") is False
    assert signaling._password_ok(room, "secret-🔑") is True
    assert signaling._password_ok(room, None) is False


@pytest.mark.parametrize("path_tpl", ["/join?room={code}", "/play.html?room={code}"])
def test_sec007_og_enrichment_requires_listed_unpassworded_room_and_rate_limits_misses(monkeypatch, path_tpl):
    """V1 /join and /play.html must match nonexistent-room OG and enforce room-lookup-miss for private/pw rooms."""
    from collections import OrderedDict

    from src import ratelimit
    from src.api import app as appmod
    from src.api import signaling

    monkeypatch.setattr(ratelimit, "_disabled", False)
    monkeypatch.setattr(ratelimit, "_counters", OrderedDict())
    monkeypatch.setattr(ratelimit, "_warned", {})
    monkeypatch.setattr(appmod, "rooms", {})

    unlisted = signaling.Room(owner="s0", room_name="SecretUnlisted", game_id="ssb64", password=None, max_players=4)
    unlisted.listed = False
    unlisted.players["p0"] = {"socketId": "s0", "playerName": "HiddenHost"}

    passworded = signaling.Room(owner="s1", room_name="SecretPw", game_id="ssb64", password="pw", max_players=4)
    passworded.listed = True
    passworded.players["p1"] = {"socketId": "s1", "playerName": "PwHost"}

    public = signaling.Room(owner="s2", room_name="PublicRoom", game_id="ssb64", password=None, max_players=4)
    public.listed = True
    public.players["p2"] = {"socketId": "s2", "playerName": "VisibleHost"}

    appmod.rooms["UNLIST"] = unlisted
    appmod.rooms["PWROOM"] = passworded
    appmod.rooms["PUBROM"] = public

    client = TestClient(appmod.create_app())

    def head_of(resp) -> str:
        return resp.text.split("</head>", 1)[0]

    # Public listed unpassworded room still enriches OG and does not consume room-lookup-miss.
    pub_resp = client.get(path_tpl.format(code="PUBROM"))
    assert pub_resp.status_code == 200
    pub_head = head_of(pub_resp)
    assert "VisibleHost" in pub_head
    assert "ssb64-play.jpg" in pub_head
    assert "PUBROM" in pub_head
    assert not ratelimit._counters

    # Missing, unlisted, and listed+passworded rooms all return identical generic OG.
    miss_resp = client.get(path_tpl.format(code="NOPE01"))
    unlisted_resp = client.get(path_tpl.format(code="UNLIST"))
    pw_resp = client.get(path_tpl.format(code="PWROOM"))
    for resp, forbidden in (
        (unlisted_resp, ("HiddenHost", "SecretUnlisted", "UNLIST", "ssb64-play.jpg")),
        (pw_resp, ("PwHost", "SecretPw", "PWROOM", "ssb64-play.jpg")),
    ):
        assert resp.status_code == 200
        head = head_of(resp)
        assert head == head_of(miss_resp)
        for token in forbidden:
            assert token not in head

    # room-lookup-miss allows 5 misses per 60s; 3 already consumed above, 2 more succeed, 6th returns 429.
    assert client.get(path_tpl.format(code="UNLIST")).status_code == 200
    assert client.get(path_tpl.format(code="PWROOM")).status_code == 200
    assert client.get(path_tpl.format(code="UNLIST")).status_code == 429
    # Public room remains accessible even after miss budget is exhausted.
    assert client.get(path_tpl.format(code="PUBROM")).status_code == 200


def test_sec008_v1_build_wires_is_viewer_bounds_patch_fail_closed():
    """build/build.sh must apply CVE-2025-9688 IS Viewer bounds patch fail-closed, documented in VENDORED.md."""
    build_sh = (REPO_ROOT / "build/build.sh").read_text()
    assert 'IS_VIEWER_PATCH="${PATCHES_DIR}/mupen64plus-is-viewer-bounds.patch"' in build_sh
    assert 'if [ ! -s "${IS_VIEWER_PATCH}" ]; then' in build_sh
    assert 'git apply --check "${IS_VIEWER_PATCH}"' in build_sh
    assert 'git apply "${IS_VIEWER_PATCH}"' in build_sh
    assert "FATAL: IS Viewer bounds patch failed" in build_sh
    vendored = (REPO_ROOT / "web/static/VENDORED.md").read_text()
    assert "CVE-2025-9688" in vendored
    assert "mupen64plus-is-viewer-bounds.patch" in vendored
    assert "mupen64plus_next_libretro.wasm" in vendored
    assert "mupen64plus_next-wasm.data" in vendored
