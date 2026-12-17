export const KEYBOARD_AXIS_MAX = 83;

export interface KeyboardInputSample {
  readonly buttons: number;
  readonly lx: number;
  readonly ly: number;
  readonly cx: number;
  readonly cy: number;
}

export interface KeyboardFocusState {
  readonly focused: boolean;
  readonly visible: boolean;
  readonly suppressed?: boolean;
}

export interface KeyboardInputTracker {
  keyDown(code: string): boolean;
  keyUp(code: string): void;
  handleBlur(): void;
  handleVisibilityChange(hidden: boolean): void;
  handleFocusState(state: KeyboardFocusState): KeyboardInputSample;
  sample(): KeyboardInputSample;
  heldCount(): number;
  hasPendingInput(): boolean;
}

export type KeyboardKeyMap = Readonly<Record<string, number>>;

/** Physical `KeyboardEvent.code` mapping matching prod `DEFAULT_N64_KEYMAP` (`web/src/page/shared.ts`). */
export const DEFAULT_V2_KEYMAP = {
  KeyC: 0, // A (JOYPAD_B)
  KeyX: 1, // B (JOYPAD_Y)
  Enter: 3, // Start
  KeyV: 3, // Start alt
  ArrowUp: 4, // D-Up
  ArrowDown: 5, // D-Down
  ArrowLeft: 6, // D-Left
  ArrowRight: 7, // D-Right
  KeyT: 10, // L
  KeyY: 11, // R
  KeyZ: 12, // Z trigger
  KeyD: 16, // L-Stick Right (+lx)
  KeyA: 17, // L-Stick Left (-lx)
  KeyS: 18, // L-Stick Down (+ly)
  KeyW: 19, // L-Stick Up (-ly)
  KeyJ: 20, // C-Left (+cx)
  KeyL: 21, // C-Right (-cx)
  KeyK: 22, // C-Down (+cy)
  KeyI: 23, // C-Up (-cy)
} as const satisfies KeyboardKeyMap;

const ZERO_KEYBOARD_INPUT: KeyboardInputSample = Object.freeze({
  buttons: 0,
  lx: 0,
  ly: 0,
  cx: 0,
  cy: 0,
});

export function isMappedGameCode(code: string, keyMap: Readonly<Record<string, number>> = DEFAULT_V2_KEYMAP): boolean {
  return Object.hasOwn(keyMap, code);
}

/**
 * Computes digital N64 button bitmask and opposing-cancelled analog/C-stick axes
 * from a held set of physical `KeyboardEvent.code` strings.
 */
export function computeKeyboardInput(
  heldCodes: ReadonlySet<string>,
  keyMap: Readonly<Record<string, number>> = DEFAULT_V2_KEYMAP,
): KeyboardInputSample {
  let buttons = 0;
  let activeAxisMask = 0;

  for (const code of heldCodes) {
    if (!Object.hasOwn(keyMap, code)) continue;
    const bit = keyMap[code];
    if (bit === undefined || bit < 0) continue;
    if (bit < 16) {
      buttons |= 1 << bit;
    } else if (bit <= 23) {
      activeAxisMask |= 1 << (bit - 16);
    }
  }

  const axis = (posBit: number, negBit: number): number => {
    const pos = (activeAxisMask & (1 << (posBit - 16))) !== 0;
    const neg = (activeAxisMask & (1 << (negBit - 16))) !== 0;
    if (pos && neg) return 0;
    if (pos) return KEYBOARD_AXIS_MAX;
    if (neg) return -KEYBOARD_AXIS_MAX;
    return 0;
  };

  return {
    buttons,
    lx: axis(16, 17),
    ly: axis(18, 19),
    cx: axis(20, 21),
    cy: axis(22, 23),
  };
}

/**
 * Pure keyboard hold + sticky-tap tracker preserving sub-frame presses across replay gaps
 * and releasing all held/buffered keys on blur or hidden-tab visibility changes.
 */
export function createKeyboardInputTracker(
  keyMap: Readonly<Record<string, number>> = DEFAULT_V2_KEYMAP,
): KeyboardInputTracker {
  const held = new Set<string>();
  const recentlyPressed = new Set<string>();

  const clearAll = (): void => {
    held.clear();
    recentlyPressed.clear();
  };

  const sample = (): KeyboardInputSample => {
    const stickyAdded: string[] = [];
    if (recentlyPressed.size > 0) {
      for (const code of recentlyPressed) {
        if (!held.has(code)) {
          stickyAdded.push(code);
          held.add(code);
        }
      }
      recentlyPressed.clear();
    }
    const result = computeKeyboardInput(held, keyMap);
    for (const code of stickyAdded) held.delete(code);
    return result;
  };

  return {
    keyDown(code: string): boolean {
      if (!isMappedGameCode(code, keyMap)) return false;
      held.add(code);
      recentlyPressed.add(code);
      return true;
    },
    keyUp(code: string): void {
      held.delete(code);
    },
    handleBlur(): void {
      clearAll();
    },
    handleVisibilityChange(hidden: boolean): void {
      if (hidden) clearAll();
    },
    handleFocusState(state: KeyboardFocusState): KeyboardInputSample {
      if (!state.focused || !state.visible) {
        clearAll();
        return { ...ZERO_KEYBOARD_INPUT };
      }
      if (state.suppressed) {
        return { ...ZERO_KEYBOARD_INPUT };
      }
      return sample();
    },
    sample,
    heldCount(): number {
      return held.size;
    },
    hasPendingInput(): boolean {
      return held.size > 0 || recentlyPressed.size > 0;
    },
  };
}
