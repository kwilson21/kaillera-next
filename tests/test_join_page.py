"""Invite page (/join, docs/landing-design.md §7.2 M2, W3): every state with
mocked /health and /room/{code} answers."""

import json
import time

import pytest
from playwright.sync_api import expect

from src.api.signaling import make_reconnect_token


def _room(host="Kaz", players=2, max_players=4, status="lobby", game_id="ssb64", closed=False):
    return {
        "room_code": "KAZ12345",
        "host_name": host,
        "player_count": players,
        "max_players": max_players,
        "spectator_count": 0,
        "status": status,
        "game_id": game_id,
        "closed": closed,
    }


def _mock(page, room=None, health=True):
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}) if health else r.abort())
    page.route(
        "**/room/*",
        lambda r: r.fulfill(json=room) if room is not None else r.fulfill(status=404, json={"error": "not found"}),
    )


@pytest.fixture
def invite(page, server_url):
    def go(query="?room=KAZ12345", **kw):
        _mock(page, **kw)
        page.goto(f"{server_url}/join{query}")
        expect(page.locator("#inv-loading")).to_be_hidden()
        return page

    return go


def _visible(page):
    return [
        s for s in ("inv-main", "inv-closed", "inv-unsupported", "inv-waking") if page.locator(f"#{s}").is_visible()
    ]


def test_waiting_room_leads_with_join(invite):
    page = invite(room=_room())
    assert _visible(page) == ["inv-main"]
    expect(page.locator("#inv-kicker")).to_have_text("Kaz invited you to play")
    expect(page.locator("#inv-title")).to_have_text("Super Smash Bros. 64")
    expect(page.locator("#inv-facts")).to_contain_text("2 of 4 in the room · waiting for players")
    join = page.locator("#inv-join")
    expect(join).to_have_text("Join the room")
    expect(join).to_have_class("btn primary big")
    assert join.get_attribute("href").endswith("/play.html?room=KAZ12345")
    watch = page.locator("#inv-watch")
    expect(watch).to_have_text("Watch instead")
    assert watch.get_attribute("href").endswith("/play.html?room=KAZ12345&spectate=1")
    expect(page.locator("#inv-join-hint")).to_have_text("needs your own SSB64 ROM (.z64 / .n64 / .v64 / .zip)")
    expect(page.locator("#inv-watch-hint")).to_have_text("no ROM needed")
    expect(page.locator("#inv-next")).to_contain_text("wait for Kaz to press Start")
    first = page.locator("#inv-stack > *").first
    expect(first).to_have_id("inv-join")
    assert page.title() == "Kaz invited you to play · kaillera-next"


def test_full_room_leads_with_watch(invite):
    page = invite(room=_room(players=4))
    expect(page.locator("#inv-fullline")).to_be_visible()
    expect(page.locator("#inv-facts")).to_contain_text("4 of 4 in the room · full")
    expect(page.locator("#inv-join")).to_have_text("Join when a slot opens")
    expect(page.locator("#inv-watch")).to_have_text("Watch")
    expect(page.locator("#inv-watch")).to_have_class("btn primary big")
    expect(page.locator("#inv-stack > *").first).to_have_id("inv-watch")


