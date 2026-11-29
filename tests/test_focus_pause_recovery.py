import subprocess
import textwrap
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SHARED_TS = ROOT / "web/src/page/shared.ts"
LOCKSTEP_JS = ROOT / "web/static/netplay-rollback.js"
RETROARCH_PATCH = ROOT / "build/patches/retroarch-deterministic-timing.patch"
CORE_JS = ROOT / "web/static/ejs/cores/mupen64plus_next_libretro.js"


def test_key_tracking_releases_held_keys_on_focus_loss():
    source = SHARED_TS.read_text()

    assert "function clearHeldKeysOnFocusLoss()" in source
    assert "function ensureKeyTrackingListeners()" in source
    assert "window.addEventListener('keydown', _keydownHandler, true)" in source
    assert "window.addEventListener('keyup', _keyupHandler, true)" in source
    assert "document.addEventListener('keydown', _keydownHandler, true)" in source
    assert "document.addEventListener('keyup', _keyupHandler, true)" in source
    assert "window.addEventListener('blur', _blurHandler, true)" in source
    assert "document.addEventListener('visibilitychange', _visibilityHandler, true)" in source
    assert "if (document.hidden) clearHeldKeysOnFocusLoss()" in source
    assert "window.removeEventListener('keydown', _keydownHandler, true)" in source
    assert "window.removeEventListener('keyup', _keyupHandler, true)" in source
    assert "document.removeEventListener('keydown', _keydownHandler, true)" in source
    assert "document.removeEventListener('keyup', _keyupHandler, true)" in source
    assert "window.removeEventListener('blur', _blurHandler, true)" in source
    assert "document.removeEventListener('visibilitychange', _visibilityHandler, true)" in source


def test_key_tracking_cached_keymap_captures_after_teardown_behavior():
    script = textwrap.dedent(
        r"""
        const listeners = new Map();
        const key = (scope, type) => `${scope}:${type}`;
        const add = (scope, type, fn) => {
          const k = key(scope, type);
          if (!listeners.has(k)) listeners.set(k, new Set());
          listeners.get(k).add(fn);
        };
        const remove = (scope, type, fn) => listeners.get(key(scope, type))?.delete(fn);
        const dispatch = (scope, evt) => {
          for (const fn of Array.from(listeners.get(key(scope, evt.type)) || [])) fn(evt);
        };
        global.document = {
          hidden: false,
          addEventListener: (type, fn) => add('document', type, fn),
          removeEventListener: (type, fn) => remove('document', type, fn),
          dispatchEvent: (evt) => dispatch('document', evt),
        };
        let savedMap = null;
        global.window = {
          document,
          KNState: { safeGet: () => savedMap },
          addEventListener: (type, fn) => add('window', type, fn),
          removeEventListener: (type, fn) => remove('window', type, fn),
        };
        (await import('./web/src/page/shared.ts')).installShared();

        const firstHeld = new Set();
        const cachedKeymap = window.KNShared.setupKeyTracking({ 65: 0 }, firstHeld);
        document.dispatchEvent({ type: 'keydown', keyCode: 65 });
        if (!firstHeld.has(65)) throw new Error('initial keydown was not captured');

        window.KNShared.teardownKeyTracking();
        const secondHeld = new Set();
        const reusedKeymap = window.KNShared.setupKeyTracking(cachedKeymap, secondHeld);
        if (reusedKeymap !== cachedKeymap) throw new Error('cached keymap was not reused');

        document.dispatchEvent({ type: 'keydown', keyCode: 65 });
        if (!secondHeld.has(65)) throw new Error('reused keymap did not recapture keydown');
        document.dispatchEvent({ type: 'keyup', keyCode: 65 });
        if (secondHeld.has(65)) throw new Error('keyup did not release reused keymap input');
        window.KNState.remapActive = true;
        document.dispatchEvent({ type: 'keydown', keyCode: 81 });
        if (secondHeld.has(81)) throw new Error('the key used to bind A was delivered to the game');
        savedMap = '{"81":0,"68":16}';
        window.KNShared.refreshKeyMap();
        window.KNState.remapActive = false;
        if (reusedKeymap[81] !== 0 || 65 in reusedKeymap) throw new Error('active map did not take the new binding');
        document.dispatchEvent({ type: 'keydown', keyCode: 68 });
        if (!secondHeld.has(68) || firstHeld.has(68)) throw new Error('rebind transferred keyboard ownership');
        savedMap = null;
        window.KNShared.refreshKeyMap();
        if (reusedKeymap[67] !== 0 || 81 in reusedKeymap || !secondHeld.has(68)) throw new Error('reset lost map or hold');
        document.dispatchEvent({ type: 'keyup', keyCode: 68 });
        if (secondHeld.has(68)) throw new Error('reset lost keyup');
        window.KNShared.teardownKeyTracking();
        if (window.KNShared.refreshKeyMap()) throw new Error('lobby refresh took keyboard ownership');
        """
    )

    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, text=True, capture_output=True, timeout=10)
    assert result.returncode == 0, result.stderr + result.stdout


