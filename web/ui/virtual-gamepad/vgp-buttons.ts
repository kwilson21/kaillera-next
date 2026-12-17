/**
 * N64 Virtual On-Screen Gamepad (VGP) button definitions, bitmask constants,
 * C-button axis mapping, and hit-testing geometry.
 *
 * Bit positions match `kn_write_controller` (`core/kn_host.c`) and `controls.ts`:
 *   0: A (JOYPAD_B), 1: B (JOYPAD_Y), 3: START, 4..7: D-Pad U/D/L/R, 10: L, 11: R, 12: Z (L2).
 * C-buttons map to right-stick axes `cx`/`cy` in `[-83, 83]` matching `N64_MAX` / `STICK_RANGE`.
 */

import type { N64Input } from '../../../shared/protocol/wire-codec.ts';
import type { InputSabWriter } from '../../input/input-sab.ts';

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

/** N64 analog C-button axis magnitude (matches `STICK_RANGE` in `controls.ts` and `N64_MAX` in v1 `shared.ts`). */
export const VGP_C_AXIS_MAX = 83;

/** Slide-to-press slop in CSS pixels: bridges narrow seams without bleeding across clusters. */
export const SLOP_PX = 8;

export type ButtonPlace = 'shoulders' | 'z' | 'start' | 'dpad' | 'ab' | 'cbuttons' | 'none';
export type VgpButtonKind = 'digital' | 'c-button';
export type VgpCAxis = 'cx' | 'cy';

export interface VgpButtonDef {
  readonly index: number;
  readonly label: string;
  readonly ariaLabel: string;
  readonly className: string;
  readonly place: ButtonPlace;
  readonly kind: VgpButtonKind;
  readonly mask: number;
  readonly cAxis: VgpCAxis | null;
  readonly cSign: -1 | 0 | 1;
}

export interface VgpRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SlideChange {
  readonly released: readonly number[];
  readonly pressed: readonly number[];
}

export interface VgpButtonOutput {
  readonly buttons: number;
  readonly cx: number;
  readonly cy: number;
}

/**
 * Canonical N64 virtual button list in hit-test priority & creation order.
 */
export const VGP_BUTTONS: readonly VgpButtonDef[] = Object.freeze([
  {
    index: 0,
    label: 'A',
    ariaLabel: 'A button',
    className: 'vgp-a',
    place: 'ab',
    kind: 'digital',
    mask: N64_BTN_A,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 1,
    label: 'B',
    ariaLabel: 'B button',
    className: 'vgp-b',
    place: 'ab',
    kind: 'digital',
    mask: N64_BTN_B,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 3,
    label: 'Start',
    ariaLabel: 'Start button',
    className: 'vgp-start',
    place: 'start',
    kind: 'digital',
    mask: N64_BTN_START,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 10,
    label: 'L',
    ariaLabel: 'L shoulder button',
    className: 'vgp-l',
    place: 'shoulders',
    kind: 'digital',
    mask: N64_BTN_L,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 11,
    label: 'R',
    ariaLabel: 'R shoulder button',
    className: 'vgp-r',
    place: 'shoulders',
    kind: 'digital',
    mask: N64_BTN_R,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 12,
    label: 'Z',
    ariaLabel: 'Z trigger button',
    className: 'vgp-z',
    place: 'z',
    kind: 'digital',
    mask: N64_BTN_Z,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 4,
    label: '▲',
    ariaLabel: 'D-Pad Up',
    className: 'vgp-du',
    place: 'dpad',
    kind: 'digital',
    mask: N64_BTN_DUP,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 5,
    label: '▼',
    ariaLabel: 'D-Pad Down',
    className: 'vgp-dd',
    place: 'dpad',
    kind: 'digital',
    mask: N64_BTN_DDOWN,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 6,
    label: '◀︎',
    ariaLabel: 'D-Pad Left',
    className: 'vgp-dl',
    place: 'dpad',
    kind: 'digital',
    mask: N64_BTN_DLEFT,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 7,
    label: '▶︎',
    ariaLabel: 'D-Pad Right',
    className: 'vgp-dr',
    place: 'dpad',
    kind: 'digital',
    mask: N64_BTN_DRIGHT,
    cAxis: null,
    cSign: 0,
  },
  {
    index: 23,
    label: 'CU',
    ariaLabel: 'C-Up button',
    className: 'vgp-cu',
    place: 'cbuttons',
    kind: 'c-button',
    mask: 0,
    cAxis: 'cy',
    cSign: -1,
  },
  {
    index: 22,
    label: 'CD',
    ariaLabel: 'C-Down button',
    className: 'vgp-cd',
    place: 'cbuttons',
    kind: 'c-button',
    mask: 0,
    cAxis: 'cy',
    cSign: 1,
  },
  {
    index: 20,
    label: 'CL',
    ariaLabel: 'C-Left button',
    className: 'vgp-cl',
    place: 'cbuttons',
    kind: 'c-button',
    mask: 0,
    cAxis: 'cx',
    cSign: 1,
  },
  {
    index: 21,
    label: 'CR',
    ariaLabel: 'C-Right button',
    className: 'vgp-cr',
    place: 'cbuttons',
    kind: 'c-button',
    mask: 0,
    cAxis: 'cx',
    cSign: -1,
  },
]);

