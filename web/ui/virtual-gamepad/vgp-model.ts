/**
 * Pure VGP state model: normalized layout persistence (`localStorage`), corrupted-storage recovery,
 * touch-visibility heuristics, and VGP Design Mode state machine (suppressing gameplay input while active).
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
export const VGP_MAX_OFFSET_PX = VGP_MAX_OFFSET_STEPS * VGP_OFFSET_STEP_PX;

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
  readonly portrait: VgpOrientationMap;
  readonly landscape: VgpOrientationMap;
  readonly stickSensitivity: number;
  readonly stickDeadzone: number;
}

export interface VgpVisibilityContext {
  readonly mode: VgpVisibilityMode;
  readonly isSpectator: boolean;
  readonly physicalGamepadConnected: boolean;
  readonly hasCoarsePointer: boolean;
  readonly maxTouchPoints: number;
  readonly designModeActive: boolean;
}

export interface VgpDesignState {
  readonly active: boolean;
  readonly orientation: VgpOrientation;
  readonly selectedGroup: VgpGroupId | null;
  readonly draggingGroup: VgpGroupId | null;
  readonly dirty: boolean;
}

export interface VgpModelSnapshot {
  readonly layout: VgpLayoutConfig;
  readonly visibilityMode: VgpVisibilityMode;
  readonly isSpectator: boolean;
  readonly physicalGamepadConnected: boolean;
  readonly hasCoarsePointer: boolean;
  readonly maxTouchPoints: number;
  readonly visible: boolean;
  readonly canEmitGameplayInput: boolean;
  readonly design: VgpDesignState;
}

export interface TouchCapability {
  readonly hasCoarsePointer: boolean;
  readonly maxTouchPoints: number;
}

export interface TouchCapabilityProbe {
  readonly maxTouchPoints?: number;
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
}

export const DEFAULT_GROUP_LAYOUT: VgpGroupLayout = Object.freeze({ x: 0, y: 0, scale: 1 });

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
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

function sanitizeGroupLayout(raw: Partial<VgpGroupLayout> | JsonValue): VgpGroupLayout {
  const parsed = GroupLayoutSchema.safeParse(raw);
  if (!parsed.success) return DEFAULT_GROUP_LAYOUT;
  return {
    x: round3(clampFinite(parsed.data.x, -1, 1, 0)),
    y: round3(clampFinite(parsed.data.y, -1, 1, 0)),
    scale: round3(clampFinite(parsed.data.scale, 0.75, 1.35, 1)),
  };
}

const RawOrientationSchema = z.record(z.string(), GroupLayoutSchema.catch(DEFAULT_GROUP_LAYOUT));

const RawLayoutConfigSchema = z.object({
  version: z.literal(2),
  portrait: RawOrientationSchema.optional(),
  landscape: RawOrientationSchema.optional(),
  stickSensitivity: z.number().finite().catch(DEFAULT_SENSITIVITY),
  stickDeadzone: z.number().finite().catch(DEADZONE),
});

function normalizeOrientationMap(
  raw: Readonly<Record<string, Partial<VgpGroupLayout>>> | undefined,
): VgpOrientationMap {
  if (!raw) return createDefaultOrientationMap();
  return {
    dpad: sanitizeGroupLayout(raw.dpad),
    stick: sanitizeGroupLayout(raw.stick),
    cbuttons: sanitizeGroupLayout(raw.cbuttons),
    ab: sanitizeGroupLayout(raw.ab),
    l: sanitizeGroupLayout(raw.l),
    r: sanitizeGroupLayout(raw.r),
    z: sanitizeGroupLayout(raw.z),
    start: sanitizeGroupLayout(raw.start),
  };
}

export function normalizeVgpLayout(raw: JsonValue | Partial<VgpLayoutConfig>): VgpLayoutConfig {
  const parsed = RawLayoutConfigSchema.safeParse(raw);
  if (!parsed.success) return createDefaultVgpLayout();
  return {
    version: 2,
    portrait: normalizeOrientationMap(parsed.data.portrait),
    landscape: normalizeOrientationMap(parsed.data.landscape),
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

export function shouldShowVgp(ctx: VgpVisibilityContext): boolean {
  if (ctx.isSpectator) return false;
  if (ctx.designModeActive) return true;
  if (ctx.mode === 'show') return true;
  if (ctx.mode === 'hide') return false;
  if (ctx.physicalGamepadConnected) return false;
  return ctx.hasCoarsePointer || ctx.maxTouchPoints > 0;
}

export function detectTouchCapability(probe?: TouchCapabilityProbe): TouchCapability {
  const nav = probe ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const maxTouchPoints =
    typeof nav?.maxTouchPoints === 'number' && Number.isFinite(nav.maxTouchPoints) ? nav.maxTouchPoints : 0;
  const matchMediaFn =
    probe?.matchMedia ??
    (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : undefined);
  let hasCoarsePointer = false;
  if (matchMediaFn) {
    try {
      hasCoarsePointer = Boolean(matchMediaFn('(pointer: coarse)').matches);
    } catch {
      hasCoarsePointer = false;
    }
  }
  return { hasCoarsePointer, maxTouchPoints };
}

export interface VgpModelOptions {
  readonly storage?: StorageLike | null | undefined;
  readonly isSpectator?: boolean;
  readonly physicalGamepadConnected?: boolean;
  readonly hasCoarsePointer?: boolean;
  readonly maxTouchPoints?: number;
  readonly orientation?: VgpOrientation;
  readonly onInputSuppressed?: () => void;
}

export type VgpModelListener = (snapshot: VgpModelSnapshot) => void;

export class VgpModel {
  private readonly storage: StorageLike | null;
  private readonly listeners = new Set<VgpModelListener>();
  private readonly onInputSuppressed: (() => void) | undefined;
  private layout: VgpLayoutConfig;
  private designRollbackSnapshot: VgpLayoutConfig | null = null;
  private visibilityMode: VgpVisibilityMode;
  private isSpectator: boolean;
  private physicalGamepadConnected: boolean;
  private hasCoarsePointer: boolean;
  private maxTouchPoints: number;
  private design: VgpDesignState;

  constructor(opts: VgpModelOptions = {}) {
    this.storage = opts.storage ?? null;
    this.onInputSuppressed = opts.onInputSuppressed;
    this.layout = loadVgpLayout(this.storage);
    this.visibilityMode = loadVgpVisibilityMode(this.storage);
    this.isSpectator = Boolean(opts.isSpectator);
    this.physicalGamepadConnected = Boolean(opts.physicalGamepadConnected);
    const detected =
      opts.hasCoarsePointer === undefined || opts.maxTouchPoints === undefined ? detectTouchCapability() : null;
    this.hasCoarsePointer = opts.hasCoarsePointer ?? detected?.hasCoarsePointer ?? false;
    this.maxTouchPoints = opts.maxTouchPoints ?? detected?.maxTouchPoints ?? 0;
    this.design = {
      active: false,
      orientation: opts.orientation ?? 'portrait',
      selectedGroup: null,
      draggingGroup: null,
      dirty: false,
    };
  }

  getSnapshot(): VgpModelSnapshot {
    const visible = this.isVisible();
    return {
      layout: this.layout,
      visibilityMode: this.visibilityMode,
      isSpectator: this.isSpectator,
      physicalGamepadConnected: this.physicalGamepadConnected,
      hasCoarsePointer: this.hasCoarsePointer,
      maxTouchPoints: this.maxTouchPoints,
      visible,
      canEmitGameplayInput: visible && !this.design.active,
      design: this.design,
    };
  }

  isVisible(): boolean {
    return shouldShowVgp({
      mode: this.visibilityMode,
      isSpectator: this.isSpectator,
      physicalGamepadConnected: this.physicalGamepadConnected,
      hasCoarsePointer: this.hasCoarsePointer,
      maxTouchPoints: this.maxTouchPoints,
      designModeActive: this.design.active,
    });
  }

  canEmitGameplayInput(): boolean {
    return this.isVisible() && !this.design.active;
  }

  subscribe(listener: VgpModelListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) listener(snap);
  }

  private finishHardwareChange(wasEmitting: boolean): void {
    if (wasEmitting && !this.canEmitGameplayInput()) this.onInputSuppressed?.();
    this.emit();
  }

  private replaceOrientationMap(orientation: VgpOrientation, nextMap: VgpOrientationMap): void {
    this.layout =
      orientation === 'portrait' ? { ...this.layout, portrait: nextMap } : { ...this.layout, landscape: nextMap };
    this.design = { ...this.design, dirty: true };
    if (!this.design.active) saveVgpLayout(this.storage, this.layout);
    this.emit();
  }

  setSpectator(isSpectator: boolean): void {
    if (this.isSpectator === isSpectator) return;
    const prev = this.canEmitGameplayInput();
    this.isSpectator = isSpectator;
    if (isSpectator && this.design.active) {
      if (this.designRollbackSnapshot) this.layout = this.designRollbackSnapshot;
      this.designRollbackSnapshot = null;
      this.design = { ...this.design, active: false, draggingGroup: null, selectedGroup: null, dirty: false };
    }
    this.finishHardwareChange(prev);
  }

  setPhysicalGamepadConnected(connected: boolean): void {
    if (this.physicalGamepadConnected === connected) return;
    const prev = this.canEmitGameplayInput();
    this.physicalGamepadConnected = connected;
    this.finishHardwareChange(prev);
  }

  setVisibilityMode(mode: VgpVisibilityMode): void {
    const prev = this.canEmitGameplayInput();
    this.visibilityMode = mode;
    saveVgpVisibilityMode(this.storage, mode);
    this.finishHardwareChange(prev);
  }

  setTouchHardware(hasCoarsePointer: boolean, maxTouchPoints: number): void {
    const prev = this.canEmitGameplayInput();
    this.hasCoarsePointer = hasCoarsePointer;
    this.maxTouchPoints = maxTouchPoints;
    this.finishHardwareChange(prev);
  }

  setOrientation(orientation: VgpOrientation): void {
    if (this.design.orientation === orientation) return;
    this.design = { ...this.design, orientation };
    this.emit();
  }

  enterDesignMode(orientation?: VgpOrientation): void {
    if (this.isSpectator) return;
    if (this.design.active) return orientation ? this.setOrientation(orientation) : undefined;
    const prev = this.canEmitGameplayInput();
    this.designRollbackSnapshot = this.layout;
    this.design = {
      active: true,
      orientation: orientation ?? this.design.orientation,
      selectedGroup: this.design.selectedGroup ?? 'ab',
      draggingGroup: null,
      dirty: false,
    };
    this.finishHardwareChange(prev);
  }

  exitDesignMode(save: boolean = true): void {
    if (!this.design.active) return;
    if (save) saveVgpLayout(this.storage, this.layout);
    else if (this.designRollbackSnapshot) this.layout = this.designRollbackSnapshot;
    this.designRollbackSnapshot = null;
    this.design = { ...this.design, active: false, draggingGroup: null, dirty: false };
    this.emit();
  }

  selectGroup(group: VgpGroupId | null): void {
    if (this.design.selectedGroup === group) return;
    this.design = { ...this.design, selectedGroup: group };
    this.emit();
  }

  setDraggingGroup(group: VgpGroupId | null): void {
    if (this.design.draggingGroup === group) return;
    this.design = { ...this.design, draggingGroup: group };
    this.emit();
  }

  updateGroupLayout(orientation: VgpOrientation, group: VgpGroupId, patch: Partial<VgpGroupLayout>): VgpGroupLayout {
    const map = orientation === 'portrait' ? this.layout.portrait : this.layout.landscape;
    const cur = map[group];
    const nextGroup: VgpGroupLayout = {
      x: round3(clampFinite(patch.x ?? cur.x, -1, 1, cur.x)),
      y: round3(clampFinite(patch.y ?? cur.y, -1, 1, cur.y)),
      scale: round3(clampFinite(patch.scale ?? cur.scale, 0.75, 1.35, cur.scale)),
    };
    this.replaceOrientationMap(orientation, { ...map, [group]: nextGroup });
    return nextGroup;
  }

  resetGroup(orientation: VgpOrientation, group: VgpGroupId): void {
    const map = orientation === 'portrait' ? this.layout.portrait : this.layout.landscape;
    this.replaceOrientationMap(orientation, { ...map, [group]: DEFAULT_GROUP_LAYOUT });
  }

  resetOrientation(orientation: VgpOrientation): void {
    this.replaceOrientationMap(orientation, createDefaultOrientationMap());
  }

  resetAll(): void {
    this.layout = createDefaultVgpLayout();
    this.design = { ...this.design, dirty: true };
    if (!this.design.active) saveVgpLayout(this.storage, this.layout);
    this.emit();
  }
}