def test_key_tracking_window_capture_survives_document_blocker():
    script = textwrap.dedent(
        r"""
        const listeners = new Map();
        const key = (scope, type) => `${scope}:${type}`;
        const add = (scope, type, fn) => {
          const k = key(scope, type);
          if (!listeners.has(k)) listeners.set(k, []);
          listeners.get(k).push(fn);
        };
        const remove = (scope, type, fn) => {
          const list = listeners.get(key(scope, type)) || [];
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        };
        const dispatch = (scope, evt) => {
          for (const fn of Array.from(listeners.get(key(scope, evt.type)) || [])) {
            if (evt._stopped) break;
            fn(evt);
          }
        };
        const browserDispatch = (evt) => {
          dispatch('window', evt);
          dispatch('document', evt);
        };
        global.document = {
          hidden: false,
          addEventListener: (type, fn) => add('document', type, fn),
          removeEventListener: (type, fn) => remove('document', type, fn),
        };
        global.window = {
          document,
          KNState: { safeGet: () => null },
          addEventListener: (type, fn) => add('window', type, fn),
          removeEventListener: (type, fn) => remove('window', type, fn),
        };
        (await import('./web/src/page/shared.ts')).installShared();

        document.addEventListener('keydown', (evt) => evt.stopImmediatePropagation(), true);
        document.addEventListener('keyup', (evt) => evt.stopImmediatePropagation(), true);

        const held = new Set();
        window.KNShared.setupKeyTracking({ 65: 0 }, held);

        browserDispatch({
          type: 'keydown',
          keyCode: 65,
          stopImmediatePropagation() { this._stopped = true; },
        });
        if (!held.has(65)) throw new Error('window keydown capture was blocked by document listener');

        browserDispatch({
          type: 'keyup',
          keyCode: 65,
          stopImmediatePropagation() { this._stopped = true; },
        });
        if (held.has(65)) throw new Error('window keyup capture was blocked by document listener');
        """
    )

    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, text=True, capture_output=True, timeout=10)
    assert result.returncode == 0, result.stderr + result.stdout


def test_unfocused_keyboard_input_is_suppressed_and_cleared():
    script = textwrap.dedent(
        """
        import assert from 'node:assert/strict';
        import { createShared } from './web/src/page/shared.ts';

        let focused = true;
        let gamepadReads = 0;
        global.document = { hidden: false, hasFocus: () => focused };
        global.window = {
          KNState: { touchInput: {} },
          GamepadManager: {
            readGamepad() {
              gamepadReads++;
              return null;
            },
          },
        };
        const shared = createShared();
        const held = new Set([65, 68]);
        const read = () => shared.readLocalInput(0, { 65: 0, 68: 16 }, held);
        assert.equal(read().buttons, 1);
        assert.notEqual(read().lx, 0);

        const readsBeforeBlur = gamepadReads;
        focused = false;
        const neutral = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
        assert.deepEqual(read(), neutral);
        assert.equal(gamepadReads, readsBeforeBlur);
        assert.equal(held.size, 0);

        focused = true;
        assert.deepEqual(read(), neutral);
        """
    )

    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT, text=True, capture_output=True, timeout=10)
    assert result.returncode == 0, result.stderr + result.stdout


