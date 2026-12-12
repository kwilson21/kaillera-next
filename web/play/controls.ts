import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { InputSabWriter } from '../input/input-sab.ts';
import { createKeyboardInputTracker, DEFAULT_V2_KEYMAP, isMappedGameCode } from './keyboard-input.ts';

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
      cx: scaleAxis(pad.axes[2] ?? 0),
      cy: scaleAxis(pad.axes[3] ?? 0),
    };
  }
  return null;
}

export interface LiveInputBinding {
  setTouchButton(mask: number, pressed: boolean): void;
  setTouchStick(lx: number, ly: number): void;
  setTouchCStick(cx: number, cy: number): void;
  clearTouchLatches(): void;
  dispose(): void;
}

/**
 * Binds keyboard (`createKeyboardInputTracker`), Gamepad API, and optional touch buttons to `InputSabWriter` (D12).
 * Suppresses game keys while typing or when a `<dialog open>` or visible `[role="dialog"]` is open, and clears held &
 * latched state on `blur` or hidden `visibilitychange`.
 */
export function bindLiveInputControls(
  inputSab: SharedArrayBuffer,
  target: Document,
  opts: LiveInputOptions = {},
): LiveInputBinding {
  const writer = new InputSabWriter(inputSab);
  const tracker = createKeyboardInputTracker(DEFAULT_V2_KEYMAP);
  let touchButtons = 0;
  let touchLx = 0;
  let touchLy = 0;
  let touchCx = 0;
  let touchCy = 0;
  let rafId: number | null = null;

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
  const isSuppressed = (evTarget: EventTarget | null): boolean => isTypingTarget(evTarget) || isDialogOpen();

  const computeAndPublish = (): void => {
    const kb = tracker.handleFocusState({
      focused: true,
      visible: !target.hidden,
      suppressed: isSuppressed(target.activeElement ?? null),
    });

    let buttons = touchButtons | kb.buttons;
    let lx = kb.lx !== 0 ? kb.lx : touchLx;
    let ly = kb.ly !== 0 ? kb.ly : touchLy;
    let cx = kb.cx !== 0 ? kb.cx : touchCx;
    let cy = kb.cy !== 0 ? kb.cy : touchCy;

    const pad = readFirstGamepad(opts.getGamepads);
    if (pad) {
      buttons |= pad.buttons;
      if (pad.lx !== 0) lx = pad.lx;
      if (pad.ly !== 0) ly = pad.ly;
      if (pad.cx !== 0) cx = pad.cx;
      if (pad.cy !== 0) cy = pad.cy;
    }

    writer.publish({ buttons, lx, ly, cx, cy });
  };

  const resetTouchState = (): void => {
    touchButtons = 0;
    touchLx = 0;
    touchLy = 0;
    touchCx = 0;
    touchCy = 0;
  };

  const clearTouchAndSab = (): void => {
    resetTouchState();
    writer.clearOnBlurOrAttemptChange();
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (isSuppressed(ev.target)) return;
    if (!isMappedGameCode(ev.code)) return;
    ev.preventDefault();
    tracker.keyDown(ev.code);
    computeAndPublish();
  };

  const onKeyUp = (ev: KeyboardEvent): void => {
    tracker.keyUp(ev.code);
    if (isMappedGameCode(ev.code)) {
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

  target.addEventListener('keydown', onKeyDown);
  target.addEventListener('keyup', onKeyUp);
  target.addEventListener('visibilitychange', onVisibilityChange);
  globalThis.addEventListener('blur', onBlur);
  if (typeof globalThis.requestAnimationFrame === 'function') {
    rafId = globalThis.requestAnimationFrame(pollLoop);
  }

  return {
    setTouchButton(mask: number, pressed: boolean): void {
      if (pressed) touchButtons |= mask;
      else touchButtons &= ~mask;
      computeAndPublish();
    },
    setTouchStick(lx: number, ly: number): void {
      touchLx = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(lx)));
      touchLy = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(ly)));
      computeAndPublish();
    },
    setTouchCStick(cx: number, cy: number): void {
      touchCx = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cx)));
      touchCy = Math.max(-STICK_RANGE, Math.min(STICK_RANGE, Math.round(cy)));
      computeAndPublish();
    },
    clearTouchLatches(): void {
      resetTouchState();
      computeAndPublish();
    },
    dispose(): void {
      if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      }
      target.removeEventListener('keydown', onKeyDown);
      target.removeEventListener('keyup', onKeyUp);
      target.removeEventListener('visibilitychange', onVisibilityChange);
      globalThis.removeEventListener('blur', onBlur);
      tracker.handleBlur();
      clearTouchAndSab();
    },
  };
}
