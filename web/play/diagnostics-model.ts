export const CAPTURE_STORAGE_KEY = 'kn-diagnostic-images';
export const DECLINED_MATCH_STORAGE_KEY = 'kn-diagnostic-images-declined-match';
export const SCREENSHOT_INTERVAL_FRAMES = 300;
export const SCREENSHOT_WIDTH = 320;
export const SCREENSHOT_HEIGHT = 240;
export const DIAG_INPUT_INTERVAL_FRAMES = 300;
export const DIAG_EARLY_FRAMES = 30;

/** Ordinary N64 reset combo: A + B + R + Z (`controls.ts` bit positions). */
export const RESET_COMBO_MASK = (1 << 0) | (1 << 1) | (1 << 11) | (1 << 12);

/** Matches `specs/reset_combo.qnt`: shortcut is active only when open, held, and playing. */
export function resetComboActive(open: boolean, held: boolean, playing: boolean): boolean {
  return open && held && playing;
}

export interface DiagnosticOptions {
  readonly local: boolean;
  readonly devBuild: boolean;
  readonly interactive: boolean;
  readonly console: boolean;
  readonly verbose: boolean;
  readonly light: boolean;
  readonly trace: boolean;
  readonly deep: boolean;
  readonly liveFlush: boolean;
  readonly cadence: boolean;
  readonly tickProfile: boolean;
  readonly rollbackProbe: boolean;
  readonly tickReturnTrace: boolean;
  readonly shadowVerbose: boolean;
  readonly forceDesyncTick: boolean;
  readonly desync: string | null;
}

/** Parses URL diagnostic switches; player debugging overrides apply only on localhost/loopback. */
export function diagnosticOptions(
  location: { readonly hostname: string; readonly search: string },
  readStored: (key: string) => string | null,
): DiagnosticOptions {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const localParams = new URLSearchParams(local ? location.search : '');
  const pageParams = new URLSearchParams(location.search);
  const stored = (key: string): string | null => (local ? readStored(key) : null);
  const enabled = (name: string, key: string): boolean => (localParams.get(name) ?? stored(key)) === '1';
  const devBuild = localParams.get('debug') === '1' || stored('KN_DEV_BUILD') === '1';
  const debug = stored('kn-debug') === '1';
  const cadence = localParams.get('canvasCadence') === '1';
  const desync = localParams.get('desync');
  return Object.freeze({
    local,
    devBuild,
    interactive: devBuild || localParams.has('knDiag') || debug,
    console: localParams.has('debug'),
    verbose: localParams.has('debug') || localParams.get('verbose') === '1' || debug,
    light: pageParams.get('knperf') === 'light',
    trace: localParams.get('kntrace') === '1',
    deep: localParams.get('kndiag') === 'deep' || desync === 'deep',
    liveFlush: localParams.get('knflush') === 'live',
    cadence,
    tickProfile: cadence || enabled('tickProfile', 'kn-tick-profile'),
    rollbackProbe: enabled('rbProbe', 'kn-rb-probe'),
    tickReturnTrace: enabled('tickReturnTrace', 'kn-tick-return-trace'),
    shadowVerbose: localParams.get('shadowVerbose') === '1',
    forceDesyncTick: localParams.get('forceDesyncTick') === '1',
    desync,
  });
}

/** URL opt-out: `?screenshots=off` or `?knperf=light` disables all diagnostic/preview image captures. */
export const urlForcesCaptureOff = (search: string): boolean => {
  const params = new URLSearchParams(search);
  return params.get('screenshots') === 'off' || params.get('knperf') === 'light';
};

export const captureEnabledFrom = (saved: string | null | undefined): boolean => saved !== 'off';

export const captureButtonText = (allowed: boolean, forcedOff: boolean): string =>
  `Diagnostic images: ${allowed ? 'On' : 'Off'}${forcedOff ? ' (URL override)' : ''}`;

export const captureStatusText = (forcedOff: boolean): string =>
  forcedOff ? 'Images are off for this page because screenshots=off or knperf=light is set in the URL.' : '';

export interface OgPreviewGateInput {
  readonly isHost: boolean;
  readonly listed: boolean;
  readonly hasPassword: boolean;
  readonly captureAllowed: boolean;
}

/** Host OG preview uploads only when host of a listed, password-free room with captures allowed. */
export function shouldUploadOgPreview(input: OgPreviewGateInput): boolean {
  return input.isHost && input.listed && !input.hasPassword && input.captureAllowed;
}

/** Coarse FNV-1a hash over top 4 bits of RGB on every 16th RGBA pixel for `RENDER-STALL` detection. */
export function hashPixels(rgba: ArrayLike<number>): number {
  let hash = 2166136261;
  const stride = 16 * 4;
  for (let i = 0; i < rgba.length; i += stride) {
    hash = Math.imul(hash ^ ((rgba[i] ?? 0) >> 4), 16777619) >>> 0;
    hash = Math.imul(hash ^ ((rgba[i + 1] ?? 0) >> 4), 16777619) >>> 0;
    hash = Math.imul(hash ^ ((rgba[i + 2] ?? 0) >> 4), 16777619) >>> 0;
  }
  return hash;
}