@pytest.mark.parametrize(
    ("record", "query", "token_room", "offer"),
    [
        (_room(players=4), "", "KAZ12345", False),
        (_room(closed=True), "", "KAZ12345", False),
        (dict(_room(players=4), hostReturnDeadline=1030000, serverTime=1000000), "", "KAZ12345", True),
        (dict(_room(closed=True), hostReturnDeadline=1030000, serverTime=1000000), "", "KAZ12345", True),
        (dict(_room(status="playing"), hostReturnDeadline=1030000, serverTime=1000000), "", "KAZ12345", True),
        (None, "", "KAZ12345", False),
        (dict(_room(closed=True), hostReturnDeadline=1030000, serverTime=1000000), "&spectate=1", "KAZ12345", False),
        (_room(players=4), "&spectate=1", "KAZ12345", False),
        (_room(closed=True), "", "OTHER123", False),
    ],
)
def test_invite_offers_a_saved_host_seat_only_in_its_own_retained_room(page, invite, record, query, token_room, offer):
    token = make_reconnect_token(token_room, "returning-host")
    page.clock.install(time="2025-01-01T00:00:00Z")
    page.clock.pause_at("2025-01-01T00:00:01Z")
    page.add_init_script(f"localStorage.setItem('kn-host-return:KAZ12345', {json.dumps(token)})")
    if record is not None:
        record = {
            **record, "role": "host", "player_name": "Kaz", "slot": 0,
            "serverTime": record.get("serverTime", 1000000), "returnDeadline": record.get("hostReturnDeadline"),
        }
    invite(query=f"?room=KAZ12345{query}", room=record)
    link = page.get_by_role("link", name="Return to room", exact=True)
    if offer:
        expect(link).to_be_visible()
        assert link.get_attribute("href") == "/play.html?room=KAZ12345&returnHost=1"
        expect(page.get_by_role("button", name="Open your own room")).to_be_visible()
        expect(page.get_by_role("timer")).to_contain_text("0:30")
        expect(page.locator("#closed-line")).to_contain_text("The host disconnected.")
        expect(page.get_by_role("link", name="Watch")).to_have_count(0)
    else:
        expect(link).to_have_count(0)


def test_host_invite_stops_offering_return_at_the_deadline(page, invite):
    token = make_reconnect_token("KAZ12345", "returning-host")
    page.add_init_script(f"localStorage.setItem('kn-host-return:KAZ12345', {json.dumps(token)})")
    invite(room=dict(
        _room(), hostReturnDeadline=102000, returnDeadline=102000, serverTime=100000,
        role="host", player_name="Kaz", slot=0,
    ))
    expect(page.get_by_role("link", name="Return to room")).to_be_visible()
    expect(page.get_by_role("link", name="Return to room")).to_have_count(0, timeout=4000)
    expect(page.get_by_role("timer")).to_have_text("0:00")


def test_match_in_progress_says_you_join_mid_match(invite):
    page = invite(room=_room(status="playing", game_id="smash-remix"))
    expect(page.locator("#inv-title")).to_have_text("Smash Remix")
    expect(page.locator("#inv-facts")).to_contain_text("in game")
    expect(page.locator("#inv-join-hint")).to_contain_text("Smash Remix ROM")
    expect(page.locator("#inv-next")).to_contain_text("you join Kaz's match in progress")


def test_spectator_link(invite):
    page = invite("?room=KAZ12345&spectate=1", room=_room())
    expect(page.locator("#inv-kicker")).to_have_text("Watch Kaz's room")
    expect(page.locator("#inv-stack > *").first).to_have_id("inv-watch")
    expect(page.locator("#inv-join")).to_have_text("Join if a slot opens · needs your ROM")
    expect(page.locator("#inv-fullline")).to_be_hidden()
    expect(page.locator("#inv-next")).to_contain_text("you'll see the game as it plays")


def test_closed_room_names_the_host(invite):
    page = invite(room=_room(closed=True))
    assert _visible(page) == ["inv-closed"]
    expect(page.locator("#closed-title")).to_have_text("Kaz's room has closed.")
    expect(page.locator("#closed-line")).to_contain_text("Ask Kaz for a new link")
    page.locator("#open-own").click()
    page.wait_for_url("**/play.html?room=*&mode=rollback")
    expect(page.locator("#host-controls")).to_be_visible()


def test_unknown_room_is_closed_without_a_name(invite):
    page = invite(room=None)
    expect(page.locator("#closed-title")).to_have_text("This room has closed.")


def test_missing_code_is_closed_without_asking_the_server(page, server_url):
    calls = []
    page.route("**/room/*", lambda r: (calls.append(r.request.url), r.fulfill(status=404)))
    page.goto(f"{server_url}/join")
    expect(page.locator("#closed-title")).to_have_text("This room has closed.")
    assert calls == []


