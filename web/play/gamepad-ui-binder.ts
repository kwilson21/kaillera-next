import { createBrowserGamepadEnv, createGamepadManager, type GamepadEnv } from '../input/gamepad-manager.ts';
import {
  isPro2Gamepad,
  startSwitch2Usb,
  SWITCH2_READY_STATUS,
  type Switch2Control,
  type Switch2Host,
} from '../input/switch2-usb.ts';
import type { StorageLike } from '../ui/virtual-gamepad/vgp-model.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import type { Slice7BindersHandle } from './controls-diagnostics-binders.ts';
import { mountVgpRuntime } from './vgp-runtime.ts';

export interface GamepadUiBinderOptions {
  readonly doc: Document;
  readonly inputSab: SharedArrayBuffer | null;
  readonly storage?: StorageLike | null | undefined;
  readonly getTouchSink: () => VgpInputSink | null | undefined;
  readonly getRomHash: () => string | null;
  readonly getLocalSlot: () => number | null;
  readonly isSpectator: () => boolean;
  readonly isPlaying: () => boolean;
  readonly getS7Binders: () => Slice7BindersHandle | null;
  readonly onGamepadPresenceChange?: ((hasGamepad: boolean) => void) | undefined;
  readonly switch2Host?: Switch2Host | undefined;
  readonly gamepadEnv?: GamepadEnv | undefined;
}

const SWITCH2_PROMPT_TEXT = 'No controller · Switch 2 USB-C?';

interface ClickableTab {
  click(): void;
  focus?(): void;
}

function isClickableTab(el: Element | null): el is Element & ClickableTab {
  return Boolean(el && 'click' in el && typeof el.click === 'function');
}

