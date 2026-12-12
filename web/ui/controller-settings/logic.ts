import type { DetectedGamepad } from '../../input/gamepad-manager.ts';
import type { PadProfile } from '../../input/gamepad-profile.ts';
import {
  ANALOG_KEYS,
  type Captured,
  type CStickAxes,
  KEYBOARD_MAP_KEY,
  type KeyMap,
  type N64Button,
  RANGE_KEY,
} from './model.ts';

const KEY_NAMES: ReadonlyMap<number, string> = new Map([
  [8, 'Bksp'],
  [9, 'Tab'],
  [13, 'Enter'],
  [16, 'Shift'],
  [17, 'Ctrl'],
  [18, 'Alt'],
  [20, 'Caps'],
  [27, 'Esc'],
  [32, 'Space'],
  [37, '←'],
  [38, '↑'],
  [39, '→'],
  [40, '↓'],
  [46, 'Del'],
  [91, 'Meta'],
  [186, ';'],
  [187, '='],
  [188, ','],
  [189, '-'],
  [190, '.'],
  [191, '/'],
  [192, '`'],
  [219, '['],
  [220, '\\'],
  [221, ']'],
  [222, "'"],
]);

/** Decode saved JSON `keyboard-mapping` string, or return null if absent/invalid. */
export function savedKeyboardMap(saved: string | null): KeyMap | null {
  if (typeof saved !== 'string' || saved.length === 0) return null;
  let parsed: Record<string, number> | null = null;
  try {
    // SAFETY: parsed JSON value is validated entry-by-entry below before inclusion in KeyMap.
    const raw = JSON.parse(saved) as Record<string, number> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    parsed = raw;
  } catch {
    return null;
  }
  const canonicalKeyRe = /^[1-9]\d*$/;
  const entries = Object.entries(parsed);
  if (entries.length === 0) return null;
  const out: Record<string, number> = {};
  let validCount = 0;
  for (const [key, bit] of entries) {
    if (!canonicalKeyRe.test(key)) continue;
    const code = Number(key);
    if (
      Number.isSafeInteger(code) &&
      code > 0 &&
      typeof bit === 'number' &&
      Number.isInteger(bit) &&
      bit >= 0 &&
      bit <= 23
    ) {
      out[key] = bit;
      validCount += 1;
    }
  }
  return validCount > 0 ? out : null;
}

/** Turn key map around: N64 input bit -> keyCode. */
export function invertKeyMap(map: KeyMap): { readonly [bit: string]: number } {
  const entries: [string, number][] = [];
  for (const [keyCode, bit] of Object.entries(map)) {
    entries.push([String(bit), parseInt(keyCode, 10)]);
  }
  return Object.fromEntries(entries);
}

/** Return new key map with `keyCode` bound exclusively to `bit`. */
export function keyMapWithKey(map: KeyMap, keyCode: number, bit: number): KeyMap {
  if (!Number.isInteger(keyCode) || keyCode <= 0 || !Number.isInteger(bit) || bit < 0 || bit > 23) {
    return { ...map };
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(map)) {
    if (parseInt(key, 10) !== keyCode && value !== bit) {
      out[key] = value;
    }
  }
  out[String(keyCode)] = bit;
  return out;
}

export function keyName(code: number): string {
  const named = KEY_NAMES.get(code);
  if (named !== undefined) return named;
  if (code >= 65 && code <= 90) return String.fromCharCode(code);
  if (code >= 48 && code <= 57) return String(code - 48);
  if (code >= 96 && code <= 105) return `Num${code - 96}`;
  if (code >= 112 && code <= 123) return `F${code - 111}`;
  return '?';
}

export function groupLabel(group: N64Button['group']): string {
  if (group === 'dpad') return 'D-Pad';
  if (group === 'stick') return 'Analog Stick';
  if (group === 'cbutton') return 'C-Buttons';
  return group;
}

export const isStickBit = (bit: number): boolean => bit >= 16 && bit <= 19;
export const isCButtonBit = (bit: number): boolean => bit >= 20 && bit <= 23;