export interface CanvasHealth {
  readonly meanR: number;
  readonly meanG: number;
  readonly meanB: number;
  readonly brightness: number;
  readonly stdev: number;
  readonly range: number;
  readonly paleRatio: number;
  readonly yellowGreenRatio: number;
  readonly solidPale: boolean;
}

export function measureCanvasHealth(rgba: ArrayLike<number>): CanvasHealth {
  const n = rgba.length / 4;
  if (n <= 0) {
    return {
      meanR: 0,
      meanG: 0,
      meanB: 0,
      brightness: 0,
      stdev: 0,
      range: 0,
      paleRatio: 0,
      yellowGreenRatio: 0,
      solidPale: false,
    };
  }
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let min = 255;
  let max = 0;
  let palePixels = 0;
  let yellowGreenPixels = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i] ?? 0;
    const g = rgba[i + 1] ?? 0;
    const b = rgba[i + 2] ?? 0;
    sumR += r;
    sumG += g;
    sumB += b;
    if (r < min) min = r;
    if (g < min) min = g;
    if (b < min) min = b;
    if (r > max) max = r;
    if (g > max) max = g;
    if (b > max) max = b;
    if (r >= 200 && g >= 205 && b >= 175 && g >= b + 2 && Math.max(r, g, b) - Math.min(r, g, b) <= 80) {
      palePixels += 1;
    }
    if (r >= 145 && g >= 145 && b <= 165 && g >= b + 18 && Math.abs(r - g) <= 55) {
      yellowGreenPixels += 1;
    }
  }
  const meanR = sumR / n;
  const meanG = sumG / n;
  const meanB = sumB / n;
  let variance = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    variance += ((rgba[i] ?? 0) - meanR) ** 2 + ((rgba[i + 1] ?? 0) - meanG) ** 2 + ((rgba[i + 2] ?? 0) - meanB) ** 2;
  }
  const stdev = Math.sqrt(variance / (n * 3));
  const brightness = (meanR + meanG + meanB) / 3;
  const range = max - min;
  const paleRatio = palePixels / n;
  const yellowGreenRatio = yellowGreenPixels / n;
  const solidPale =
    brightness >= 130 &&
    stdev <= 24 &&
    range <= 75 &&
    (paleRatio >= 0.78 || yellowGreenRatio >= 0.82) &&
    meanG >= meanB + 8;
  return {
    meanR: Math.round(meanR),
    meanG: Math.round(meanG),
    meanB: Math.round(meanB),
    brightness: Math.round(brightness),
    stdev: Number(stdev.toFixed(1)),
    range,
    paleRatio: Number(paleRatio.toFixed(3)),
    yellowGreenRatio: Number(yellowGreenRatio.toFixed(3)),
    solidPale,
  };
}

export interface Crop {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
}

/** Centered 4:3 crop rectangle for diagnostic screenshots and OG previews. */
export function screenshotCrop(width: number, height: number): Crop {
  if (width <= 0 || height <= 0) return { sx: 0, sy: 0, sw: 0, sh: 0 };
  const targetRatio = 4 / 3;
  const srcRatio = width / height;
  if (srcRatio > targetRatio) {
    const sw = Math.round(height * targetRatio);
    return { sx: Math.round((width - sw) / 2), sy: 0, sw, sh: height };
  }
  if (srcRatio < targetRatio) {
    const sh = Math.round(width / targetRatio);
    return { sx: 0, sy: Math.round((height - sh) / 2), sw: width, sh };
  }
  return { sx: 0, sy: 0, sw: width, sh: height };
}

export function audioTransition(previous: string, current: string): 'stall' | 'resume' | null {
  if (current === previous) return null;
  if (current !== 'running' && previous === 'running') return 'stall';
  if (current === 'running' && previous !== '' && previous !== 'running') return 'resume';
  return null;
}

export interface DiagEvent {
  readonly t: number;
  readonly type: 'visibility' | 'focus' | 'touch' | 'mainloop';
  readonly detail: string;
}

export function buildLogDumpText(
  meta: {
    readonly roomId?: string | null | undefined;
    readonly matchId?: string | null | undefined;
    readonly frame?: number | null | undefined;
    readonly slot?: number | null | undefined;
  },
  lines: readonly string[],
  events: readonly DiagEvent[],
): string {
  const header = [
    '# kaillera-next v2 diagnostic log dump',
    `room=${meta.roomId ?? 'none'} match=${meta.matchId ?? 'none'} slot=${meta.slot ?? 'none'} frame=${meta.frame ?? 0}`,
    '--- log ---',
    ...lines,
    '--- events ---',
    ...events.map((ev) => `${ev.t.toFixed(1)} [${ev.type}] ${ev.detail}`),
  ];
  return `${header.join('\n')}\n`;
}
