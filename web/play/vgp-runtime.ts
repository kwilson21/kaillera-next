/**
 * Play-shell runtime coordinator for the CSP-clean Virtual On-Screen Gamepad (VGP)
 * and VGP Design Mode (`web/ui/virtual-gamepad/*`).
 */
import { InputSabWriter } from '../input/input-sab.ts';
import { mountVgpDesignMode, type VgpDesignHandle } from '../ui/virtual-gamepad/vgp-design.ts';
import {
  VgpModel,
  type StorageLike,
  type VgpModelSnapshot,
  type VgpOrientation,
  type VgpVisibilityMode,
} from '../ui/virtual-gamepad/vgp-model.ts';
import {
  createSabInputSink,
  mountVgpView,
  type VgpInputSink,
  type VgpViewHandle,
} from '../ui/virtual-gamepad/vgp-view.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export interface VgpRuntimeOptions {
  readonly doc: Document;
  readonly inputSab: SharedArrayBuffer;
  readonly storage?: StorageLike | null | undefined;
  readonly container?: HTMLElement | undefined;
  readonly isSpectator?: boolean | undefined;
  readonly physicalGamepadConnected?: boolean | undefined;
  readonly hasCoarsePointer?: boolean | undefined;
  readonly maxTouchPoints?: number | undefined;
  readonly getOrientation?: (() => VgpOrientation) | undefined;
  readonly onInputSuppressed?: (() => void) | undefined;
  readonly getTouchSink?: (() => VgpInputSink | null | undefined) | undefined;
}

export interface VgpRuntimeSnapshot extends VgpModelSnapshot {
  readonly playing: boolean;
  readonly mounted: boolean;
}

