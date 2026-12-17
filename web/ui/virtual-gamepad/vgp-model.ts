/**
 * Pure VGP state model: normalized layout persistence (`localStorage`), corrupted-storage recovery,
 * touch-visibility heuristics, and VGP Design Mode state machine (suppressing gameplay input while active).
 */
import {
  clampFinite,
  createDefaultOrientationMap,
  createDefaultVgpLayout,
  DEFAULT_GROUP_LAYOUT,
  loadVgpLayout,
  loadVgpVisibilityMode,
  round3,
  saveVgpLayout,
  saveVgpVisibilityMode,
  VGP_GROUP_IDS,
  type VgpGroupId,
  type VgpGroupLayout,
  type VgpLayoutConfig,
  type VgpOrientation,
  type VgpOrientationMap,
  type VgpVisibilityMode,
  type StorageLike,
} from './vgp-layout-codec.ts';

export * from './vgp-layout-codec.ts';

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

  cycleGroup(direction: 1 | -1 = 1): VgpGroupId {
    const cur = this.design.selectedGroup;
    const next =
      cur === null
        ? VGP_GROUP_IDS[0]
        : VGP_GROUP_IDS[(VGP_GROUP_IDS.indexOf(cur) + direction + VGP_GROUP_IDS.length) % VGP_GROUP_IDS.length]!;
    this.selectGroup(next);
    return next;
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
