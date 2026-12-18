/**
 * CSP-clean N64 virtual analog stick geometry, deadzone, response curve, sensitivity scaling,
 * and SVG thumb/knob coordinate mapping (strictly via SVG attributes, zero inline styles).
 */
import type { VgpRect } from './vgp-buttons.ts';

/** Full deflection travel radius in CSS pixels. */
export const STICK_RADIUS = 50;
/** Legacy full-scale axis magnitude (for v1 operation-for-operation parity). */
export const MAX_AXIS = 32767;
/** Canonical v2 N64 stick axis range (`[-83, 83]`, matches `controls.ts` `STICK_RANGE`). */
export const N64_STICK_MAX = 83;
/** Default 12% mechanical deadzone. */
export const DEADZONE = 0.12;
/** N64-like non-linear response curve exponent. */
export const EDGE_EXPONENT = 1.3;

export const DEFAULT_SENSITIVITY = 1;
export const MIN_SENSITIVITY = 0.5;
export const MAX_SENSITIVITY = 1.5;

/** SVG stick viewBox geometry (`0 0 120 120`, center `(60, 60)`, knob radius `24`). */
export const SVG_STICK_VIEWBOX_SIZE = 120;
export const SVG_STICK_CENTER = 60;
export const SVG_KNOB_MAX_TRAVEL = 34;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface StickReadingOptions {
  readonly radius?: number;
  readonly deadzone?: number;
  readonly sensitivity?: number;
}

export interface StickReading {
  /** Knob offset in CSS pixels from touch origin, clamped to `radius`. */
  readonly knobX: number;
  readonly knobY: number;
  /** Raw positive magnitudes `[0, 32767]` per direction (v1 parity). */
  readonly right: number;
  readonly left: number;
  readonly down: number;
  readonly up: number;
  /** Signed v2 `N64Input` stick axes in `[-83, 83]`. */
  readonly lx: number;
  readonly ly: number;
}

export interface SvgKnobPosition {
  readonly cx: number;
  readonly cy: number;
  readonly dx: number;
  readonly dy: number;
}

export const SVG_KNOB_AT_REST: SvgKnobPosition = Object.freeze({
  cx: SVG_STICK_CENTER,
  cy: SVG_STICK_CENTER,
  dx: 0,
  dy: 0,
});

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Floating-center origin when a thumb lands inside `zone`: kept a margin in from the zone's edges
 * (`zone.width / 2 - travelRadius`), preserving exact v1 edge behavior without jump/walk misfires on touchstart.
 */
export function stickOrigin(zone: VgpRect, touchX: number, touchY: number, travelRadius: number = STICK_RADIUS): Point {
  const radius = Number.isFinite(travelRadius) && travelRadius > 0 ? travelRadius : STICK_RADIUS;
  const marginX = Math.max(0, zone.width / 2 - radius);
  const marginY = Math.max(0, zone.height / 2 - radius);
  return {
    x: Math.max(zone.left + marginX, Math.min(zone.right - marginX, touchX)),
    y: Math.max(zone.top + marginY, Math.min(zone.bottom - marginY, touchY)),
  };
}

/** Returns whether `(x, y)` lies strictly inside the elliptical `rect` stick zone. */
export function pointInStickZone(rect: VgpRect, x: number, y: number): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  const rx = rect.width / 2;
  const ry = rect.height / 2;
  const dx = x - (rect.left + rx);
  const dy = y - (rect.top + ry);
  return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
}

/** Origin offset from the center of `zone` in CSS pixels. */
export function originOffset(zone: VgpRect, origin: Point): Point {
  const cx = zone.left + zone.width / 2;
  const cy = zone.top + zone.height / 2;
  return { x: origin.x - cx, y: origin.y - cy };
}

/**
 * Computes clamped knob offsets, legacy `[0, 32767]` directional magnitudes, and v2 `N64Input`
 * signed axes `lx`, `ly` in `[-83, 83]`.
 */
export function stickReading(
  origin: Point,
  clientX: number,
  clientY: number,
  opts: StickReadingOptions = {},
): StickReading {
  const radius =
    opts.radius !== undefined && Number.isFinite(opts.radius) && opts.radius > 0 ? opts.radius : STICK_RADIUS;
  const deadzone = opts.deadzone !== undefined ? clampNumber(opts.deadzone, 0, 0.5) : DEADZONE;
  const sensitivity =
    opts.sensitivity !== undefined
      ? clampNumber(opts.sensitivity, MIN_SENSITIVITY, MAX_SENSITIVITY)
      : DEFAULT_SENSITIVITY;

  let dx = clientX - origin.x;
  let dy = clientY - origin.y;
  const rawDist = Math.hypot(dx, dy);
  const clampedDist = Math.min(rawDist, radius);
  if (rawDist > radius && rawDist > 0) {
    dx = (dx / rawDist) * radius;
    dy = (dy / rawDist) * radius;
  }

  const mag = clampedDist / radius;
  let output = 0;
  if (mag > deadzone) {
    const remapped = (mag - deadzone) / (1 - deadzone);
    output = Math.min(1, Math.pow(remapped, EDGE_EXPONENT) * sensitivity);
  }

  if (clampedDist > 0.001) {
    const nx = dx / clampedDist;
    const ny = dy / clampedDist;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const zeroY = absDx > absDy && absDy < absDx * 0.4;
    const zeroX = absDy > absDx && absDx < absDy * 0.4;
    const ax = zeroX ? 0 : nx * output * MAX_AXIS;
    const ay = zeroY ? 0 : ny * output * MAX_AXIS;
    const lxRaw = zeroX ? 0 : Math.round(nx * output * N64_STICK_MAX);
    const lyRaw = zeroY ? 0 : Math.round(ny * output * N64_STICK_MAX);
    return {
      knobX: dx,
      knobY: dy,
      right: ax > 0 ? Math.round(ax) : 0,
      left: ax < 0 ? Math.round(-ax) : 0,
      down: ay > 0 ? Math.round(ay) : 0,
      up: ay < 0 ? Math.round(-ay) : 0,
      lx: lxRaw === 0 ? 0 : Math.max(-N64_STICK_MAX, Math.min(N64_STICK_MAX, lxRaw)),
      ly: lyRaw === 0 ? 0 : Math.max(-N64_STICK_MAX, Math.min(N64_STICK_MAX, lyRaw)),
    };
  }

  return { knobX: dx, knobY: dy, right: 0, left: 0, down: 0, up: 0, lx: 0, ly: 0 };
}

/**
 * Maps pixel knob offset `(knobX, knobY)` into SVG `cx`/`cy` coordinates within the `120x120` viewBox.
 */
export function svgKnobPosition(knobX: number, knobY: number, travelRadius: number = STICK_RADIUS): SvgKnobPosition {
  const radius = Number.isFinite(travelRadius) && travelRadius > 0 ? travelRadius : STICK_RADIUS;
  const scale = SVG_KNOB_MAX_TRAVEL / radius;
  const dx = round2(clampNumber(knobX * scale, -SVG_KNOB_MAX_TRAVEL, SVG_KNOB_MAX_TRAVEL));
  const dy = round2(clampNumber(knobY * scale, -SVG_KNOB_MAX_TRAVEL, SVG_KNOB_MAX_TRAVEL));
  return {
    cx: round2(SVG_STICK_CENTER + dx),
    cy: round2(SVG_STICK_CENTER + dy),
    dx,
    dy,
  };
}