def test_host_name_is_text_not_html(invite):
    page = invite(room=_room(host='<img src=x onerror="window.pwned=1">'))
    expect(page.locator("#inv-kicker")).to_contain_text("<img")
    assert page.locator("#inv-main img").count() == 0


def test_waking_then_the_room(page, server_url):
    up = {"on": False}
    page.add_init_script("window.__KN_WAKE_ART_CYCLE_MS__ = 0")
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}) if up["on"] else r.abort())
    page.route("**/room/*", lambda r: r.fulfill(json=_room()))
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-waking")).to_be_visible()
    expect(page.locator("#inv-waking")).to_have_attribute("role", "status")
    stage = page.locator("#inv-waking .wake-art")
    expect(stage).to_have_attribute("aria-hidden", "true")
    expect(stage.locator('[data-art="a"]')).to_have_class("wake-art-view is-active")
    expect(stage.locator('[data-art="c"]')).to_have_class("wake-art-view")
    expect(stage.locator('[data-art="b"]')).to_have_class("wake-art-view wake-rollback")
    page.evaluate("window.__KN_WAKE_ART_STEP__()")
    expect(stage.locator('[data-art="c"]')).to_have_class("wake-art-view is-active")
    expect(page.locator("#elapsed")).to_be_visible()
    expect(page.locator("#inv-waking .prog")).to_be_visible()
    expect(page.locator("#inv-waking")).to_contain_text("The room server naps when nobody's around")
    assert page.locator("#inv-waking #viz").count() == 0
    assert page.locator("#inv-waking #viz-send").count() == 0
    up["on"] = True
    expect(page.locator("#inv-main")).to_be_visible(timeout=10000)
    expect(page.locator("#inv-waking")).to_be_hidden()
    expect(stage.locator('[data-art="a"]')).to_have_class("wake-art-view is-active")
    expect(stage.locator('[data-art="c"]')).to_have_class("wake-art-view")
    expect(stage.locator('[data-art="b"]')).to_have_class("wake-art-view wake-rollback")


def test_waking_sends_one_direct_origin_wake_request(page, server_url):
    direct_wakes = []
    page.route("**/health", lambda route: route.abort())
    page.route(f"{server_url}/join*", lambda route: _landing_with_origin(route, "https://wake-origin.example"))
    page.route(
        "**://wake-origin.example/health*",
        lambda route: (direct_wakes.append(route.request.url), route.fulfill(status=204)),
    )
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-waking")).to_be_visible()
    page.wait_for_timeout(3500)
    assert direct_wakes == ["https://wake-origin.example/health"]
    expect(page.locator("#inv-waking")).to_be_visible()  # same-origin health still controls the page state


def test_wake_duration_is_reported_once_after_health_recovers(page, server_url):
    ready = {"value": False}
    health_calls = {"count": 0}
    reports = []
    page.route(f"{server_url}/join*", lambda route: _landing_with_origin(route, "https://wake-origin.example"))

    def health(route):
        health_calls["count"] += 1
        if health_calls["count"] == 1:
            time.sleep(1.1)  # The initial probe is part of the wake duration.
        route.fulfill(json={"status": "ok"}) if ready["value"] else route.abort()

    page.route("**/health", health)
    page.route("**://wake-origin.example/health*", lambda route: route.fulfill(status=204))
    page.route("**/room/*", lambda route: route.fulfill(json=_room()))
    page.route("**/api/wake-event", lambda route: (reports.append(route.request.post_data_json), route.fulfill(status=204)))
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-waking")).to_be_visible()
    page.wait_for_timeout(1200)
    ready["value"] = True
    expect(page.locator("#inv-main")).to_be_visible(timeout=10000)
    page.wait_for_timeout(100)
    assert len(reports) == 1
    assert reports == [{"page": "invite", "elapsed_ms": reports[0]["elapsed_ms"], "direct_wake_sent": True}]
    assert reports[0]["elapsed_ms"] >= 4000
    page.wait_for_timeout(1200)
    assert len(reports) == 1


