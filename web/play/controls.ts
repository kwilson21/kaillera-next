import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { createSafeGamepadStorage, type GamepadManager, type GamepadStorageLike } from '../input/gamepad-manager.ts';
import { InputSabWriter } from '../input/input-sab.ts';
import { loadSavedWizardKeyMap, resolveEventKeyCode } from '../input/remap-step.ts';
import { createStickDeadband } from '../input/stick-deadband.ts';
import { createKeyboardInputTracker, DEFAULT_V2_KEYMAP, isMappedGameCode } from './keyboard-input.ts';
import { PLAY_IDS } from './play-ids.ts';

/**
 * Libretro N64 Joypad bit positions matching `kn_write_controller` (`core/kn_host.c:421-426`):
 *   0: A (JOYPAD_B), 1: B (JOYPAD_Y), 3: START, 4..7: D-Pad U/D/L/R, 10: L, 11: R, 12: Z (L2).
 */
export const N64_BTN_A = 1 << 0;
export const N64_BTN_B = 1 << 1;
export const N64_BTN_START = 1 << 3;
export const N64_BTN_DUP = 1 << 4;
export const N64_BTN_DDOWN = 1 << 5;
export const N64_BTN_DLEFT = 1 << 6;
export const N64_BTN_DRIGHT = 1 << 7;
export const N64_BTN_L = 1 << 10;
export const N64_BTN_R = 1 << 11;
export const N64_BTN_Z = 1 << 12;
const RESET_COMBO_MASK = N64_BTN_A | N64_BTN_B | N64_BTN_R | N64_BTN_Z;

const STICK_RANGE = 83;
const STICK_DEADZONE = 0.14;
const DIALOG_OPEN_SELECTOR = 'dialog[open], [role="dialog"]:not(.hidden):not([hidden])';

function isDialogElementShown(el: Element): boolean {
  if (el.tagName?.toLowerCase() === 'dialog') return true;
  if ('closest' in el && typeof el.closest === 'function') {
    return el.closest('[hidden], .hidden') === null;
  }
  return true;
}

export interface GamepadButtonLike {
  readonly pressed: boolean;
}

export interface GamepadLike {
  readonly connected: boolean;
  readonly buttons: readonly (GamepadButtonLike | null | undefined)[];
  readonly axes: readonly number[];
}

export interface LiveInputOptions {
  readonly getGamepads?: (() => readonly (GamepadLike | null | undefined)[]) | undefined;
  readonly gamepadManager?:
    | Pick<GamepadManager, 'start' | 'stop' | 'setPlayerSlot' | 'readGamepad' | 'nativeGetGamepads'>
    | undefined;
  readonly storage?: Pick<GamepadStorageLike, 'getItem'> | undefined;
  readonly getLocalSlot?: (() => number | null) | undefined;
  readonly keyMap?: Readonly<Record<string, number>> | undefined;
  readonly hasFocus?: (() => boolean) | undefined;
  readonly ownsGamepadLifecycle?: boolean | undefined;
}

function scaleAxis(raw: number): number {
  if (!Number.isFinite(raw) || Math.abs(raw) < STICK_DEADZONE) return 0;
  const clamped = Math.max(-1, Math.min(1, raw));
  return Math.round(clamped * STICK_RANGE);
}

function readFirstGamepad(getGamepads?: () => readonly (GamepadLike | null | undefined)[]): N64Input | null {
  const pads = getGamepads
    ? getGamepads()
    : typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
      ? navigator.getGamepads()
      : null;
  if (!pads) return null;
  for (const pad of pads) {
    if (!pad || !pad.connected) continue;
    let buttons = 0;
    if (pad.buttons[0]?.pressed) buttons |= N64_BTN_A;
    if (pad.buttons[1]?.pressed || pad.buttons[2]?.pressed) buttons |= N64_BTN_B;
    if (pad.buttons[9]?.pressed) buttons |= N64_BTN_START;
    if (pad.buttons[4]?.pressed) buttons |= N64_BTN_L;
    if (pad.buttons[5]?.pressed) buttons |= N64_BTN_R;
    if (pad.buttons[6]?.pressed || pad.buttons[7]?.pressed) buttons |= N64_BTN_Z;
    if (pad.buttons[12]?.pressed) buttons |= N64_BTN_DUP;
    if (pad.buttons[13]?.pressed) buttons |= N64_BTN_DDOWN;
    if (pad.buttons[14]?.pressed) buttons |= N64_BTN_DLEFT;
    if (pad.buttons[15]?.pressed) buttons |= N64_BTN_DRIGHT;
    return {
      buttons,
      lx: scaleAxis(pad.axes[0] ?? 0),
      ly: scaleAxis(pad.axes[1] ?? 0),
      cx: scaleAxis(-(pad.axes[2] ?? 0)),
      cy: scaleAxis(pad.axes[3] ?? 0),
    };
  }
  return null;
}

