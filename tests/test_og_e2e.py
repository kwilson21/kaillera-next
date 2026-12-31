"""E2E tests for OG card meta tags and the card images they point at.

Invite cards are prebuilt per game (scripts/generate_og_cards.py) and served
as static files from /static/og/cards/; see server/src/api/og.py.

Run: pytest tests/test_og_e2e.py -v
"""

import io
import re
from urllib.parse import urlsplit

import requests
from PIL import Image


def _og(html: str, prop: str) -> str | None:
    m = re.search(rf'property="og:{prop}" content="([^"]*)"', html)
    return m.group(1) if m else None


def test_homepage_og_tags(server_url):
    """Homepage has OG meta tags."""
    r = requests.get(f"{server_url}/", timeout=5, verify=False)
    assert r.status_code == 200
    assert 'property="og:title" content="kaillera-next"' in r.text
    assert re.search(r'property="og:description" content=".*Play retro games online', r.text)
    assert re.search(r'property="og:image" content=".*?/static/og/home\.png"', r.text)


def _assert_generic_og(html: str) -> None:
    """SEC-007: missing/private/passworded/expired rooms return generic homepage OG tags."""
    assert _og(html, "title") == "kaillera-next"
    assert re.search(r'property="og:description" content=".*Play retro games online', html)
    image_url = _og(html, "image") or ""
    assert image_url.endswith("/static/og/home.png")
    assert _og(html, "image:type") == "image/png"
    page_url = _og(html, "url") or ""
    assert urlsplit(page_url).path == "/" and not urlsplit(page_url).query
    assert 'name="twitter:card" content="summary_large_image"' in html
    for prop in ("title", "description", "image", "url"):
        val = _og(html, prop) or ""
        for leaked in ("TESTROOM", "Come watch", "ssb64-play", "ssb64-watch"):
            assert leaked not in val, f"og:{prop} leaked {leaked!r}: {val!r}"


def test_play_invite_og_tags(server_url):
    """SEC-007: nonexistent room play invite falls back to generic homepage OG tags."""
    r = requests.get(f"{server_url}/play.html?room=TESTROOM&game=ssb64", timeout=5, verify=False)
    assert r.status_code == 200
    _assert_generic_og(r.text)


def test_watch_invite_og_tags(server_url):
    """SEC-007: nonexistent room watch invite falls back to generic homepage OG tags."""
    r = requests.get(f"{server_url}/play.html?room=TESTROOM&game=ssb64&spectate=1", timeout=5, verify=False)
    assert r.status_code == 200
    _assert_generic_og(r.text)


def test_og_image_loads(server_url):
    """The image each invite's og:image names is served as a loadable 1200x630 image."""
    for query in ("room=ANYROOM&game=ssb64", "room=ANYROOM&game=ssb64&spectate=1", "room=ANYROOM"):
        page = requests.get(f"{server_url}/play.html?{query}", timeout=5, verify=False)
        assert page.status_code == 200
        image_url = _og(page.text, "image")
        assert image_url, f"no og:image for {query}"
        # The tag names the public https origin; fetch the same path from the test server.
        r = requests.get(f"{server_url}{urlsplit(image_url).path}", timeout=10, verify=False)
        assert r.status_code == 200, f"{image_url} -> {r.status_code}"
        assert r.headers["content-type"] == _og(page.text, "image:type")
        assert len(r.content) > 1000
        assert Image.open(io.BytesIO(r.content)).size == (1200, 630)