def test_ready_invite_page_does_not_report_a_wake(page, server_url):
    reports = []
    _mock(page, room=_room())
    page.route("**/api/wake-event", lambda route: (reports.append(route.request.post_data_json), route.fulfill(status=204)))
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-main")).to_be_visible()
    page.wait_for_timeout(100)
    assert reports == []


@pytest.mark.parametrize("origin", ["", "__KN_ORIGIN__", "{page_origin}"])
def test_waking_skips_direct_origin_wake_without_a_distinct_origin(page, server_url, origin):
    page.route("**/health", lambda route: route.abort())
    page.route(
        f"{server_url}/join*",
        lambda route: _landing_with_origin(route, origin.format(page_origin=server_url)),
    )
    page.add_init_script("""
      window.__directWakes = [];
      const originalFetch = window.fetch;
      window.fetch = function(input, options) {
        if (options?.mode === 'no-cors') window.__directWakes.push(String(input));
        return originalFetch.apply(this, arguments);
      };
    """)
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-waking")).to_be_visible()
    page.wait_for_timeout(500)
    assert page.evaluate("window.__directWakes") == []


def _landing_with_origin(route, origin):
    response = route.fetch()
    body = response.text().replace('content="__KN_ORIGIN__"', f'content="{origin}"')
    headers = {k: v for k, v in response.headers.items() if k.lower() != "content-security-policy"}
    headers.pop("content-length", None)
    route.fulfill(response=response, body=body, headers=headers)


def test_in_app_browser_banner(browser, server_url):
    ctx = browser.new_context(
        user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Discord/231.0"
    )
    page = ctx.new_page()
    _mock(page, room=_room())
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inapp")).to_be_visible()
    expect(page.locator("#inapp-text")).to_contain_text("Discord's built-in browser")
    expect(page.locator("#inv-main")).to_be_visible()  # the invite still works underneath
    ctx.close()


def test_no_banner_in_a_normal_browser(invite):
    page = invite(room=_room())
    expect(page.locator("#inapp")).to_be_hidden()


def test_room_updates_while_open(page, server_url):
    room = _room()
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.route("**/room/*", lambda r: r.fulfill(json=room))
    page.clock.install()
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-facts")).to_contain_text("2 of 4")
    room["player_count"] = 4
    page.clock.run_for(16000)
    expect(page.locator("#inv-facts")).to_contain_text("4 of 4 in the room · full")
    expect(page.locator("#inv-stack > *").first).to_have_id("inv-watch")


def test_room_invite_links_point_at_the_invite_page(browser, server_url, room):
    ctx = browser.new_context()
    ctx.add_init_script(
        "window.__copied = [];"
        "Object.defineProperty(navigator, 'share', { value: undefined });"
        "Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => window.__copied.push(t) } });"
    )
    host = ctx.new_page()
    host.goto(f"{server_url}/play.html?room={room}&host=1&name=Host")
    host.locator("#copy-link").click()
    host.locator("#kn-invite-dropdown .share-option", has_text="Play").click()
    host.locator("#copy-link").click()
    host.locator("#kn-invite-dropdown .share-option", has_text="Watch").click()
    host.wait_for_timeout(300)
    assert host.evaluate("window.__copied") == [
        f"{server_url}/join?room={room}",
        f"{server_url}/join?room={room}&spectate=1",
    ]
    ctx.close()


def test_failing_room_lookups_show_the_waiting_screen_until_it_answers(page, server_url):
    ok = {"on": False}
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.route("**/room/*", lambda r: r.fulfill(json=_room()) if ok["on"] else r.fulfill(status=500))
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-waking")).to_be_visible()  # not a blank loading screen
    expect(page.locator("#elapsed")).not_to_have_text("0:00", timeout=5000)  # the clock runs
    ok["on"] = True
    expect(page.locator("#inv-main")).to_be_visible(timeout=10000)


