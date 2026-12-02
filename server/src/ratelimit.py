"""In-memory per-IP rate limiting with rolling window."""

import hashlib
import hmac
import ipaddress
import logging
import os
import time
from collections import OrderedDict, defaultdict, deque

log = logging.getLogger(__name__)

_disabled = os.environ.get("DISABLE_RATE_LIMIT") == "1"

_counters: OrderedDict[str, dict[str, deque[float]]] = OrderedDict()
_connections: dict[str, int] = defaultdict(int)
_sid_ip: dict[str, str] = {}

_LIMITS: dict[str, tuple[int, float]] = {
    "connect": (30, 60),
    "open-room": (5, 60),
    "join-room": (20, 60),
    "leave-room": (10, 10),
    "start-game": (10, 60),
    "end-game": (10, 60),
    "claim-slot": (5, 10),
    "release-slot": (5, 10),
    "set-name": (5, 10),
    "set-mode": (5, 10),
    "set-game-id": (5, 10),
    "rom-sharing-toggle": (5, 10),
    "set-listed": (5, 10),
    "match-joined": (5, 10),
    "match-return-ready": (5, 10),
    "match-recovery-unverified": (5, 10),
    # Players behind one IP (a household, carrier NAT), each: a guest's drop
    # says "not ready" at once and "ready" when its hash lands
    # (specs/rom_identity.qnt), the host's ROM arriving says it again, and a
    # join, a rejoin or the ROM prompt says it once more. A refused one is not
    # sent again, and the server would keep the previous word.
    "rom-ready": (40, 10),
    "input-type": (5, 10),
    "device-type": (5, 10),
    "snapshot": (2, 1),
    "data-message": (60, 1),
    # Legacy checkpoint recovery can send 16 batches to each of three peers
    # at once. Four players may share this IP.
    "checkpoint-journal": (192, 1),
    "room-lookup": (30, 60),
    "room-lookup-miss": (5, 60),
    "board": (240, 60),
    "room-frame": (240, 60),
    "ice-servers": (60, 60),
    "webrtc-signal": (60, 1),
    "input": (120, 1),
    "rom-signal": (60, 1),
    "session-log": (16, 30),  # 4 players × 1 flush per 30s + late-join bursts
    "input-training-consent": (30, 60),
    "training-segment": (60, 60),
    "training-chunk": (120, 60),
    "training-cut": (40, 60),
    "client-event": (60, 60),
    "wake-event": (6, 3600),
    "debug-sync": (5, 1),
    "debug-logs": (5, 60),
    "game-screenshot": (12, 5),
    "feedback": (5, 3600),  # 5 per hour per IP
    "admin": (30, 60),
}

# Rate-limit denial logging — log once per (ip, event) per 60s to avoid spam.
_warned: dict[tuple[str, str], float] = {}
_WARN_INTERVAL = 60.0

_IP_HASH_SALT = os.environ.get("IP_HASH_SALT", "")
if not _IP_HASH_SALT:
    import secrets as _secrets

    _IP_HASH_SALT = _secrets.token_hex(16)
    log.warning("IP_HASH_SALT not set — using random salt (rate correlation won't survive restarts)")


def ip_hash(ip: str) -> str:
    """Hash an IP address for storage. Does not store raw IPs."""
    return hashlib.sha256(f"{ip}{_IP_HASH_SALT}".encode()).hexdigest()[:16]


def ip_hash_for_sid(sid: str) -> str:
    """Hash the IP address associated with a Socket.IO sid."""
    ip = _sid_ip.get(sid, "unknown")
    return ip_hash(ip)


# Render sets RENDER=true in every service. Render runs all services behind
# Cloudflare, whose edge sets True-Client-IP / CF-Connecting-IP to the real
# visitor, including for direct *.onrender.com requests. X-Forwarded-For's
# first entry is whatever the client sent (Render only appends), so it is
# never used there.
_ON_RENDER = os.environ.get("RENDER") == "true"

# The landing Worker (deploy/static/worker.js) sits in front of the server.
# Cloudflare sets CF-Connecting-IP on a Worker's subrequests to the Worker's
# own address, so the Worker forwards the visitor's IP in X-KN-Client-IP with
# a shared secret; the header counts only when the secret matches.
#
# KN_PROXY_SECRET may hold a comma-separated list, so a rotation can add the
# new secret alongside the old one before removing it: while both are
# configured here, the Worker's header is trusted whichever one it presents.
_PROXY_SECRET = os.environ.get("KN_PROXY_SECRET", "")


