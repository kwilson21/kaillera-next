import { PLAY_IDS } from './play-ids.ts';
import { computeViewportSize, type ViewportAspectMode } from './viewport.ts';

const INT_SCALE_CLASSES = [
  'v2-canvas-int-1x',
  'v2-canvas-int-2x',
  'v2-canvas-int-3x',
  'v2-canvas-int-4x',
  'v2-canvas-int-5x',
  'v2-canvas-int-6x',
] as const;

export interface ViewportBinderOptions {
  readonly doc: Document;
  readonly stage: HTMLElement;
  readonly aspectMode?: ViewportAspectMode | undefined;
  readonly integerScale?: boolean | undefined;
  readonly isTouch?: boolean | undefined;
  readonly getGamepads?: (() => readonly ({ readonly connected: boolean } | null | undefined)[]) | undefined;
}

export interface ViewportBinderHandle {
  refresh(): void;
  setOptions(next: {
    readonly aspectMode?: ViewportAspectMode | undefined;
    readonly integerScale?: boolean | undefined;
  }): void;
  dispose(): void;
}

function readStageSize(stage: HTMLElement) {
  const cw = typeof stage.clientWidth === 'number' ? stage.clientWidth : 0;
  const ch = typeof stage.clientHeight === 'number' ? stage.clientHeight : 0;
  if (cw > 0 && ch > 0) return { width: cw, height: ch };
  const rect = typeof stage.getBoundingClientRect === 'function' ? stage.getBoundingClientRect() : null;
  return { width: cw > 0 ? cw : (rect?.width ?? 0), height: ch > 0 ? ch : (rect?.height ?? 0) };
}

/**
 * Observes `#v2-stage` size + Gamepad connect state and updates CSS viewport classes
 * on `#game` and the active `<canvas>` without touching `.style.*` or `canvas.width`/`height`.
 */
export function bindViewportDom(opts: ViewportBinderOptions): ViewportBinderHandle {
  const { doc, stage } = opts;
  let aspectMode: ViewportAspectMode = opts.aspectMode ?? '4:3';
  let integerScale = opts.integerScale ?? false;
  const isTouch =
    opts.isTouch ??
    (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia('(pointer: coarse)').matches : false);
  let disposed = false;

  const hasConnectedGamepad = (): boolean => {
    const pads = opts.getGamepads
      ? opts.getGamepads()
      : typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
        ? navigator.getGamepads()
        : [];
    return pads.some((pad) => Boolean(pad?.connected));
  };

  const refresh = (): void => {
    if (disposed) return;
    const gamepadConnected = hasConnectedGamepad();
    doc.getElementById(PLAY_IDS.game)?.classList?.toggle('gamepad-connected', gamepadConnected);

    const { width, height } = readStageSize(stage);
    const size = computeViewportSize({
      containerWidth: width,
      containerHeight: height,
      aspectMode,
      integerScale,
      isTouch,
      gamepadConnected,
    });
    const canvas = stage.querySelector?.('canvas') ?? null;
    if (!canvas) return;

    const stretch = aspectMode === 'stretch';
    const isIntFit = !stretch && integerScale && size.scale >= 1 && Number.isInteger(size.scale);
    const intFactor = isIntFit ? Math.min(INT_SCALE_CLASSES.length, size.scale) : null;

    canvas.classList?.toggle('v2-canvas-stretch', stretch);
    canvas.classList?.toggle('v2-canvas-pixelated', intFactor !== null);
    for (let i = 0; i < INT_SCALE_CLASSES.length; i += 1) {
      const cls = INT_SCALE_CLASSES[i];
      if (cls) canvas.classList?.toggle(cls, intFactor === i + 1);
    }
  };

  let observer: ResizeObserver | null = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    observer = new globalThis.ResizeObserver(refresh);
    observer.observe(stage);
  }
  const winEvents = observer
    ? (['gamepadconnected', 'gamepaddisconnected'] as const)
    : (['resize', 'gamepadconnected', 'gamepaddisconnected'] as const);
  if (typeof globalThis.addEventListener === 'function') {
    for (const type of winEvents) globalThis.addEventListener(type, refresh);
  }
  refresh();

  return {
    refresh,
    setOptions(next): void {
      if (next.aspectMode !== undefined) aspectMode = next.aspectMode;
      if (next.integerScale !== undefined) integerScale = next.integerScale;
      refresh();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      observer = null;
      if (typeof globalThis.removeEventListener === 'function') {
        for (const type of winEvents) globalThis.removeEventListener(type, refresh);
      }
    },
  };
}