/** Coordinates `GamepadManager`, Switch 2 USB handshake, lobby/gameplay badges, VGP suppression, and settings refresh. */
export function mountGamepadUiBinder(opts: GamepadUiBinderOptions) {
  const { doc } = opts;
  let [disposed, syncing, lastHasGamepad]: [boolean, boolean, boolean | null] = [false, false, null];
  const gamepadManager = createGamepadManager(
    opts.gamepadEnv ?? createBrowserGamepadEnv({ getRomHash: opts.getRomHash }),
  );
  const g = globalThis;
  const fallbackS2Host: Switch2Host | undefined =
    doc === g.document
      ? undefined
      : {
          // SAFETY: globalThis.navigator may expose WebUSB `usb` in Chromium; guarded at runtime by `isSupported()`.
          navigator: (typeof g.navigator !== 'undefined' ? g.navigator : undefined) as Switch2Host['navigator'],
          document: {
            get readyState() {
              return doc.readyState ?? 'complete';
            },
            get visibilityState() {
              return doc.visibilityState;
            },
            // SAFETY: HTMLElement implements Switch2Control (`switch2-usb` writes only boolean to `.hidden`).
            getElementById: (id) => doc.getElementById(id) as Switch2Control | null,
            addEventListener: doc.addEventListener?.bind(doc),
            removeEventListener: doc.removeEventListener?.bind(doc),
          },
        };
  const switch2 = startSwitch2Usb(opts.switch2Host ?? fallbackS2Host);
  const vgpRuntime = mountVgpRuntime({
    doc,
    inputSab: opts.inputSab,
    storage: opts.storage,
    physicalGamepadConnected: gamepadManager.getDetected().length > 0,
    getTouchSink: opts.getTouchSink,
  });

  const lobbySwitch2Btn = doc.getElementById(PLAY_IDS.lobbySwitch2Btn);
  const lobbySettingsBtn = doc.getElementById(PLAY_IDS.lobbyGamepadSettingsBtn);
  const onLobbyConnectClick = (): void => {
    void switch2.connect().catch(() => undefined);
  };
  const onLobbySettingsClick = (): void => {
    const tab = doc.querySelector?.('.kn-lobby-tab[data-lobby-tab="settings"]') ?? null;
    if (isClickableTab(tab)) {
      tab.click();
      tab.focus?.();
    }
  };
  lobbySwitch2Btn?.addEventListener('click', onLobbyConnectClick);
  lobbySettingsBtn?.addEventListener('click', onLobbySettingsClick);

  const syncLobbyBar = (hasGamepad: boolean, padLabel: string | null): void => {
    const bar = doc.getElementById(PLAY_IDS.lobbyGamepadBar);
    if (!bar) return;
    const textEl = doc.getElementById(PLAY_IDS.lobbyGamepadText);
    const connectBtn = lobbySwitch2Btn;
    const settingsBtn = lobbySettingsBtn;
    const setBarMode = (connected: boolean, prompt: boolean, waking: boolean, status: boolean): void => {
      bar.classList.toggle('is-connected', connected);
      bar.classList.toggle('is-prompt', prompt);
      bar.classList.toggle('is-waking', waking);
      bar.classList.toggle('is-status', status);
    };

    if (opts.isSpectator()) {
      setShown(bar, false);
      setShown(connectBtn, false);
      setShown(settingsBtn, false);
      setBarMode(false, false, false, false);
      return;
    }
    if (hasGamepad && padLabel) {
      setShown(bar, true);
      setBarMode(true, false, false, false);
      if (textEl) textEl.textContent = padLabel;
      setShown(connectBtn, false);
      setShown(settingsBtn, true);
      return;
    }
    const s2 = switch2.getState();
    if (s2.status.length > 0) {
      setShown(bar, true);
      setBarMode(false, s2.connectVisible, !s2.connectVisible, true);
      if (textEl) textEl.textContent = s2.status;
      setShown(connectBtn, s2.supported && s2.connectVisible);
      setShown(settingsBtn, false);
      return;
    }
    if (s2.supported && s2.connectVisible) {
      setShown(bar, true);
      setBarMode(false, true, false, false);
      if (textEl) textEl.textContent = SWITCH2_PROMPT_TEXT;
      setShown(connectBtn, true);
      setShown(settingsBtn, false);
      return;
    }
    setShown(bar, false);
    setBarMode(false, false, false, false);
    setShown(connectBtn, false);
    setShown(settingsBtn, false);
  };

  const sync = (): void => {
    if (disposed || syncing) return;
    syncing = true;
    try {
      const [detected, assignments, s7] = [
        gamepadManager.getDetected(),
        gamepadManager.getAssignments(),
        opts.getS7Binders(),
      ];
      const spectator = opts.isSpectator();
      const hasGamepad = !spectator && detected.length > 0;
      const pro2Listed = detected.some((p) => isPro2Gamepad(p));
      if (pro2Listed && !spectator) switch2.noteGamepadReady();
      else if (!pro2Listed && switch2.getState().status === SWITCH2_READY_STATUS) switch2.noteGamepadDisconnected();
      const assigned = assignments[String(opts.getLocalSlot() ?? 0)];
      const pad = assigned ? { id: assigned.gamepadId, profileName: assigned.profileName } : detected[0];
      const padLabel = pad ? `${gamepadManager.displayName(pad.id).substring(0, 40)} (${pad.profileName})` : null;
      const statusEl = doc.getElementById(PLAY_IDS.gamepadStatus);
      if (statusEl && !s7?.remapWizard.isActive()) {
        statusEl.textContent = padLabel ?? 'No controller — press any button to detect';
        statusEl.classList.toggle('gamepad-detected', Boolean(padLabel));
      }
      syncLobbyBar(hasGamepad, padLabel);
      setShown(doc.getElementById(PLAY_IDS.gamepadIndicator), opts.isPlaying() && hasGamepad);
      doc.getElementById(PLAY_IDS.game)?.classList.toggle('gamepad-connected', hasGamepad);
      vgpRuntime.setPhysicalGamepadConnected(hasGamepad);
      if (hasGamepad !== lastHasGamepad) {
        lastHasGamepad = hasGamepad;
        opts.onGamepadPresenceChange?.(hasGamepad);
      }
      if (s7?.getSettingsPanel()?.isOpen()) s7.getSettingsPanel()?.refreshGrid();
    } finally {
      syncing = false;
    }
  };

  const unsubSwitch2 = switch2.subscribe(sync);
  gamepadManager.start({ playerSlot: 0, onUpdate: sync });
  sync();
  return {
    gamepadManager,
    switch2,
    vgpRuntime,
    vgpBridge: {
      getVisibilityMode: () => vgpRuntime.getSnapshot().visibilityMode,
      setVisibilityMode: (m: 'auto' | 'show' | 'hide') => vgpRuntime.setVisibilityMode(m),
      openDesignMode: () => vgpRuntime.openDesignMode(),
    },
    sync,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unsubSwitch2();
      lobbySwitch2Btn?.removeEventListener?.('click', onLobbyConnectClick);
      lobbySettingsBtn?.removeEventListener?.('click', onLobbySettingsClick);
      switch2.dispose();
      vgpRuntime.dispose();
      gamepadManager.stop();
    },
  };
}