const BUTTON_BY_INDEX = new Map<number, VgpButtonDef>(VGP_BUTTONS.map((def) => [def.index, def]));

/** Returns the placement slot for a button class name. */
export function buttonPlace(className: string): ButtonPlace {
  if (className === 'vgp-l' || className === 'vgp-r') return 'shoulders';
  if (className === 'vgp-z') return 'z';
  if (className === 'vgp-start') return 'start';
  if (className.startsWith('vgp-d')) return 'dpad';
  if (className === 'vgp-a' || className === 'vgp-b') return 'ab';
  if (className.startsWith('vgp-c')) return 'cbuttons';
  return 'none';
}

/** Looks up the canonical button definition for a numeric index (`0..23`). */
export function buttonDefByIndex(index: number): VgpButtonDef | undefined {
  return BUTTON_BY_INDEX.get(index);
}

/** Parses a button's `border-top-left-radius` CSS string into pixels. */
export function cornerRadius(borderTopLeftRadius: string): number {
  return parseFloat(borderTopLeftRadius) || 0;
}

/** Parses a `data-idx` string into a button index, or `undefined` when absent/invalid. */
export function buttonIndex(dataIdx: string | undefined): number | undefined {
  if (dataIdx === undefined) return undefined;
  const parsed = Number.parseInt(dataIdx, 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

/**
 * Exact visual outline hit-test: elliptical for round buttons (radius >= half shorter side - 2px),
 * rectangular otherwise. Zero-sized hidden copies never match.
 */
export function pointOnButton(box: VgpRect, radius: number, x: number, y: number): boolean {
  if (box.width <= 0 || box.height <= 0) return false;
  if (radius >= Math.min(box.width, box.height) / 2 - 2) {
    const rx = box.width / 2;
    const ry = box.height / 2;
    const dx = x - (box.left + rx);
    const dy = y - (box.top + ry);
    return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
  }
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

/** `pointOnButton` expanded by `slop` pixels on each side for slide-to-press tracking. */
export function pointNearButton(box: VgpRect, radius: number, x: number, y: number, slop: number = SLOP_PX): boolean {
  if (box.width <= 0 || box.height <= 0) return false;
  if (radius >= Math.min(box.width, box.height) / 2 - 2) {
    const rx = box.width / 2 + slop;
    const ry = box.height / 2 + slop;
    const dx = x - (box.left + box.width / 2);
    const dy = y - (box.top + box.height / 2);
    return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
  }
  return x >= box.left - slop && x <= box.right + slop && y >= box.top - slop && y <= box.bottom + slop;
}

export interface HitTestableButton {
  readonly index: number | undefined;
  readonly box: VgpRect;
  readonly radius: number;
}

/** Distance in CSS pixels from `(x, y)` to a button's outline (`0` inside, `Infinity` when hidden). */
export function buttonEdgeDistance(box: VgpRect, radius: number, x: number, y: number): number {
  if (box.width <= 0 || box.height <= 0) return Number.POSITIVE_INFINITY;
  if (radius >= Math.min(box.width, box.height) / 2 - 2) {
    const rx = box.width / 2;
    const ry = box.height / 2;
    const dx = x - (box.left + rx);
    const dy = y - (box.top + ry);
    const norm = Math.hypot(dx / rx, dy / ry);
    if (norm <= 1) return 0;
    return Math.hypot(dx, dy) * (1 - 1 / norm);
  }
  const dx = x < box.left ? box.left - x : x > box.right ? x - box.right : 0;
  const dy = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
  return Math.hypot(dx, dy);
}

/**
 * Resolves the button hit by an initial touch/pointer down: prefers an exact outline hit
 * (`pointOnButton`), then falls back to the nearest button within `slop` px (`pointNearButton`)
 * so edge taps on small targets like Start register without stealing from an adjacent button.
 */
export function findHitButtonIndex(
  entries: readonly HitTestableButton[],
  x: number,
  y: number,
  slop: number = SLOP_PX,
): number | undefined {
  for (const entry of entries) {
    if (entry.index !== undefined && pointOnButton(entry.box, entry.radius, x, y)) return entry.index;
  }
  if (slop <= 0) return undefined;
  let bestIdx: number | undefined;
  let bestEdge = Number.POSITIVE_INFINITY;
  let bestCenter = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (entry.index === undefined || !pointNearButton(entry.box, entry.radius, x, y, slop)) continue;
    const edge = buttonEdgeDistance(entry.box, entry.radius, x, y);
    const center = Math.hypot(x - (entry.box.left + entry.box.width / 2), y - (entry.box.top + entry.box.height / 2));
    if (edge < bestEdge - 1e-6 || (Math.abs(edge - bestEdge) <= 1e-6 && center < bestCenter)) {
      bestEdge = edge;
      bestCenter = center;
      bestIdx = entry.index;
    }
  }
  return bestIdx;
}

/** Computes buttons released and pressed when a finger moves from `held` to `under`. */
export function slideChange(held: ReadonlySet<number>, under: ReadonlySet<number>): SlideChange {
  const released: number[] = [];
  for (const index of held) {
    if (!under.has(index)) released.push(index);
  }
  const pressed: number[] = [];
  for (const index of under) {
    if (!held.has(index)) pressed.push(index);
  }
  return { released, pressed };
}

/**
 * Converts a set of currently pressed button indices (`0..23`) into the v2 digital bitmask
 * and opposing-cancelled C-stick axes (`cx`, `cy` in `[-83, 83]`).
 */
export function computeButtonsAndCStick(pressedIndices: ReadonlySet<number>): VgpButtonOutput {
  let buttons = 0;
  let cxPos = false;
  let cxNeg = false;
  let cyPos = false;
  let cyNeg = false;

  for (const index of pressedIndices) {
    const def = BUTTON_BY_INDEX.get(index);
    if (!def) continue;
    if (def.kind === 'digital') {
      buttons |= def.mask;
      continue;
    }
    if (def.cAxis === 'cx') {
      if (def.cSign > 0) cxPos = true;
      else if (def.cSign < 0) cxNeg = true;
    } else if (def.cAxis === 'cy') {
      if (def.cSign > 0) cyPos = true;
      else if (def.cSign < 0) cyNeg = true;
    }
  }

  const cx = cxPos === cxNeg ? 0 : cxPos ? VGP_C_AXIS_MAX : -VGP_C_AXIS_MAX;
  const cy = cyPos === cyNeg ? 0 : cyPos ? VGP_C_AXIS_MAX : -VGP_C_AXIS_MAX;
  return { buttons: buttons & 0xffff, cx, cy };
}

export interface VgpInputSink {
  setTouchButton(mask: number, pressed: boolean): void;
  setTouchStick(lx: number, ly: number): void;
  setTouchCStick?(cx: number, cy: number): void;
  setTouchButtons?(buttons: number, cx: number, cy: number): void;
  clearLatches?(): void;
}

function createPublishedSink(publish: (input: N64Input) => void, onClear?: () => void): VgpInputSink {
  const cur = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
  const emit = (): void => publish({ ...cur });
  return {
    setTouchButton(mask: number, pressed: boolean): void {
      const next = pressed ? cur.buttons | mask : cur.buttons & ~mask;
      if (next === cur.buttons) return;
      cur.buttons = next;
      emit();
    },
    setTouchStick(nextLx: number, nextLy: number): void {
      if (nextLx === cur.lx && nextLy === cur.ly) return;
      cur.lx = nextLx;
      cur.ly = nextLy;
      emit();
    },
    setTouchCStick(nextCx: number, nextCy: number): void {
      if (nextCx === cur.cx && nextCy === cur.cy) return;
      cur.cx = nextCx;
      cur.cy = nextCy;
      emit();
    },
    setTouchButtons(buttons: number, nextCx: number, nextCy: number): void {
      const nextButtons = buttons & 0xffff;
      if (nextButtons === cur.buttons && nextCx === cur.cx && nextCy === cur.cy) return;
      cur.buttons = nextButtons;
      cur.cx = nextCx;
      cur.cy = nextCy;
      emit();
    },
    clearLatches(): void {
      cur.buttons = cur.lx = cur.ly = cur.cx = cur.cy = 0;
      onClear?.();
    },
  };
}

/** Creates a `VgpInputSink` backed directly by `InputSabWriter` (D12 seqlock SAB). */
export function createSabInputSink(writer: InputSabWriter): VgpInputSink {
  return createPublishedSink(
    (input) => writer.publish(input),
    () => writer.clearOnBlurOrAttemptChange(),
  );
}

/** Creates a callback-driven `VgpInputSink` for standalone wiring and testing. */
export function createCallbackInputSink(onInput: (input: N64Input) => void): VgpInputSink {
  return createPublishedSink(onInput);
}

/** Publishes button/C-stick diffs atomically when `sink.setTouchButtons` is supported, else falls back per-button. */
export function publishButtonOutput(sink: VgpInputSink, prevOut: VgpButtonOutput, nextOut: VgpButtonOutput): void {
  if (prevOut.buttons === nextOut.buttons && prevOut.cx === nextOut.cx && prevOut.cy === nextOut.cy) return;
  if (sink.setTouchButtons) {
    sink.setTouchButtons(nextOut.buttons, nextOut.cx, nextOut.cy);
    return;
  }
  if (prevOut.buttons !== nextOut.buttons) {
    for (const def of VGP_BUTTONS) {
      if (def.kind !== 'digital') continue;
      const wasOn = (prevOut.buttons & def.mask) !== 0;
      const isOn = (nextOut.buttons & def.mask) !== 0;
      if (wasOn !== isOn) sink.setTouchButton(def.mask, isOn);
    }
  }
  if (prevOut.cx !== nextOut.cx || prevOut.cy !== nextOut.cy) sink.setTouchCStick?.(nextOut.cx, nextOut.cy);
}
