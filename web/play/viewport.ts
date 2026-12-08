export const N64_BASE_WIDTH = 320;
export const N64_BASE_HEIGHT = 240;

export type ViewportAspectMode = '4:3' | 'stretch';

export interface ViewportSizeOptions {
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly aspectMode: ViewportAspectMode;
  readonly integerScale: boolean;
  readonly isTouch: boolean;
  readonly gamepadConnected?: boolean | undefined;
}

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/**
 * Mirrors prod `web/static/play.css:103-114` (`max-height: calc(100vw * 3 / 4)`):
 * desktop (`!isTouch`) and mobile with a physical gamepad (`gamepadConnected === true`) cap stage height at 4:3;
 * touch mobile without a physical controller returns `null` (unconstrained height).
 */
export function computeStageMaxHeight(
  containerWidth: number,
  isTouch: boolean,
  gamepadConnected = false,
): number | null {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return null;
  if (!isTouch || gamepadConnected) {
    return (containerWidth * 3) / 4;
  }
  return null;
}

/**
 * Pure canvas viewport sizing model matching prod `web/static/play.css:77-115` + optional `4:3` integer scaling.
 * Zero DOM or global reads; non-finite or non-positive container dimensions return `{ width: 0, height: 0, scale: 0 }`.
 */
export function computeViewportSize(opts: ViewportSizeOptions): ViewportSize {
  const { containerWidth, containerHeight, aspectMode, integerScale, isTouch, gamepadConnected = false } = opts;
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    return { width: 0, height: 0, scale: 0 };
  }

  const maxStageHeight = computeStageMaxHeight(containerWidth, isTouch, gamepadConnected);
  const effectiveHeight = maxStageHeight === null ? containerHeight : Math.min(containerHeight, maxStageHeight);
  if (!Number.isFinite(effectiveHeight) || effectiveHeight <= 0) {
    return { width: 0, height: 0, scale: 0 };
  }

  if (aspectMode === 'stretch') {
    const width = Math.round(containerWidth);
    const height =
      maxStageHeight === null
        ? Math.round(containerHeight)
        : Math.min(Math.round(containerHeight), Math.round(maxStageHeight));
    const scale = Math.min(width / N64_BASE_WIDTH, height / N64_BASE_HEIGHT);
    return { width, height, scale };
  }

  if (integerScale) {
    const k = Math.floor(Math.min(containerWidth / N64_BASE_WIDTH, effectiveHeight / N64_BASE_HEIGHT));
    if (k >= 1) {
      return {
        width: N64_BASE_WIDTH * k,
        height: N64_BASE_HEIGHT * k,
        scale: k,
      };
    }
  }

  const unit = Math.min(containerWidth / 4, effectiveHeight / 3);
  const width = Math.round(unit * 4);
  const height = Math.round(unit * 3);
  return {
    width,
    height,
    scale: width / N64_BASE_WIDTH,
  };
}