def _proxy_secrets() -> list[str]:
    """Parse KN_PROXY_SECRET into its individual entries.

    Re-parses `_PROXY_SECRET` on every call (cheap) rather than caching, so
    tests that monkeypatch the module attribute see the change immediately.
    """
    return [s.strip() for s in _PROXY_SECRET.split(",") if s.strip()]


# Warn at most once per (reason) per _PROXY_WARN_INTERVAL, so a misconfigured
# secret or a spoofed header doesn't spam the log.
_proxy_warned: dict[str, float] = {}
_PROXY_WARN_INTERVAL = 600.0

# The Worker's own egress range (documented in deploy/static/worker.js). If
# KN_PROXY_SECRET is set here but the Worker sends no X-KN-Client-IP (its own
# PROXY_SECRET is unset), the normal IP rule resolves to an address in this
# range for every visitor — that's the silent one-IP-for-the-whole-site bug.
_CF_WORKER_NET = ipaddress.ip_network("2a06:98c0::/29")


def _is_worker_address(ip: str) -> bool:
    try:
        return ipaddress.ip_address(ip) in _CF_WORKER_NET
    except ValueError:
        return False


def _warn_proxy_once(message: str) -> None:
    """Log `message` at most once per _PROXY_WARN_INTERVAL, keyed by its own text."""
    now = time.monotonic()
    last = _proxy_warned.get(message)
    if last is None or now - last >= _PROXY_WARN_INTERVAL:  # monotonic can start near 0
        _proxy_warned[message] = now
        log.warning("%s", message)


def extract_ip(source: object) -> str:
    """Extract client IP from a FastAPI Request or ASGI environ dict.

    Checks Cloudflare, then X-Forwarded-For, then falls back to the
    direct connection address. On Render, only the Cloudflare-set headers.
    """
    if isinstance(source, dict):
        # ASGI environ dict (Socket.IO connect handler)
        def header(name: str) -> str:
            return source.get("HTTP_" + name.upper().replace("-", "_"), "")

        peer = source.get("REMOTE_ADDR", "unknown")
    else:
        # FastAPI Request object
        def header(name: str) -> str:
            return source.headers.get(name, "")

        peer = source.client.host if source.client else "unknown"

    proxied_ip = header("x-kn-client-ip")
    if proxied_ip:
        secrets = _proxy_secrets()
        if not secrets:
            _warn_proxy_once("X-KN-Client-IP present but KN_PROXY_SECRET is unset — falling back to the normal IP rule")
        else:
            # Compare against every configured secret — never short-circuit
            # on the first match — so timing can't reveal which one (if any)
            # matched, only whether trust was granted.
            supplied = header("x-kn-proxy-auth").encode()
            matched = False
            for secret in secrets:
                if hmac.compare_digest(supplied, secret.encode()):
                    matched = True
            if not matched:
                _warn_proxy_once(
                    "X-KN-Client-IP present but the proxy auth didn't match — falling back to the normal IP rule"
                )
            else:
                try:
                    return str(ipaddress.ip_address(proxied_ip.strip()))
                except ValueError:
                    _warn_proxy_once(
                        "X-KN-Client-IP present but the forwarded value wasn't a single IP address"
                        " — falling back to the normal IP rule"
                    )

    if _ON_RENDER:
        for name in ("true-client-ip", "cf-connecting-ip"):
            val = _valid_ip(header(name)) if header(name) else None
            if val:
                result = val
                break
        else:
            result = "unknown"
    elif _trusted_proxy(peer):
        trust_cf = os.environ.get("TRUST_CF_CONNECTING_IP", "").strip().lower() in {"1", "true", "yes"}
        cf_ip = _valid_ip(header("cf-connecting-ip")) if (trust_cf and header("cf-connecting-ip")) else None
        if cf_ip:
            result = cf_ip
        else:
            forwarded = header("x-forwarded-for")
            result = _extract_xff_client_ip(forwarded) or peer
    else:
        result = peer

    # No X-KN-Client-IP at all, but the server expects one from the landing
    # Worker and the normal rule resolved to the Worker's own address: the
    # Worker is very likely missing its own PROXY_SECRET, so it never sent
    # the header — this is the silent one-IP-for-the-whole-site bug.
    if not proxied_ip and _PROXY_SECRET and _is_worker_address(result):
        _warn_proxy_once(
            "a request came from a Cloudflare Worker without X-KN-Client-IP"
            " — is PROXY_SECRET set on the landing Worker?"
        )

    return result


MAX_CONNECTIONS_PER_IP = 20
_MAX_TRACKED_IPS = 10_000


def register_sid(sid: str, ip: str) -> None:
    bucket = _bucket_key(ip)
    _sid_ip[sid] = bucket
    _connections[bucket] += 1