export function listeningText(type: 'gamepad' | 'keyboard', bit: number): string {
  if (type === 'keyboard') return 'Press a key...';
  return bit >= 16 && bit <= 23 ? 'Button or stick...' : 'Press a button...';
}

export function gamepadBindingName(bit: number, profile: PadProfile | null): string {
  if (!profile) return '—';
  for (const [button, mask] of Object.entries(profile.buttons)) {
    if (mask === 1 << bit) return `Btn ${button}`;
  }
  if (profile.axisButtons) {
    for (const [axis, masks] of Object.entries(profile.axisButtons)) {
      if (masks.pos & (1 << bit)) return `Axis${axis}+`;
      if (masks.neg & (1 << bit)) return `Axis${axis}-`;
    }
  }
  if (profile.axes) {
    for (const stick of Object.values(profile.axes)) {
      if (!stick) continue;
      if (stick.bits?.[0] === bit) return `Axis${stick.index}+`;
      if (stick.bits?.[1] === bit) return `Axis${stick.index}-`;
    }
  }
  return '—';
}

export function capturedInput(
  bit: number,
  buttons: ArrayLike<{ readonly pressed: boolean }>,
  axes: ArrayLike<number>,
  baseline: readonly number[],
  baselineButtons?: Set<number>,
): Captured | null {
  for (let i = 0; i < buttons.length; i += 1) {
    const pressed = Boolean(buttons[i]?.pressed);
    if (!pressed) {
      baselineButtons?.delete(i);
      continue;
    }
    if (baselineButtons?.has(i)) continue;
    return { kind: 'button', index: i };
  }
  if (!isStickBit(bit) && !isCButtonBit(bit)) return null;
  for (let index = 0; index < axes.length; index += 1) {
    const value = axes[index] ?? 0;
    const base = baseline[index] ?? 0;
    if (Number.isFinite(value) && Number.isFinite(base) && Math.abs(value) > 0.5 && Math.abs(value - base) > 0.3) {
      return { kind: 'axis', index, positive: value > 0 };
    }
  }
  return null;
}

type AxisButtonsMap = NonNullable<PadProfile['axisButtons']>;
type AxisButtonEntry = AxisButtonsMap[string];

function axisButtonsWithout(axisButtons: AxisButtonsMap, bit: number): Record<string, AxisButtonEntry> {
  const entries: [string, AxisButtonEntry][] = [];
  for (const [axis, masks] of Object.entries(axisButtons)) {
    const pos = masks.pos & ~(1 << bit);
    const neg = masks.neg & ~(1 << bit);
    if (pos !== 0 || neg !== 0) entries.push([axis, { pos, neg }]);
  }
  return Object.fromEntries(entries);
}

function buttonsWithout(buttons: PadProfile['buttons'], bit: number): Record<string, number> {
  const entries: [string, number][] = [];
  for (const [k, mask] of Object.entries(buttons)) {
    if (mask !== 1 << bit) entries.push([k, mask]);
  }
  return Object.fromEntries(entries);
}

export function profileAfterCapture(profile: PadProfile, bit: number, captured: Captured): PadProfile {
  const buttons = buttonsWithout(profile.buttons, bit);
  if (captured.kind === 'button') {
    const bound: PadProfile = { ...profile, buttons: { ...buttons, [String(captured.index)]: 1 << bit } };
    if (isStickBit(bit) && profile.axes) {
      const stickX = profile.axes.stickX;
      const stickY = profile.axes.stickY;
      return {
        ...bound,
        axes: {
          stickX: stickX && stickX.bits?.[0] !== bit && stickX.bits?.[1] !== bit ? stickX : null,
          stickY: stickY && stickY.bits?.[0] !== bit && stickY.bits?.[1] !== bit ? stickY : null,
        },
      };
    }
    if (isCButtonBit(bit) && profile.axisButtons) {
      return { ...bound, axisButtons: axisButtonsWithout(profile.axisButtons, bit) };
    }
    return bound;
  }
  if (isStickBit(bit)) {
    const group = bit === 16 || bit === 17 ? 'stickX' : 'stickY';
    const standard: readonly [number, number] = group === 'stickX' ? [16, 17] : [18, 19];
    const opposite = bit === standard[0] ? standard[1] : standard[0];
    const had = profile.axes?.[group]?.bits;
    const bits = captured.positive
      ? [bit, had?.[1] !== undefined && had[1] !== bit ? had[1] : opposite]
      : [had?.[0] !== undefined && had[0] !== bit ? had[0] : opposite, bit];
    return {
      ...profile,
      buttons,
      axes: { ...profile.axes, [group]: { index: captured.index, bits } },
    };
  }
  const cleared = axisButtonsWithout(profile.axisButtons ?? {}, bit);
  const masks = cleared[String(captured.index)] ?? { pos: 0, neg: 0 };
  const pressed = captured.positive
    ? { ...masks, pos: masks.pos | (1 << bit) }
    : { ...masks, neg: masks.neg | (1 << bit) };
  return { ...profile, buttons, axisButtons: { ...cleared, [String(captured.index)]: pressed } };
}