export interface LiveInputBinding {
  setTouchButton(mask: number, pressed: boolean): void;
  setResetComboHeld(held: boolean): void;
  pulseButtons(mask: number): void;
  setTouchStick(lx: number, ly: number): void;
  setTouchCStick(cx: number, cy: number): void;
  setTouchButtons(buttons: number, cx: number, cy: number): void;
  clearTouchLatches(): void;
  reloadBindings(nextKeyMap?: Readonly<Record<string, number>> | null): void;
  setRemapPaused(paused: boolean): void;
  dispose(): void;
}

/**
 * Binds keyboard (`createKeyboardInputTracker`), Gamepad API, and optional touch buttons to `InputSabWriter` (D12).
 * Suppresses game keys while typing, remapping, or when a `<dialog open>` or visible `[role="dialog"]` is open, and clears
 * held & latched state on `blur` or hidden `visibilitychange`.
 */
export function bindLiveInputControls(
  inputSab: SharedArrayBuffer,
  target: Document,
  opts: LiveInputOptions = {},
): LiveInputBinding {
  const writer = new InputSabWriter(inputSab);
  const storage = opts.storage ?? createSafeGamepadStorage();
  const resolveInitialMap = (explicit?: Readonly<Record<string, number>> | null): Readonly<Record<string, number>> => {
    if (explicit && Object.keys(explicit).length > 0) return explicit;
    return loadSavedWizardKeyMap(storage) ?? DEFAULT_V2_KEYMAP;
  };
  let activeKeyMap: Readonly<Record<string, number>> = resolveInitialMap(opts.keyMap);
  let tracker = createKeyboardInputTracker(activeKeyMap);
  let touchButtons = 0;
  let resetComboHeld = false;
  let pulsedButtons = 0;
  let touchLx = 0;
  let touchLy = 0;
  let touchCx = 0;
  let touchCy = 0;
  let remapPaused = false;
  let rafId: number | null = null;
  let pulseRafId: number | null = null;
  const deadband = createStickDeadband();

  const isTypingTarget = (evTarget: EventTarget | null): boolean => {
    if (!evTarget || typeof HTMLElement === 'undefined' || !(evTarget instanceof HTMLElement)) return false;
    if (evTarget.isContentEditable || evTarget.tagName === 'TEXTAREA') return true;
    if (typeof HTMLInputElement !== 'undefined' && evTarget instanceof HTMLInputElement) {
      const t = evTarget.type.toLowerCase();
      return t === 'text' || t === 'search' || t === 'email' || t === 'password' || t === 'url' || t === 'number';
    }
    return false;
  };

  const isDialogOpen = (): boolean => {
    if (typeof target.querySelectorAll === 'function') {
      return Array.from(target.querySelectorAll(DIALOG_OPEN_SELECTOR)).some(isDialogElementShown);
    }
    const el = target.querySelector?.(DIALOG_OPEN_SELECTOR) ?? null;
    return el !== null && isDialogElementShown(el);
  };
  const isContextualResetKey = (evTarget: EventTarget | null, ev: KeyboardEvent): boolean => {
    if (!evTarget || typeof HTMLElement === 'undefined' || !(evTarget instanceof HTMLElement)) return false;
    const isActivate =
      ev.key === 'Enter' || ev.key === ' ' || ev.code === 'Enter' || ev.code === 'NumpadEnter' || ev.code === 'Space';
    if (!isActivate) return false;
    return typeof evTarget.closest === 'function' && evTarget.closest(`#${PLAY_IDS.contextualReset}`) !== null;
  };
  const isSuppressed = (evTarget: EventTarget | null, dialogOpen?: boolean): boolean =>
    remapPaused || isTypingTarget(evTarget) || (dialogOpen ?? isDialogOpen());

  const resolveToken = (ev: KeyboardEvent): string | null => {
    if (ev.code && isMappedGameCode(ev.code, activeKeyMap)) return ev.code;
    const kc = resolveEventKeyCode(ev);
    if (kc > 0 && isMappedGameCode(String(kc), activeKeyMap)) return String(kc);
    return null;
  };

  const computeAndPublish = (dialogOpen?: boolean): void => {
    const focused =
      typeof opts.hasFocus === 'function'
        ? opts.hasFocus()
        : typeof target?.hasFocus === 'function'
          ? target.hasFocus()
          : true;
    const suppressed = tracker.hasPendingInput() ? isSuppressed(target.activeElement ?? null, dialogOpen) : false;
    const kb = tracker.handleFocusState({
      focused,
      visible: !target.hidden,
      suppressed,
    });

    let buttons = remapPaused ? 0 : touchButtons | pulsedButtons | (resetComboHeld ? RESET_COMBO_MASK : 0) | kb.buttons;
    let lx = remapPaused ? 0 : kb.lx !== 0 ? kb.lx : touchLx;
    let ly = remapPaused ? 0 : kb.ly !== 0 ? kb.ly : touchLy;
    let cx = remapPaused ? 0 : kb.cx !== 0 ? kb.cx : touchCx;
    let cy = remapPaused ? 0 : kb.cy !== 0 ? kb.cy : touchCy;

    if (!remapPaused) {
      const slot = Math.max(0, opts.getLocalSlot?.() ?? 0);
      const pad = opts.gamepadManager ? opts.gamepadManager.readGamepad(slot) : readFirstGamepad(opts.getGamepads);
      if (pad) {
        buttons |= pad.buttons;
        if (pad.lx !== 0) lx = pad.lx;
        if (pad.ly !== 0) ly = pad.ly;
        if (pad.cx !== 0) cx = pad.cx;
        if (pad.cy !== 0) cy = pad.cy;
      }
    }

    writer.publish(deadband({ buttons, lx, ly, cx, cy }));
  };

  const cancelPulseRaf = (): void => {
    if (pulseRafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(pulseRafId);
    }
    pulseRafId = null;
  };

  const resetTouchState = (): void => {
    cancelPulseRaf();
    touchButtons = 0;
    resetComboHeld = false;
    pulsedButtons = 0;
    touchLx = 0;
    touchLy = 0;
    touchCx = 0;
    touchCy = 0;
  };

  const clearTouchAndSab = (): void => {
    resetTouchState();
    deadband.reset();
    writer.clearOnBlurOrAttemptChange();
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    const dialogOpen = isDialogOpen();
    if (isSuppressed(ev.target, dialogOpen) || isContextualResetKey(ev.target, ev)) return;
    const token = resolveToken(ev);
    if (!token) return;
    ev.preventDefault();
    tracker.keyDown(token);
    computeAndPublish(dialogOpen);
  };

  const onKeyUp = (ev: KeyboardEvent): void => {
    const token = resolveToken(ev);
    if (token) {
      tracker.keyUp(token);
      computeAndPublish();
    }
  };

  const onBlur = (): void => {
    tracker.handleBlur();
    clearTouchAndSab();
  };

  const onVisibilityChange = (): void => {
    const hidden = Boolean(target.hidden);
    tracker.handleVisibilityChange(hidden);
    if (hidden) {
      clearTouchAndSab();
    }
  };

  const pollLoop = (): void => {
    computeAndPublish();
    rafId = globalThis.requestAnimationFrame(pollLoop);
  };

  const initialSlot = Math.max(0, opts.getLocalSlot?.() ?? 0);
  const ownsGamepadLifecycle = opts.ownsGamepadLifecycle === true;
  if (ownsGamepadLifecycle) opts.gamepadManager?.start({ playerSlot: initialSlot });
  else opts.gamepadManager?.setPlayerSlot(initialSlot);
  const detachTouch: Array<() => void> = [];
  target.addEventListener('keydown', onKeyDown, true);
  target.addEventListener('keyup', onKeyUp, true);
  target.addEventListener('visibilitychange', onVisibilityChange);
  if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('blur', onBlur);
  if (typeof globalThis.requestAnimationFrame === 'function') {
    rafId = globalThis.requestAnimationFrame(pollLoop);
  }

  const binding: LiveInputBinding = {
    setTouchButton(mask: number, pressed: boolean): void {
      if (remapPaused) return;
      if (pressed) touchButtons |= mask;
      else touchButtons &= ~mask;
      computeAndPublish();
    },
    setResetComboHeld(held: boolean): void {
      const next = !remapPaused && held;
      if (next === resetComboHeld) return;
      resetComboHeld = next;
      computeAndPublish();
    },
    pulseButtons(mask: number): void {
      if (remapPaused) return;
      const nextMask = mask & 0xffff;
      if (nextMask === 0) return;
      pulsedButtons |= nextMask;
      computeAndPublish();
      cancelPulseRaf();
      if (typeof globalThis.requestAnimationFrame === 'function') {
        pulseRafId = globalThis.requestAnimationFrame(() => {
          pulseRafId = null;
          pulsedButtons = 0;
          computeAndPublish();
        });
      } else {
        pulsedButtons = 0;
        computeAndPublish();
      }
    },
    setTouchStick(lx: number, ly: number): void {
      if (remapPaused) return;
      touchLx = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(lx)));
      touchLy = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(ly)));
      computeAndPublish();
    },
    setTouchCStick(cx: number, cy: number): void {
      if (remapPaused) return;
      touchCx = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cx)));
      touchCy = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cy)));
      computeAndPublish();
    },
    setTouchButtons(buttons: number, cx: number, cy: number): void {
      if (remapPaused) return;
      touchButtons = buttons & 0xffff;
      touchCx = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cx)));
      touchCy = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cy)));
      computeAndPublish();
    },
    clearTouchLatches(): void {
      resetTouchState();
      computeAndPublish();
    },
    reloadBindings(nextKeyMap?: Readonly<Record<string, number>> | null): void {
      tracker.handleBlur();
      activeKeyMap = resolveInitialMap(nextKeyMap);
      tracker = createKeyboardInputTracker(activeKeyMap);
      computeAndPublish();
    },
    setRemapPaused(paused: boolean): void {
      remapPaused = paused;
      if (paused) {
        tracker.handleBlur();
        clearTouchAndSab();
      }
    },
    dispose(): void {
      cancelPulseRaf();
      if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      }
      if (ownsGamepadLifecycle) opts.gamepadManager?.stop();
      for (const off of detachTouch.splice(0)) off();
      target.removeEventListener('keydown', onKeyDown, true);
      target.removeEventListener('keyup', onKeyUp, true);
      target.removeEventListener('visibilitychange', onVisibilityChange);
      if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('blur', onBlur);
      tracker.handleBlur();
      clearTouchAndSab();
    },
  };
  if (typeof target.getElementById === 'function') {
    wireLiveTouchControls(
      target,
      (el, type, fn) => {
        el.addEventListener(type, fn);
        detachTouch.push(() => el.removeEventListener(type, fn));
      },
      binding,
    );
  }
  return binding;
}

export function wireLiveTouchControls(
  doc: Document,
  listen: (target: EventTarget, type: string, handler: (ev: Event) => void) => void,
  controls: Pick<LiveInputBinding, 'setTouchButton'>,
): void {
  const btns = [
    [PLAY_IDS.touchA, N64_BTN_A],
    [PLAY_IDS.touchB, N64_BTN_B],
    [PLAY_IDS.touchZ, N64_BTN_Z],
    [PLAY_IDS.touchStart, N64_BTN_START],
  ] as const;
  for (const [id, mask] of btns) {
    const el = doc.getElementById(id);
    if (!el) continue;
    const up = (ev: Event): void => void [ev.preventDefault(), controls.setTouchButton(mask, false)];
    listen(el, 'pointerdown', (ev) => void [ev.preventDefault(), controls.setTouchButton(mask, true)]);
    for (const evt of ['pointerup', 'pointercancel', 'pointerleave']) listen(el, evt, up);
  }
}
