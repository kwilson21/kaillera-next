import { createBrowserGamepadEnv, createGamepadManager } from '../input/gamepad-manager.ts';
import { startSwitch2Usb, type Switch2Control, type Switch2Host } from '../input/switch2-usb.ts';
import type { StorageLike } from '../ui/virtual-gamepad/vgp-model.ts';
import type { VgpInputSink } from '../ui/virtual-gamepad/vgp-view.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import type { Slice7BindersHandle } from './s7-binders.ts';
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
}

/** Coordinates `GamepadManager`, Switch 2 USB handshake, lobby/gameplay badges, VGP suppression, and settings refresh. */
export function mountGamepadUiBinder(opts: GamepadUiBinderOptions) {
  const { doc } = opts;
  let disposed = false;
  const gamepadManager = createGamepadManager(createBrowserGamepadEnv({ getRomHash: opts.getRomHash }));
  const g = globalThis;
  const s2Host: Switch2Host | undefined =
    doc === g.document
      ? undefined
      : {
          // SAFETY: globalThis.navigator may expose WebUSB `usb` in Chromium; guarded at runtime by `isSupported()`.
          navigator: (typeof g.navigator !== 'undefined' ? g.navigator : undefined) as Switch2Host['navigator'],
          document: {
            readyState: doc.readyState ?? 'complete',
            // SAFETY: HTMLElement implements Switch2Control (`switch2-usb` writes only boolean to `.hidden`).
            getElementById: (id) => doc.getElementById(id) as Switch2Control | null,
            addEventListener: doc.addEventListener?.bind(doc),
            removeEventListener: doc.removeEventListener?.bind(doc),
          },
        };
  const switch2 = startSwitch2Usb(s2Host);
  const vgpRuntime = mountVgpRuntime({
    doc,
    inputSab: opts.inputSab,
    storage: opts.storage,
    physicalGamepadConnected: gamepadManager.getDetected().length > 0,
    getTouchSink: opts.getTouchSink,
  });
  const sync = (): void => {
    if (disposed) return;
    const [detected, assignments, s7] = [
      gamepadManager.getDetected(),
      gamepadManager.getAssignments(),
      opts.getS7Binders(),
    ];
    const hasGamepad = !opts.isSpectator() && detected.length > 0;
    const statusEl = doc.getElementById(PLAY_IDS.gamepadStatus);
    if (statusEl && !s7?.remapWizard.isActive()) {
      const assigned = assignments[String(opts.getLocalSlot() ?? 0)];
      const pad = assigned ? { id: assigned.gamepadId, profileName: assigned.profileName } : detected[0];
      statusEl.textContent = pad
        ? `${gamepadManager.displayName(pad.id).substring(0, 40)} (${pad.profileName})`
        : 'No controller — press any button to detect';
      statusEl.classList.toggle('gamepad-detected', Boolean(pad));
    }
    setShown(doc.getElementById(PLAY_IDS.gamepadIndicator), opts.isPlaying() && hasGamepad);
    doc.getElementById(PLAY_IDS.game)?.classList.toggle('gamepad-connected', hasGamepad);
    for (let i = 0; i < 4; i += 1) {
      const [span, a] = [doc.querySelector?.(`.player-slot[data-slot="${i}"] .gamepad`), assignments[String(i)]];
      if (!span) continue;
      span.textContent = a ? '\uD83C\uDFAE' : '';
      span.setAttribute('title', a ? `${gamepadManager.displayName(a.gamepadId)} (${a.profileName})` : '');
    }
    vgpRuntime.setPhysicalGamepadConnected(hasGamepad);
    if (s7?.getSettingsPanel()?.isOpen()) s7.getSettingsPanel()?.refreshGrid();
  };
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
      if (!disposed) void [(disposed = true), switch2.dispose(), vgpRuntime.dispose(), gamepadManager.stop()];
    },
  };
}