const C_X_MASK = (1 << 20) | (1 << 21);
const C_Y_MASK = (1 << 22) | (1 << 23);

export function cStickAxes(axisButtons: PadProfile['axisButtons']): CStickAxes {
  let cx = -1;
  let cy = -1;
  if (axisButtons) {
    for (const [axis, masks] of Object.entries(axisButtons)) {
      const index = parseInt(axis, 10);
      if (masks.pos & C_X_MASK || masks.neg & C_X_MASK) cx = index;
      if (masks.pos & C_Y_MASK || masks.neg & C_Y_MASK) cy = index;
    }
  }
  return { cx: cx < 0 ? 2 : cx, cy: cy < 0 ? 3 : cy };
}

export const gameSettingKey = (romHash: string, key: string): string => `kn-gamepad:${romHash}:${key}`;

export function resetStorageKeys(romHash: string | null | undefined): readonly string[] {
  const keys: string[] = [];
  for (const key of ANALOG_KEYS) {
    keys.push(key);
    if (romHash) keys.push(gameSettingKey(romHash, key));
  }
  keys.push(KEYBOARD_MAP_KEY);
  return keys;
}

export const settingScope = (perGame: boolean | undefined): 'game' | 'global' => (perGame ? 'game' : 'global');

export function rangeFromSlider(position: string): number {
  const parsed = parseInt(position, 10);
  if (!Number.isFinite(parsed)) return 66;
  return Math.max(10, Math.min(100, parsed));
}

export const rangeText = (range: number): string => `${range}%`;

export function hundredthsFromSlider(position: string): number {
  const parsed = parseInt(position, 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(2, parsed / 100));
}

export const sliderHundredths = (value: number): string => String(Math.round(value * 100));
export const sensitivityText = (sensitivity: number): string => `${sensitivity.toFixed(1)}×`;
export const deadzoneText = (deadzone: number): string => deadzone.toFixed(2);
export const padStatusText = (displayName: string, profileName: string): string =>
  `${displayName.substring(0, 36)} (${profileName})`;

export function deadzoneRingRadius(full: number, deadzone: number): number {
  const clamped = Number.isFinite(deadzone) ? Math.max(0, Math.min(1, deadzone)) : 0;
  return Math.max(Math.round(full * clamped), 2);
}

export function rangeRingRadius(range: number): number {
  const clamped = Number.isFinite(range) ? Math.max(0, Math.min(100, range)) : 0;
  return Math.round(56 * (clamped / 100));
}

export function percentText(value: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `${safe < 0 ? '' : ' '}${String(Math.round(safe * 100)).padStart(3)}%`;
}

export interface SlotPadOption {
  readonly index: number;
  readonly label: string;
}

export function formatSlotPadOptions(
  detected: readonly DetectedGamepad[],
  displayName: (id: string) => string,
): readonly SlotPadOption[] {
  const options: SlotPadOption[] = [];
  for (const pad of detected) {
    options.push({
      index: pad.index,
      label: `#${pad.index + 1}: ${padStatusText(displayName(pad.id), pad.profileName)}`,
    });
  }
  return options;
}

export function sameRangeKey(a: string | null | undefined): string {
  return a ? gameSettingKey(a, RANGE_KEY) : RANGE_KEY;
}
