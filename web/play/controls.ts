import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import { InputSabWriter } from '../input/input-sab.ts';

/**
 * Libretro N64 Joypad bit positions matching `kn_write_controller` (`core/kn_host.c`):
 *   0: B, 3: START, 4..7: D-Pad U/D/L/R, 8: A, 10: L, 11: R, 12: Z (L2).
 */
export const N64_BTN_B = 1 << 0;
export const N64_BTN_START = 1 << 3;
export const N64_BTN_DUP = 1 << 4;
export const N64_BTN_DDOWN = 1 << 5;
export const N64_BTN_DLEFT = 1 << 6;
export const N64_BTN_DRIGHT = 1 << 7;
export const N64_BTN_A = 1 << 8;
export const N64_BTN_L = 1 << 10;
export const N64_BTN_R = 1 << 11;
export const N64_BTN_Z = 1 << 12;

const STICK_RANGE = 83;
const STICK_DEADZONE = 0.14;

const KEY_BUTTON_MAP = new Map<string, number>([
  ['KeyZ', N64_BTN_A],
  ['KeyK', N64_BTN_A],
  ['KeyX', N64_BTN_B],
  ['KeyJ', N64_BTN_B],
  ['Enter', N64_BTN_START],
  ['KeyQ', N64_BTN_L],
  ['KeyE', N64_BTN_R],
  ['ShiftLeft', N64_BTN_Z],
  ['ShiftRight', N64_BTN_Z],
  ['KeyU', N64_BTN_Z],
  ['Digit1', N64_BTN_DUP],
  ['Digit2', N64_BTN_DDOWN],
  ['Digit3', N64_BTN_DLEFT],
  ['Digit4', N64_BTN_DRIGHT],
]);

function scaleAxis(raw: number): number {
  if (!Number.isFinite(raw) || Math.abs(raw) < STICK_DEADZONE) return 0;
  const clamped = Math.max(-1, Math.min(1, raw));
  return Math.round(clamped * STICK_RANGE);
}

function readFirstGamepad(): N64Input | null {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return null;
  const pads = navigator.getGamepads();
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
  dispose(): void;
}

/**
 * Binds keyboard, Gamepad API, and optional touch buttons directly to `InputSabWriter` (D12).
 * Clears held & latched inputs automatically on window blur.
 */
export function bindLiveInputControls(inputSab: SharedArrayBuffer, target: Document): LiveInputBinding {
  const writer = new InputSabWriter(inputSab);
  const heldKeys = new Set<string>();
  let touchButtons = 0;
  let touchLx = 0;
  let touchLy = 0;
  let rafId: number | null = null;

  const isTypingTarget = (evTarget: EventTarget | null): boolean => {
    if (!(evTarget instanceof HTMLElement)) return false;
    if (evTarget.isContentEditable || evTarget.tagName === 'TEXTAREA') return true;
    if (evTarget instanceof HTMLInputElement) {
      const t = evTarget.type.toLowerCase();
      return t === 'text' || t === 'search' || t === 'email' || t === 'password' || t === 'url' || t === 'number';
    }
    return false;
  };

  const computeAndPublish = (): void => {
    let buttons = touchButtons;
    let lx = touchLx;
    let ly = touchLy;
    let cx = 0;
    let cy = 0;

    for (const code of heldKeys) {
      const bit = KEY_BUTTON_MAP.get(code);
      if (bit !== undefined) buttons |= bit;
    }

    if (heldKeys.has('ArrowLeft') || heldKeys.has('KeyA')) lx = -STICK_RANGE;
    else if (heldKeys.has('ArrowRight') || heldKeys.has('KeyD')) lx = STICK_RANGE;

    if (heldKeys.has('ArrowUp') || heldKeys.has('KeyW')) ly = -STICK_RANGE;
    else if (heldKeys.has('ArrowDown') || heldKeys.has('KeyS')) ly = STICK_RANGE;

    if (heldKeys.has('KeyF')) cx = -STICK_RANGE;
    else if (heldKeys.has('KeyH')) cx = STICK_RANGE;
    if (heldKeys.has('KeyT')) cy = -STICK_RANGE;
    else if (heldKeys.has('KeyG')) cy = STICK_RANGE;

    const pad = readFirstGamepad();
    if (pad) {
      buttons |= pad.buttons;
      if (pad.lx !== 0) lx = pad.lx;
      if (pad.ly !== 0) ly = pad.ly;
      if (pad.cx !== 0) cx = pad.cx;
      if (pad.cy !== 0) cy = pad.cy;
    }

    writer.publish({ buttons, lx, ly, cx, cy });
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (isTypingTarget(ev.target)) return;
    if (
      KEY_BUTTON_MAP.has(ev.code) ||
      ev.code.startsWith('Arrow') ||
      ev.code === 'KeyW' ||
      ev.code === 'KeyA' ||
      ev.code === 'KeyS' ||
      ev.code === 'KeyD'
    ) {
      ev.preventDefault();
    }
    heldKeys.add(ev.code);
    computeAndPublish();
  };

  const onKeyUp = (ev: KeyboardEvent): void => {
    heldKeys.delete(ev.code);
    computeAndPublish();
  };

  const onBlur = (): void => {
    heldKeys.clear();
    touchButtons = 0;
    touchLx = 0;
    touchLy = 0;
    writer.clearOnBlurOrAttemptChange();
  };

  const pollLoop = (): void => {
    computeAndPublish();
    rafId = globalThis.requestAnimationFrame(pollLoop);
  };

  target.addEventListener('keydown', onKeyDown);
  target.addEventListener('keyup', onKeyUp);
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
    dispose(): void {
      if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafId);
      }
      target.removeEventListener('keydown', onKeyDown);
      target.removeEventListener('keyup', onKeyUp);
      globalThis.removeEventListener('blur', onBlur);
      writer.clearOnBlurOrAttemptChange();
    },
  };
}