export interface VgpRuntimeHandle {
  syncScreen(playing: boolean, spectator: boolean): void;
  syncSpectator(spectator: boolean): void;
  setVisibilityMode(mode: VgpVisibilityMode): void;
  setPhysicalGamepadConnected(connected: boolean): void;
  openDesignMode(orientation?: VgpOrientation): void;
  getSnapshot(): VgpRuntimeSnapshot;
  dispose(): void;
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function resolveOrientation(doc: Document): VgpOrientation {
  const el = doc.documentElement;
  const w = el?.clientWidth || (typeof globalThis.innerWidth === 'number' ? globalThis.innerWidth : 0);
  const h = el?.clientHeight || (typeof globalThis.innerHeight === 'number' ? globalThis.innerHeight : 0);
  return w > h && w > 0 ? 'landscape' : 'portrait';
}

function hasConnectedGamepad(): boolean {
  try {
    if (typeof globalThis.navigator?.getGamepads !== 'function') return false;
    return Array.from(globalThis.navigator.getGamepads()).some((p) => Boolean(p?.connected ?? p));
  } catch {
    return false;
  }
}

function canMountDomVgp(doc: Document, container: HTMLElement | null | undefined): container is HTMLElement {
  return (
    typeof container?.appendChild === 'function' &&
    typeof doc.createElement === 'function' &&
    typeof doc.createElementNS === 'function' &&
    typeof doc.createTextNode === 'function' &&
    typeof doc.addEventListener === 'function'
  );
}

/** Mounts VGP state, CSP-clean view/design overlay, and SAB writer sink (no-op DOM on headless stubs). */
export function mountVgpRuntime(opts: VgpRuntimeOptions): VgpRuntimeHandle {
  const { doc } = opts;
  const storage = opts.storage === undefined ? resolveDefaultStorage() : opts.storage;
  const fallbackSink = opts.getTouchSink ? null : createSabInputSink(new InputSabWriter(opts.inputSab));
  const activeSink = (): VgpInputSink | null | undefined => (opts.getTouchSink ? opts.getTouchSink() : fallbackSink);

  let isPlaying = false;
  let lastShown: boolean | null = null;
  let lastSpectator: boolean = opts.isSpectator ?? false;
  let view: VgpViewHandle | null = null;
  let design: VgpDesignHandle | null = null;

  const gatedSink: VgpInputSink = {
    setTouchButton: (mask, pressed) => {
      if (isPlaying) activeSink()?.setTouchButton(mask, pressed);
    },
    setTouchStick: (lx, ly) => {
      if (isPlaying) activeSink()?.setTouchStick(lx, ly);
    },
    setTouchCStick: (cx, cy) => {
      if (isPlaying) activeSink()?.setTouchCStick?.(cx, cy);
    },
    clearLatches: () => activeSink()?.clearLatches?.(),
  };

  const modelOpts: Mutable<ConstructorParameters<typeof VgpModel>[0]> = {
    storage,
    isSpectator: opts.isSpectator ?? false,
    physicalGamepadConnected: opts.physicalGamepadConnected ?? hasConnectedGamepad(),
    onInputSuppressed: () => {
      activeSink()?.clearLatches?.();
      opts.onInputSuppressed?.();
    },
  };
  if (opts.hasCoarsePointer !== undefined) modelOpts.hasCoarsePointer = opts.hasCoarsePointer;
  if (opts.maxTouchPoints !== undefined) modelOpts.maxTouchPoints = opts.maxTouchPoints;
  const model = new VgpModel(modelOpts);

  const syncPlayVisibility = (): void => {
    const snap = model.getSnapshot();
    const allowShow = snap.visible && (isPlaying || snap.design.active);
    if (!view) return;
    if (allowShow === lastShown) return;
    lastShown = allowShow;
    setShown(view.root, allowShow);
    if (!allowShow) {
      view.clearTouches();
      return;
    }
    setShown(doc.getElementById?.(PLAY_IDS.touchBar) ?? null, false);
  };

  const targetContainer = opts.container ?? doc.body ?? null;
  if (canMountDomVgp(doc, targetContainer)) {
    const viewOpts: Mutable<Parameters<typeof mountVgpView>[0]> = {
      doc,
      model,
      sink: gatedSink,
      container: targetContainer,
      isAllowedVisible: () => isPlaying || model.getSnapshot().design.active,
    };
    if (opts.getOrientation) viewOpts.getOrientation = opts.getOrientation;
    view = mountVgpView(viewOpts);
    design = mountVgpDesignMode({ doc, model, view, container: targetContainer });
    globalThis.addEventListener?.('resize', syncPlayVisibility);
  }

  const unsubModel = model.subscribe(syncPlayVisibility);
  const syncGamepad = (): void => model.setPhysicalGamepadConnected(hasConnectedGamepad());
  if (opts.physicalGamepadConnected === undefined) {
    globalThis.addEventListener?.('gamepadconnected', syncGamepad);
    globalThis.addEventListener?.('gamepaddisconnected', syncGamepad);
  }
  syncPlayVisibility();

  return {
    syncScreen(playing: boolean, spectator: boolean): void {
      const prevPlaying = isPlaying;
      const prevSpectator = lastSpectator;
      isPlaying = playing;
      lastSpectator = spectator;
      model.setSpectator(spectator);
      if (prevPlaying !== playing) {
        view?.clearTouches();
        activeSink()?.clearLatches?.();
      }
      if (playing && !spectator && (prevPlaying !== playing || prevSpectator !== spectator)) view?.syncLayout();
      syncPlayVisibility();
    },
    syncSpectator(spectator: boolean): void {
      if (spectator === lastSpectator) return;
      lastSpectator = spectator;
      model.setSpectator(spectator);
      if (isPlaying && !spectator) view?.syncLayout();
      syncPlayVisibility();
    },
    setVisibilityMode: (mode) => model.setVisibilityMode(mode),
    setPhysicalGamepadConnected: (connected) => model.setPhysicalGamepadConnected(connected),
    openDesignMode(orientation?: VgpOrientation): void {
      model.enterDesignMode(orientation ?? opts.getOrientation?.() ?? resolveOrientation(doc));
      design?.refreshSelection();
    },
    getSnapshot(): VgpRuntimeSnapshot {
      const snap = model.getSnapshot();
      return {
        ...snap,
        visible: snap.visible && (isPlaying || snap.design.active),
        canEmitGameplayInput: snap.canEmitGameplayInput && isPlaying,
        playing: isPlaying,
        mounted: view !== null,
      };
    },
    dispose(): void {
      isPlaying = false;
      unsubModel();
      if (opts.physicalGamepadConnected === undefined) {
        globalThis.removeEventListener?.('gamepadconnected', syncGamepad);
        globalThis.removeEventListener?.('gamepaddisconnected', syncGamepad);
      }
      if (view) globalThis.removeEventListener?.('resize', syncPlayVisibility);
      design?.dispose();
      view?.dispose();
      activeSink()?.clearLatches?.();
    },
  };
}
