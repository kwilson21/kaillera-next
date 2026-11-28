"""
kaillera-next server entry point — V1 (browser-based EmulatorJS netplay).

Starts a single HTTP server on :27888 (the original Kaillera port) that handles:
  - Socket.IO signaling  (/socket.io/)
  - REST API             (/health, /list, /room)
  - Static web frontend  (/ → web/index.html, /static/roms/)

V2 will re-add TCP :45000 + UDP :45000 for Mupen64Plus native netplay.

Entry point: kaillera-server  (see pyproject.toml)
"""

import asyncio
import logging
import os
import signal
import sys
from contextlib import AsyncExitStack, asynccontextmanager
from types import FrameType

import socketio
import uvicorn
from uvicorn.main import STARTUP_FAILURE

from src import db, match_rotation, state, state_cache, training_capture, training_store
from src.api.app import cleanup_old_data, create_app
from src.api.signaling import (
    _cleanup_empty_rooms,
    configure_cors,
    finish_room_shutdown,
    renew_member_tokens,
    restore_member_reservations,
    rooms,
    set_shutting_down,
    sio,
)

log = logging.getLogger(__name__)

# Path to the web/ directory (one level above server/)
_WEB_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "web")


class _RoomServer(uvicorn.Server):
    def handle_exit(self, sig: int, frame: FrameType | None) -> None:
        # Uvicorn closes transports before ASGI lifespan shutdown runs.
        set_shutting_down()
        super().handle_exit(sig, frame)


@asynccontextmanager
async def lifespan(_app):
    async with AsyncExitStack() as resources:
        resources.push_async_callback(state_cache.close)
        await state_cache.init()
        await db.init_db()
        resources.push_async_callback(db.close_db)
        # The serving process can still save a room while database migrations run.
        restored = await state.init()
        resources.push_async_callback(state.close)
        if restored:
            rooms.update(restored)
            await restore_member_reservations()
        resources.callback(asyncio.create_task(_cleanup_empty_rooms()).cancel)
        resources.callback(asyncio.create_task(renew_member_tokens()).cancel)
        training_capture.store = training_store.configured_store()
        resources.callback(setattr, training_capture, "store", None)
        resources.callback(asyncio.create_task(cleanup_old_data(training_capture.store)).cancel)
        resources.callback(match_rotation.start_sweeper().cancel)
        try:
            yield
        finally:
            await finish_room_shutdown()
            if rooms:
                if state.enabled():
                    log.info("Shutting down gracefully, %d room(s) preserved in Redis", len(rooms))
                else:
                    log.info("Shutting down gracefully, %d room(s) lost (REDIS_URL not configured)", len(rooms))


def _configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)-8s %(name)s  %(message)s",
    )
    # httpx logs every request at INFO, and every Cloudflare D1 query is one
    # (the match-rotation sweep alone runs one a minute). Keep its warnings.
    logging.getLogger("httpx").setLevel(logging.WARNING)


