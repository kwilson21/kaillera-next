/**
 * Pure VGP layout persistence codec, Zod schema recovery, and 1px offset / scale token helpers.
 */
import { z } from '../../../shared/zod-jitless.ts';
import { DEADZONE, DEFAULT_SENSITIVITY, MAX_SENSITIVITY, MIN_SENSITIVITY } from './vgp-stick.ts';

export const VGP_LAYOUT_STORAGE_KEY = 'kn_vgp_layout_v2';
export const VGP_VISIBILITY_STORAGE_KEY = 'kn_vgp_visibility_v2';

export const VGP_GROUP_IDS = ['dpad', 'stick', 'cbuttons', 'ab', 'l', 'r', 'z', 'start'] as const;
export type VgpGroupId = (typeof VGP_GROUP_IDS)[number];

export type VgpOrientation = 'portrait' | 'landscape';
export type VgpVisibilityMode = 'auto' | 'show' | 'hide';

export const VGP_MAX_OFFSET_STEPS = 4;
export const VGP_OFFSET_STEP_PX = 25;
export const VGP_LEGACY_MAX_OFFSET_PX = 100;
export const VGP_MAX_OFFSET_PX = 500;
export const VGP_OFFSET_BIT_COUNT = 9;

export const VGP_SCALE_STEPS = [0.75, 0.85, 0.9, 1, 1.1, 1.2, 1.35] as const;
export type VgpScaleToken = '0.75' | '0.85' | '0.9' | '1' | '1.1' | '1.2' | '1.35';