def test_lockstep_clears_ejs_pause_flag_on_focus_and_visibility_return():
    source = LOCKSTEP_JS.read_text()

    assert "const _releaseLocalFocusInput = () => {" in source
    assert "const _clearEjsPauseFlag = (reason) => {" in source
    assert "if (emu) emu.paused = false;" in source
    assert "mod._platform_emscripten_update_window_hidden_cb?.(0)" in source
    assert "mod._toggleMainLoop?.(1)" in source
    assert "mod._cmd_unpause()" in source
    assert "RetroArch explicit unpause sent on" in source
    assert "_clearEjsPauseFlagWithRetries('tab visible')" in source
    assert "_clearEjsPauseFlagWithRetries('focus')" in source
    assert "_clearEjsPauseFlagWithRetries('pageshow')" in source
    assert "_clearEjsPauseFlag('tab hidden')" in source
    assert "_clearEjsPauseFlag('pagehide')" in source
    assert "_releaseLocalFocusInput()" in source


def test_lockstep_surfaces_and_recovers_browser_focus_loss():
    source = LOCKSTEP_JS.read_text()

    assert "let _focusRestoreHandler = null" in source
    assert "let _controlsFocusLost = false" in source
    assert "const _markControlsFocusLost = () => {" in source
    assert "setStatus('Click game to refocus controls')" in source
    assert "_config?.onToast?.('Game controls lost focus" in source
    assert "const _restoreControlsFocus = (reason = 'pointer') => {" in source
    assert "target.focus?.({ preventScroll: true })" in source
    assert "_syncLog(`TAB-FOCUS recovered via ${reason} f=${_frameNum}`)" in source

    start_idx = source.find("_focusRestoreHandler = (event) => {")
    stop_idx = source.find("const stopSync = () => {")
    assert start_idx != -1
    assert stop_idx != -1
    start_window = source[start_idx : source.index("    _pageHideHandler =", start_idx)]
    stop_window = source[stop_idx : source.index("\n  };", stop_idx)]

    assert "if (target?.closest?.('#toast-container')) return;" in start_window
    assert "target?.closest?.('#virtual-gamepad, #contextual-reset button, #reset-combo-hold')" in start_window
    assert "TAB-FOCUS recovered via ${reason}" in start_window
    assert "_clearEjsPauseFlagWithRetries(event?.type || reason, { guardInput: false })" in start_window
    assert "_restoreControlsFocus(event?.type || 'pointer')" in start_window
    assert "_clearEjsPauseFlagWithRetries(event?.type || 'pointer')" in start_window
    assert "document.addEventListener('pointerdown', _focusRestoreHandler, true)" in start_window
    assert "document.addEventListener('touchstart', _focusRestoreHandler, true)" in start_window

    assert "document.removeEventListener('pointerdown', _focusRestoreHandler, true)" in stop_window
    assert "document.removeEventListener('touchstart', _focusRestoreHandler, true)" in stop_window
    assert "_controlsFocusLost = false" in stop_window


def test_lockstep_retries_mobile_pause_clear_after_focus_return():
    source = LOCKSTEP_JS.read_text()

    assert "const EJS_PAUSE_CLEAR_RETRY_DELAYS_MS = [75, 250, 750, 1500]" in source
    assert "const _clearEjsPauseFlagWithRetries = (reason, { guardInput = true } = {}) => {" in source
    assert "if (guardInput)" in source
    assert "for (const delay of EJS_PAUSE_CLEAR_RETRY_DELAYS_MS)" in source
    assert "_clearEjsPauseFlag(`${reason}+${delay}ms`)" in source
    assert "if (typeof document !== 'undefined' && document.hidden) return" in source