def test_an_older_room_answer_never_replaces_a_newer_one(page, server_url):
    held = []
    answers = iter([2, None, 4])  # None: hold this one and answer it last
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))

    def room(r):
        n = next(answers)
        if n is None:
            held.append(r)
        else:
            r.fulfill(json=_room(players=n))

    page.route("**/room/*", room)
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-facts")).to_contain_text("2 of 4")
    refresh = "document.dispatchEvent(new Event('visibilitychange'))"
    page.evaluate(refresh)  # this lookup hangs
    page.wait_for_timeout(300)
    assert len(held) == 1
    page.evaluate(refresh)  # a newer one answers first
    expect(page.locator("#inv-facts")).to_contain_text("4 of 4")
    held[0].fulfill(json=_room(players=2))
    page.wait_for_timeout(300)
    expect(page.locator("#inv-facts")).to_contain_text("4 of 4")


def test_mixed_case_room_ids_are_kept_exactly(page, server_url):
    asked = []
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))

    def room(r):
        asked.append(r.request.url.split("/room/")[1])
        r.fulfill(json=_room())

    page.route("**/room/*", room)
    page.goto(f"{server_url}/join?room=Case30X")
    expect(page.locator("#inv-main")).to_be_visible()
    assert asked[0] == "Case30X"
    assert page.locator("#inv-join").get_attribute("href").endswith("/play.html?room=Case30X")
    assert page.locator("#inv-watch").get_attribute("href").endswith("/play.html?room=Case30X&spectate=1")


def test_a_room_id_outside_the_server_pattern_is_not_looked_up(page, server_url):
    calls = []
    page.route("**/room/*", lambda r: (calls.append(r.request.url), r.fulfill(status=404)))
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.goto(f"{server_url}/join?room=ab%3Cx%3E")
    expect(page.locator("#closed-title")).to_have_text("This room has closed.")
    assert calls == []


def test_a_closed_room_that_comes_back_restores_the_invite(page, server_url):
    room = _room(closed=True)
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.route("**/room/*", lambda r: r.fulfill(json=room))
    page.clock.install()
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#closed-title")).to_have_text("Kaz's room has closed.")
    room["closed"] = False  # the host reconnected
    page.clock.run_for(16000)
    expect(page.locator("#inv-main")).to_be_visible()
    expect(page.locator("#inv-join")).to_be_visible()
    # And from the tab coming back, not only the timer.
    room["closed"] = True
    page.clock.run_for(16000)
    expect(page.locator("#inv-closed")).to_be_visible()
    room["closed"] = False
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    expect(page.locator("#inv-main")).to_be_visible()


def test_an_unknown_room_is_not_polled(page, server_url):
    calls = []
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.route("**/room/*", lambda r: (calls.append(1), r.fulfill(status=404, json={})))
    page.clock.install()
    page.goto(f"{server_url}/join?room=GONE1234")
    expect(page.locator("#closed-title")).to_have_text("This room has closed.")
    page.clock.run_for(40000)
    page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_timeout(300)
    assert len(calls) == 1


@pytest.mark.parametrize("action", ["inv-join", "inv-watch"])
def test_refreshes_keep_focus_on_the_chosen_action(page, server_url, action):
    room = _room(players=2)
    page.route("**/health", lambda r: r.fulfill(json={"status": "ok"}))
    page.route("**/room/*", lambda r: r.fulfill(json=room))
    page.clock.install()
    page.goto(f"{server_url}/join?room=KAZ12345")
    expect(page.locator("#inv-main")).to_be_visible()
    page.locator(f"#{action}").focus()
    room["player_count"] = 3  # ordinary refresh: same order
    page.clock.run_for(16000)
    expect(page.locator("#inv-facts")).to_contain_text("3 of 4")
    assert page.evaluate("document.activeElement.id") == action
    room["player_count"] = 4  # full: Watch moves first
    page.clock.run_for(16000)
    expect(page.locator("#inv-stack > *").first).to_have_id("inv-watch")
    assert page.evaluate("document.activeElement.id") == action