const VGP_SCALE_ENTRIES: readonly (readonly [number, VgpScaleToken])[] = [
  [0.75, '0.75'],
  [0.85, '0.85'],
  [0.9, '0.9'],
  [1, '1'],
  [1.1, '1.1'],
  [1.2, '1.2'],
  [1.35, '1.35'],
];

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface VgpGroupLayout {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export type VgpOrientationMap = Readonly<Record<VgpGroupId, VgpGroupLayout>>;

export interface VgpLayoutConfig {
  readonly version: 2;
  readonly offsetMaxPx: typeof VGP_MAX_OFFSET_PX;
  readonly portrait: VgpOrientationMap;
  readonly landscape: VgpOrientationMap;
  readonly stickSensitivity: number;
  readonly stickDeadzone: number;
}

export const DEFAULT_GROUP_LAYOUT: VgpGroupLayout = Object.freeze({ x: 0, y: 0, scale: 1 });

export function clampFinite(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

export function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

export function isVgpGroupId(value: string | null): value is VgpGroupId {
  if (!value) return false;
  for (const id of VGP_GROUP_IDS) {
    if (id === value) return true;
  }
  return false;
}

export function createDefaultOrientationMap(): VgpOrientationMap {
  return Object.freeze({
    dpad: DEFAULT_GROUP_LAYOUT,
    stick: DEFAULT_GROUP_LAYOUT,
    cbuttons: DEFAULT_GROUP_LAYOUT,
    ab: DEFAULT_GROUP_LAYOUT,
    l: DEFAULT_GROUP_LAYOUT,
    r: DEFAULT_GROUP_LAYOUT,
    z: DEFAULT_GROUP_LAYOUT,
    start: DEFAULT_GROUP_LAYOUT,
  });
}

export function createDefaultVgpLayout(): VgpLayoutConfig {
  return {
    version: 2,
    offsetMaxPx: VGP_MAX_OFFSET_PX,
    portrait: createDefaultOrientationMap(),
    landscape: createDefaultOrientationMap(),
    stickSensitivity: DEFAULT_SENSITIVITY,
    stickDeadzone: DEADZONE,
  };
}

const GroupLayoutSchema = z.object({
  x: z.number().finite().catch(0),
  y: z.number().finite().catch(0),
  scale: z.number().finite().catch(1),
});

function sanitizeGroupLayout(raw: Partial<VgpGroupLayout> | JsonValue, offsetScale: number): VgpGroupLayout {
  const parsed = GroupLayoutSchema.safeParse(raw);
  if (!parsed.success) return DEFAULT_GROUP_LAYOUT;
  return {
    x: round3(clampFinite(clampFinite(parsed.data.x, -1, 1, 0) * offsetScale, -1, 1, 0)),
    y: round3(clampFinite(clampFinite(parsed.data.y, -1, 1, 0) * offsetScale, -1, 1, 0)),
    scale: round3(clampFinite(parsed.data.scale, 0.75, 1.35, 1)),
  };
}

const RawOrientationSchema = z.record(z.string(), GroupLayoutSchema.catch(DEFAULT_GROUP_LAYOUT));

const RawLayoutConfigSchema = z.object({
  version: z.literal(2),
  offsetMaxPx: z.number().finite().positive().optional().catch(undefined),
  portrait: RawOrientationSchema.optional(),
  landscape: RawOrientationSchema.optional(),
  stickSensitivity: z.number().finite().catch(DEFAULT_SENSITIVITY),
  stickDeadzone: z.number().finite().catch(DEADZONE),
});

function normalizeOrientationMap(
  raw: Readonly<Record<string, Partial<VgpGroupLayout>>> | undefined,
  offsetScale: number,
): VgpOrientationMap {
  if (!raw) return createDefaultOrientationMap();
  return {
    dpad: sanitizeGroupLayout(raw.dpad, offsetScale),
    stick: sanitizeGroupLayout(raw.stick, offsetScale),
    cbuttons: sanitizeGroupLayout(raw.cbuttons, offsetScale),
    ab: sanitizeGroupLayout(raw.ab, offsetScale),
    l: sanitizeGroupLayout(raw.l, offsetScale),
    r: sanitizeGroupLayout(raw.r, offsetScale),
    z: sanitizeGroupLayout(raw.z, offsetScale),
    start: sanitizeGroupLayout(raw.start, offsetScale),
  };
}

export function normalizeVgpLayout(raw: JsonValue | Partial<VgpLayoutConfig>): VgpLayoutConfig {
  const parsed = RawLayoutConfigSchema.safeParse(raw);
  if (!parsed.success) return createDefaultVgpLayout();
  const sourceMaxPx =
    parsed.data.offsetMaxPx === undefined
      ? VGP_LEGACY_MAX_OFFSET_PX
      : clampFinite(parsed.data.offsetMaxPx, 1, VGP_MAX_OFFSET_PX, VGP_LEGACY_MAX_OFFSET_PX);
  const offsetScale = sourceMaxPx / VGP_MAX_OFFSET_PX;
  return {
    version: 2,
    offsetMaxPx: VGP_MAX_OFFSET_PX,
    portrait: normalizeOrientationMap(parsed.data.portrait, offsetScale),
    landscape: normalizeOrientationMap(parsed.data.landscape, offsetScale),
    stickSensitivity: round3(
      clampFinite(parsed.data.stickSensitivity, MIN_SENSITIVITY, MAX_SENSITIVITY, DEFAULT_SENSITIVITY),
    ),
    stickDeadzone: round3(clampFinite(parsed.data.stickDeadzone, 0.04, 0.3, DEADZONE)),
  };
}

export function loadVgpLayout(storage: Pick<StorageLike, 'getItem'> | null | undefined): VgpLayoutConfig {
  if (!storage) return createDefaultVgpLayout();
  try {
    const raw = storage.getItem(VGP_LAYOUT_STORAGE_KEY);
    if (!raw) return createDefaultVgpLayout();
    // SAFETY: JSON.parse result is validated field-by-field by normalizeVgpLayout.
    return normalizeVgpLayout(JSON.parse(raw) as JsonValue);
  } catch {
    return createDefaultVgpLayout();
  }
}

export function saveVgpLayout(
  storage: Pick<StorageLike, 'setItem'> | null | undefined,
  layout: VgpLayoutConfig,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(VGP_LAYOUT_STORAGE_KEY, JSON.stringify(normalizeVgpLayout(layout)));
    return true;
  } catch {
    return false;
  }
}

export function loadVgpVisibilityMode(storage: Pick<StorageLike, 'getItem'> | null | undefined): VgpVisibilityMode {
  if (!storage) return 'auto';
  try {
    const raw = storage.getItem(VGP_VISIBILITY_STORAGE_KEY);
    return raw === 'show' || raw === 'hide' || raw === 'auto' ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

export function saveVgpVisibilityMode(
  storage: Pick<StorageLike, 'setItem'> | null | undefined,
  mode: VgpVisibilityMode,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(VGP_VISIBILITY_STORAGE_KEY, mode);
    return true;
  } catch {
    return false;
  }
}

/** Quantizes a normalized offset `[-1, 1]` into integer CSS step `[-4, 4]` (25px increments). */
export function toOffsetStep(normalized: number): number {
  const step = Math.round(clampFinite(normalized, -1, 1, 0) * VGP_MAX_OFFSET_STEPS);
  return step === 0 ? 0 : step;
}

/** Converts a normalized offset `[-1, 1]` into exact integer pixels `[-500, 500]`. */
export function toOffsetPx(normalized: number): number {
  const px = Math.round(clampFinite(normalized, -1, 1, 0) * VGP_MAX_OFFSET_PX);
  return px === 0 ? 0 : px;
}

function setOptionalAttr(el: Element, attr: string, value: string | null): void {
  if (value === null) {
    if (el.getAttribute(attr) !== null) el.removeAttribute(attr);
  } else if (el.getAttribute(attr) !== value) {
    el.setAttribute(attr, value);
  }
}

/** Encodes a signed pixel offset (`[-511, 511]`) into CSP-clean `data-vgp-*` bit and inspection attributes. */
export function syncOffsetAttributes(el: Element, axis: 'x' | 'y', px: number): void {
  const clamped = Math.max(-511, Math.min(511, Math.round(Number.isFinite(px) ? px : 0)));
  const mainAttr = axis === 'x' ? 'data-vgp-dx' : 'data-vgp-dy';
  const signAttr = axis === 'x' ? 'data-vgp-xs' : 'data-vgp-ys';
  if (clamped === 0) {
    setOptionalAttr(el, mainAttr, null);
    setOptionalAttr(el, signAttr, null);
    for (let bit = 0; bit < VGP_OFFSET_BIT_COUNT; bit += 1) {
      setOptionalAttr(el, `data-vgp-${axis}${bit}`, null);
    }
    return;
  }
  setOptionalAttr(el, mainAttr, String(clamped));
  setOptionalAttr(el, signAttr, clamped < 0 ? '-1' : null);
  const abs = Math.abs(clamped);
  for (let bit = 0; bit < VGP_OFFSET_BIT_COUNT; bit += 1) {
    setOptionalAttr(el, `data-vgp-${axis}${bit}`, (abs & (1 << bit)) !== 0 ? '1' : null);
  }
}

/** Snaps a scale factor to the nearest supported CSS scale token (`0.75`..`1.35`). */
export function toScaleToken(scale: number): VgpScaleToken {
  const clamped = clampFinite(scale, 0.75, 1.35, 1);
  let bestToken: VgpScaleToken = '1';
  let bestDiff = Infinity;
  for (const [step, token] of VGP_SCALE_ENTRIES) {
    const diff = Math.abs(step - clamped);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestToken = token;
    }
  }
  return bestToken;
}