def test_local_input_is_zeroed_while_emulator_resume_is_guarded():
    source = LOCKSTEP_JS.read_text()

    assert "let _resumeInputGuardUntil = 0" in source
    assert "const LIFECYCLE_RESYNC_INPUT_GUARD_MS = 5000" in source
    assert "let _lifecycleResyncPending = false" in source
    assert "const LIFECYCLE_RESYNC_PENDING_TIMEOUT_MS = 15000" in source
    assert "const suppressEjsPausedInput = !!window.EJS_emulator?.paused" in source
    assert "nowInput < _resumeInputGuardUntil || _lifecycleResyncPending" in source
    assert "suppressEjsPausedInput ||" in source
    assert "suppressResumeGuardInput" in source
    assert "? KNShared.ZERO_INPUT" in source


def test_socket_full_sync_guards_input_until_apply():
    # A return from the background only logs (test_bg_return_source.py); the
    # lifecycle guard is armed by the full syncs that still ask, such as the
    # sync-state chunk timeout's fallback below.
    source = LOCKSTEP_JS.read_text()

    assert "_lifecycleResyncStartedAt + LIFECYCLE_RESYNC_INPUT_GUARD_MS" in source
    assert "type: 'sync-request-full-socket'" in source
    assert "type: 'sync-state-socket'" in source
    # Answered over the socket, watched and followed up there (sync_follow_up.qnt).
    assert "_answerDirectSyncRequest(requesterSid, _requestIdFrom(msg.requestId), {\n      transport: 'socket'," in source
    assert "`${reason}: sent socket sync-request-full to host`" in source
    assert "_sendResyncRequest(hostPeer.dc, _beginResyncRequest(), 'sync-request-full');" in source
    assert "_noteLifecycleReturn('bg-return')" in source
    assert "_noteLifecycleReturn('pageshow')" in source
    assert "_resumeInputGuardUntil = now + EJS_RESUME_INPUT_GUARD_MS" in source
    assert "_clearLifecycleResyncGuard('sync apply')" in source
    assert "resume input guard shortened after sync apply" in source


def test_sync_state_chunk_timeout_falls_back_to_socket_resync():
    source = LOCKSTEP_JS.read_text()

    assert "const SYNC_CHUNK_TIMEOUT_MS = 3000" in source
    assert "sync chunks timeout:" in source
    assert "_requestSocketFullResync('sync-chunk-timeout')" in source
    assert "sync chunks progress:" in source
    assert "socket sync sent to slot=" in source
    assert "source=${source}" in source


def test_lockstep_stop_pauses_main_loop_before_restoring_raf():
    source = LOCKSTEP_JS.read_text()

    stop_idx = source.find("const stopSync = () => {")
    assert stop_idx != -1
    # The whole stopSync() body: a fixed-size window broke as the function grew.
    stop_window = source[stop_idx : source.find("\n  };", stop_idx)]

    pause_idx = stop_window.find("paused EJS main loop before restoring native rAF")
    restore_idx = stop_window.find("APISandbox.restoreAll()")
    assert pause_idx != -1
    assert restore_idx > pause_idx
    assert "if (_manualMode && stopMod?.pauseMainLoop)" in stop_window


def test_retroarch_visibility_pause_is_prevented_during_netplay():
    lockstep = LOCKSTEP_JS.read_text()
    patch = RETROARCH_PATCH.read_text()

    assert "window._knPreventRetroArchVisibilityPause = true" in lockstep
    assert "window._knPreventRetroArchVisibilityPause = false" in lockstep
    assert "window._knPreventRetroArchVisibilityPause" in patch
    assert "_platform_emscripten_update_window_hidden_cb(hidden)" in patch


def test_core_exports_explicit_pause_controls_for_mobile_lifecycle_recovery():
    patch = RETROARCH_PATCH.read_text()
    core = CORE_JS.read_text()

    assert "void cmd_unpause(void)" in patch
    assert "command_event(CMD_EVENT_UNPAUSE, NULL)" in patch
    assert "_cmd_unpause" in patch
    assert "_cmd_unpause" in core