def run() -> None:
    """Entry point called by `kaillera-server` CLI command."""
    from dotenv import load_dotenv

    load_dotenv()  # loads .env from cwd (server/) if it exists

    _configure_logging()

    _anthropic_key = os.getenv("ANTHROPIC_API_KEY")
    _vision_flag = os.getenv("DESYNC_VISION_ENABLED") == "1"
    if _vision_flag and _anthropic_key:
        print(f"[startup] vision enabled (key {_anthropic_key[:8]}…)")
    elif _anthropic_key:
        print("[startup] vision DISABLED (set DESYNC_VISION_ENABLED=1 to enable; key present)")
    else:
        print("[startup] vision DISABLED (no ANTHROPIC_API_KEY env var)")

    # On Render, also accept the service's own URL (e.g. https://x.onrender.com),
    # so the deployment works before and after the custom domain points at it.
    # Written back to the env var because create_app() reads it too.
    render_url = os.environ.get("RENDER_EXTERNAL_URL", "").strip().rstrip("/")
    configured = os.environ.get("ALLOWED_ORIGIN", "").strip()
    if render_url and configured and configured != "*" and render_url not in configured.split(","):
        os.environ["ALLOWED_ORIGIN"] = f"{configured},{render_url}"

    raw_origin = os.environ.get("ALLOWED_ORIGIN", "").strip()
    if not raw_origin:
        raw_origin = "*"
        log.warning("ALLOWED_ORIGIN not set — defaulting to '*' (allow all origins). Set ALLOWED_ORIGIN in production.")
    if raw_origin == "REQUIRED":
        log.error(
            "ALLOWED_ORIGIN environment variable is not set. Set it to your domain (e.g. 'https://yourdomain.com') or '*' for development."
        )
        sys.exit(1)
    # Support comma-separated origins: "https://a.com,https://b.com"
    if raw_origin == "*":
        allowed_origin = "*"
    elif "," in raw_origin:
        allowed_origin = [o.strip() for o in raw_origin.split(",") if o.strip()]
    else:
        allowed_origin = raw_origin
    if allowed_origin == "*":
        log.warning("CORS allowed origin is '*' — set ALLOWED_ORIGIN for production")
    log.info("CORS allowed origin: %s", allowed_origin)
    configure_cors(allowed_origin)

    app = create_app(lifespan=lifespan)

    # Serve web/ as static files — must be mounted BEFORE Socket.IO wraps the app
    from fastapi.staticfiles import StaticFiles

    web_dir = os.path.abspath(_WEB_DIR)
    if os.path.isdir(web_dir):
        app.mount("/static", StaticFiles(directory=os.path.join(web_dir, "static")), name="static")
        app.mount("/", StaticFiles(directory=web_dir, html=True), name="web")
        log.info("Serving web frontend from %s", web_dir)
        # The TypeScript bundles are build output, not in git: the Docker image
        # builds them, a checkout has to. Without them the pages cannot start.
        if not os.path.isfile(os.path.join(web_dir, "static", "dist", "kn-core.js")):
            log.error("web/static/dist/kn-core.js is missing: run `npm ci && npm run build` in the repo root")
    else:
        log.warning("web/ directory not found at %s — frontend not served", web_dir)

    # Wrap FastAPI with Socket.IO ASGI middleware
    socket_app = socketio.ASGIApp(sio, other_asgi_app=app)

    port = int(os.environ.get("PORT", "27888"))
    log.info("kaillera-next · continuing the legacy of Kaillera by Christophe Thibault")

    # HTTPS if certs are present (enables crossOriginIsolated on all browsers)
    cert_dir = os.path.join(os.path.dirname(__file__), "..", "..", "certs")
    cert_file = os.path.join(cert_dir, "cert.pem")
    key_file = os.path.join(cert_dir, "key.pem")
    ssl_kwargs = {}
    if os.path.exists(cert_file) and os.path.exists(key_file) and not os.environ.get("DISABLE_HTTPS"):
        ssl_kwargs["ssl_certfile"] = cert_file
        ssl_kwargs["ssl_keyfile"] = key_file
        # Extract hostname from cert for dev convenience
        try:
            import subprocess as _sp

            result = _sp.run(
                ["openssl", "x509", "-in", cert_file, "-noout", "-subject"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            cn = result.stdout.strip().split("CN=")[-1] if "CN=" in result.stdout else None
            if cn and cn != "localhost":
                log.info("Listening on :%d (HTTPS)", port)
                log.info("  https://%s/", cn)
            else:
                log.info("Listening on :%d (HTTPS)", port)
        except Exception:
            log.info("Listening on :%d (HTTPS)", port)
    else:
        log.info("Listening on :%d", port)

    trusted_proxies = os.environ.get("TRUSTED_PROXY_IPS", "").strip()
    if not trusted_proxies:
        trusted_proxies = "127.0.0.1"
        log.warning(
            "TRUSTED_PROXY_IPS not set — trusting only loopback. Set to your reverse proxy IP "
            "(or '*' for dev) so X-Forwarded-For headers are honored."
        )

    config = uvicorn.Config(
        socket_app,
        host="0.0.0.0",
        port=port,
        log_level="info",
        # Trust X-Forwarded-For/Proto from reverse proxy so logs show real
        # client IPs and the app sees the correct scheme (https).
        proxy_headers=True,
        forwarded_allow_ips=trusted_proxies,
        # Disable websocket-level keepalive pings — Socket.IO's Engine.IO
        # layer handles its own ping/pong. The websockets library's legacy
        # protocol has a race condition in _drain_helper that triggers
        # AssertionError when a connection closes mid-ping.
        ws_ping_interval=None,
        ws_ping_timeout=None,
        **ssl_kwargs,
    )
    if config.workers > 1:
        log.error("The signaling server requires a single Uvicorn worker")
        raise SystemExit(STARTUP_FAILURE)

    server = _RoomServer(config)
    # Uvicorn replays SIGTERM after draining. Preserve a clean CLI exit for
    # the default handler and let callers' installed handlers run as usual.
    term_handler = signal.getsignal(signal.SIGTERM)
    if term_handler == signal.SIG_DFL:
        signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        server.run()
    except KeyboardInterrupt:
        pass
    finally:
        if term_handler == signal.SIG_DFL:
            signal.signal(signal.SIGTERM, term_handler)
    if not server.started:
        raise SystemExit(STARTUP_FAILURE)