def unregister_sid(sid: str) -> None:
    ip = _sid_ip.pop(sid, None)
    if ip and _connections[ip] > 0:
        _connections[ip] -= 1
        if _connections[ip] <= 0:
            del _connections[ip]


def _bucket_key(ip: str) -> str:
    """Normalize IPv6 addresses to their /64 prefix (unwrapping IPv4-mapped IPv6 first)."""
    try:
        addr = ipaddress.ip_address(ip)
        if isinstance(addr, ipaddress.IPv6Address):
            if addr.ipv4_mapped is not None:
                return str(addr.ipv4_mapped)
            return str(ipaddress.ip_network(f"{addr}/64", strict=False))
        return str(addr)
    except ValueError:
        return ip


def _is_explicit_trusted_proxy(ip: str) -> bool:
    """True if *ip* is a configured (non-wildcard) trusted proxy hop."""
    raw = os.environ.get("TRUSTED_PROXY_IPS", "").strip()
    if raw == "*":
        return False
    if not raw:
        try:
            return ipaddress.ip_address(ip).is_loopback
        except ValueError:
            return False
    allowed = {entry.strip() for entry in raw.split(",") if entry.strip()}
    return ip in allowed


def _extract_xff_client_ip(forwarded: str) -> str | None:
    """Walk X-Forwarded-For right-to-left and return the rightmost untrusted client IP."""
    if not forwarded:
        return None
    for part in reversed(forwarded.split(",")):
        ip = _valid_ip(part)
        if ip is None:
            continue
        if _is_explicit_trusted_proxy(ip):
            continue
        return ip
    return None


def _trusted_proxy(peer: str) -> bool:
    raw = os.environ.get("TRUSTED_PROXY_IPS", "").strip()
    if raw == "*":
        return True
    return _is_explicit_trusted_proxy(peer)


def _valid_ip(candidate: str) -> str | None:
    try:
        return str(ipaddress.ip_address(candidate.strip()))
    except ValueError:
        return None


def _check_key(raw_key: str, event: str) -> bool:
    """Shared rate-limit check for a given key (IP address) and event."""
    limit = _LIMITS.get(event)
    if not limit:
        return True
    key = _bucket_key(raw_key)
    max_count, window = limit
    now = time.monotonic()
    events = _counters.get(key)
    if events is None:
        while len(_counters) >= _MAX_TRACKED_IPS:
            _counters.popitem(last=False)
        events = defaultdict(deque)
        _counters[key] = events
    else:
        _counters.move_to_end(key)
    timestamps = events[event]
    cutoff = now - window
    while timestamps and timestamps[0] < cutoff:
        timestamps.popleft()
    if len(timestamps) >= max_count:
        warn_key = (key, event)
        if now - _warned.get(warn_key, 0) >= _WARN_INTERVAL:
            _warned[warn_key] = now
            log.warning("Rate limited: %s (ip=%s…)", event, key[:8])
        return False
    timestamps.append(now)
    return True


def check(sid: str, event: str) -> bool:
    if _disabled:
        return True
    ip = _sid_ip.get(sid, "unknown")
    return _check_key(ip, event)


def check_ip(ip: str, event: str) -> bool:
    if _disabled:
        return True
    return _check_key(ip, event)


def connection_allowed(ip: str) -> bool:
    if _disabled:
        return True
    return _connections.get(_bucket_key(ip), 0) < MAX_CONNECTIONS_PER_IP


def cleanup() -> None:
    now = time.monotonic()
    stale_ips = []
    for ip, events in list(_counters.items()):
        for event, timestamps in list(events.items()):
            _, window = _LIMITS.get(event, (0, 60.0))
            fresh = deque(t for t in timestamps if now - t < window)
            if fresh:
                events[event] = fresh
            else:
                del events[event]
        if not events:
            stale_ips.append(ip)
    for ip in stale_ips:
        _counters.pop(ip, None)
    stale_conns = [ip for ip, count in _connections.items() if count <= 0]
    for ip in stale_conns:
        del _connections[ip]
    stale_warns = [k for k, t in _warned.items() if now - t > _WARN_INTERVAL * 2]
    for k in stale_warns:
        del _warned[k]
    while len(_counters) > _MAX_TRACKED_IPS:
        _counters.popitem(last=False)
    if len(_warned) > _MAX_TRACKED_IPS:
        sorted_warns = sorted(_warned.keys(), key=lambda k: _warned[k])
        for k in sorted_warns[: len(_warned) - _MAX_TRACKED_IPS]:
            del _warned[k]
