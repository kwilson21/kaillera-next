from playwright.sync_api import expect
from test_game_start_e2e import _load_rom, _open, _slot


def _play(server, room, name, *, host=False):
    role = "&host=1" if host else ""
    return f"{server}/play.html?room={room}&name={name}&game=ssb64{role}"


def test_escape_declines_and_a_later_room_remembers_it(browser, input_training_url, room):
    page = _open(browser, _play(input_training_url, room, "Host", host=True))
    try:
        dialog = page.locator("#training-consent-dialog")
        _load_rom(page)
        expect(dialog).to_be_visible()
        expect(page.locator("#start-btn")).to_be_disabled()
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(page.locator("#start-btn")).to_be_enabled()
        assert page.evaluate("JSON.parse(localStorage.getItem('kn-training-consent')).state") == "off"
        page.goto(_play(input_training_url, room + "B", "Host", host=True))
        expect(page.locator("#overlay")).to_be_visible()
        _load_rom(page)
        expect(page.locator("#start-btn")).to_be_enabled()
        expect(dialog).to_be_hidden()
    finally:
        page.close()


def test_sharing_choice_persists_and_can_be_withdrawn(browser, input_training_url, room):
    page = _open(browser, _play(input_training_url, room, "Host", host=True))
    try:
        _load_rom(page)
        page.get_by_role("button", name="Share match inputs", exact=True).click()
        page.wait_for_function("JSON.parse(localStorage.getItem('kn-training-consent'))?.state === 'sharing'")
        expect(page.locator("#start-btn")).to_be_enabled()
        expect(page.locator("#training-consent-setting")).to_have_text("Stop sharing match inputs")
        page.locator("#training-consent-setting").click()
        page.wait_for_function("JSON.parse(localStorage.getItem('kn-training-consent'))?.state === 'off'")
        expect(page.locator("#toolbar-training-consent")).to_be_hidden()
        receipt = page.evaluate("JSON.parse(localStorage.getItem('kn-training-consent')).receipt")
        consent = page.request.get(
            f"{input_training_url}/api/input-training/consent", headers={"Authorization": f"Bearer {receipt}"}
        )
        assert consent.json()["acceptedNoticeVersion"] is None
    finally:
        page.close()


def test_player_can_join_a_live_match_when_sharing_is_unavailable(browser, input_training_url, room):
    host = _open(browser, _play(input_training_url, room, "Host", host=True))
    guest = None
    try:
        _load_rom(host)
        host.get_by_role("button", name="Play without sharing").click()
        host.locator("#start-btn").click()
        host.wait_for_function("!!window.KNState.matchId")
        guest = _open(browser, _play(input_training_url, room, "Guest"))
        guest.route("**/api/input-training/**", lambda route: route.abort())
        guest.wait_for_function("!!window.KNState.matchId")
        _load_rom(guest)
        expect(guest.locator("#training-consent-dialog")).to_be_visible()
        assert guest.evaluate("!(window._playerSlot >= 0)")
        guest.get_by_role("button", name="Share match inputs", exact=True).click()
        assert _slot(guest) == 1
        guest.wait_for_function("JSON.parse(localStorage.getItem('kn-training-consent'))?.state === 'off'")
    finally:
        if guest:
            guest.close()
        host.close()


def test_delayed_opt_in_cannot_undo_withdrawal(browser, input_training_url, room):
    page = _open(browser, _play(input_training_url, room, "Host", host=True))
    pending = []

    def hold_grant(route):
        if route.request.method == "POST":
            pending.append(route)
        else:
            route.continue_()

    def grant(request):
        return request.url.endswith("/api/input-training/consent") and request.method == "POST"

    try:
        page.route("**/api/input-training/consent", hold_grant)
        _load_rom(page)
        with page.expect_request(grant):
            page.get_by_role("button", name="Share match inputs", exact=True).click()
        expect(page.locator("#start-btn")).to_be_enabled()
        page.locator("#training-consent-setting").click()
        page.wait_for_function("JSON.parse(localStorage.getItem('kn-training-consent'))?.state === 'off'")
        with page.expect_response(lambda r: grant(r.request)) as result:
            pending.pop().continue_()
        assert result.value.status == 409
        expect(page.locator("#training-consent-setting")).to_have_text("Share match inputs…")
    finally:
        page.close()
