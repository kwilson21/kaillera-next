import { enhanceCustomSelect, type CustomSelectHandle } from './custom-select.ts';
import { PLAY_IDS } from './play-ids.ts';

export type DesktopResFactor = 1 | 2 | 3 | 4;

export const DEFAULT_DESKTOP_RES_FACTOR: DesktopResFactor = 1;
export const DESKTOP_RES_STORAGE_KEY = 'kn-v2-desktop-res-factor';

export interface DesktopResOption {
  readonly value: DesktopResFactor;
  readonly label: string;
}

export const DESKTOP_RES_OPTIONS: readonly DesktopResOption[] = [
  { value: 1, label: '1× (Native 640×480)' },
  { value: 2, label: '2× (Internal 2×)' },
  { value: 3, label: '3× (960×720)' },
  { value: 4, label: '4× (1280×960)' },
];

export interface CanvasDimensions {
  readonly width: number;
  readonly height: number;
}

export interface EffectiveResFactorInput {
  readonly requested: DesktopResFactor;
  readonly desktopSupported: boolean;
  readonly streamingHost: boolean;
}

export interface NavigatorLike {
  readonly maxTouchPoints?: number | undefined;
  readonly userAgent?: string | undefined;
}

export interface ResElementLike<E> {
  id: string;
  className: string;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  appendChild(child: E): void;
  after?(node: E): void;
  addEventListener?(type: string, fn: () => void): void;
  removeEventListener?(type: string, fn: () => void): void;
  remove?(): void;
}

export interface ResDocLike<E extends ResElementLike<E>> {
  createElement(tagName: 'label'): E & { htmlFor: string };
  createElement(tagName: 'select'): E & { value: string };
  createElement(tagName: 'option'): E & { value: string; selected: boolean };
  createElement(tagName: string): E;
  getElementById(id: string): E | null;
}

export interface MountDesktopResolutionControlOptions<E extends ResElementLike<E>> {
  readonly doc?: ResDocLike<E> | undefined;
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;
  readonly anchor?: E | null | undefined;
  readonly desktopSupported?: boolean | undefined;
  readonly onChange?: ((factor: DesktopResFactor) => void) | undefined;
}

export interface DesktopResolutionControlHandle {
  readonly supported: boolean;
  readonly getFactor: () => DesktopResFactor;
  readonly getEffectiveFactor: (streamingHost: boolean) => DesktopResFactor;
  readonly dispose: () => void;
}

/** Clamps arbitrary input to a supported integer N64 GLideN64 NativeResFactor (`1..4`). */
export function clampResFactor(value: number | string | null | undefined): DesktopResFactor {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_DESKTOP_RES_FACTOR;
  const i = Math.trunc(n);
  if (i <= 1) return 1;
  if (i === 2) return 2;
  if (i === 3) return 3;
  return 4;
}

/** Returns backing `<canvas>` / OffscreenCanvas WebGL2 pixel dimensions for `factor`. */
export function canvasSizeForResFactor(factor: DesktopResFactor): CanvasDimensions {
  if (factor === 4) return { width: 1280, height: 960 };
  if (factor === 3) return { width: 960, height: 720 };
  return { width: 640, height: 480 };
}

/** Returns true only on desktop/laptop environments (phones/tablets stay locked to `1×`). */
export function isDesktopResolutionSupported(
  nav: NavigatorLike | null = typeof navigator !== 'undefined' ? navigator : null,
  matchMediaFn: ((query: string) => { readonly matches: boolean }) | null = typeof globalThis.matchMedia === 'function'
    ? (q) => globalThis.matchMedia(q)
    : null,
): boolean {
  const ua = nav?.userAgent ?? '';
  if (/Android|iPhone|iPad|iPod|Mobile|Tablet|Silk|Kindle/i.test(ua)) return false;
  const touchPoints = nav?.maxTouchPoints ?? 0;
  const coarseOnly = matchMediaFn?.('(pointer: coarse) and (hover: none)').matches === true;
  if (coarseOnly && touchPoints > 0) return false;
  return true;
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function loadDesktopResFactor(storage?: Pick<Storage, 'getItem'> | null): DesktopResFactor {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return DEFAULT_DESKTOP_RES_FACTOR;
  try {
    return clampResFactor(store.getItem(DESKTOP_RES_STORAGE_KEY));
  } catch {
    return DEFAULT_DESKTOP_RES_FACTOR;
  }
}

export function saveDesktopResFactor(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  factor: DesktopResFactor,
): void {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return;
  try {
    store.setItem(DESKTOP_RES_STORAGE_KEY, String(clampResFactor(factor)));
  } catch {
    // Ignore restricted/full WebStorage.
  }
}

/** Locks mobile devices and streaming hosts to `1×` while applying desktop `1×..4×` locally. */
export function effectiveResFactor(input: EffectiveResFactorInput): DesktopResFactor {
  if (!input.desktopSupported || input.streamingHost) return DEFAULT_DESKTOP_RES_FACTOR;
  return clampResFactor(input.requested);
}

/**
 * Dynamically mounts a desktop-only resolution selector after `anchor` without adding raw IDs to
 * `play-v2.html` (mobile stays locked at `1×` and sees no resolution picker).
 */
export function mountDesktopResolutionControl<E extends ResElementLike<E>>(
  opts: MountDesktopResolutionControlOptions<E>,
): DesktopResolutionControlHandle {
  const supported = opts.desktopSupported ?? isDesktopResolutionSupported();
  let current: DesktopResFactor = supported ? loadDesktopResFactor(opts.storage) : DEFAULT_DESKTOP_RES_FACTOR;
  const doc = opts.doc;
  const anchor = opts.anchor ?? doc?.getElementById(PLAY_IDS.inputPredictorSetting) ?? null;
  if (!supported || !doc || typeof doc.createElement !== 'function' || !anchor) {
    return {
      supported,
      getFactor: () => (supported ? current : 1),
      getEffectiveFactor: () => 1,
      dispose: () => {},
    };
  }

  const card = doc.createElement('div');
  card.className = 'card-section kn-res-setting';
  const row = doc.createElement('div');
  row.className = 'kn-res-row';
  const label = doc.createElement('label');
  label.className = 'mode-label';
  const selectId = 'kn-desktop-res-select';
  label.htmlFor = selectId;
  label.textContent = 'Render scale:';
  const select = doc.createElement('select');
  select.id = selectId;
  select.className = 'kn-res-select';
  select.setAttribute('aria-label', 'Desktop render resolution');
  for (const opt of DESKTOP_RES_OPTIONS) {
    const el = doc.createElement('option');
    el.value = String(opt.value);
    el.textContent = opt.label;
    if (opt.value === current) el.selected = true;
    select.appendChild(el);
  }
  const hint = doc.createElement('p');
  hint.className = 'opt-hint';
  hint.textContent = 'Local 3D render clarity on desktop (takes effect next match start; keeps netplay in sync).';
  row.appendChild(label);
  row.appendChild(select);
  card.appendChild(row);
  card.appendChild(hint);

  anchor.after?.(card);

  const onSelectChange = (): void => {
    current = clampResFactor(select.value ?? '');
    saveDesktopResFactor(opts.storage, current);
    opts.onChange?.(current);
  };
  select.addEventListener?.('change', onSelectChange);

  let customSelect: CustomSelectHandle | null = null;
  if (
    typeof Document !== 'undefined' &&
    typeof HTMLSelectElement !== 'undefined' &&
    doc instanceof Document &&
    select instanceof HTMLSelectElement
  ) {
    customSelect = enhanceCustomSelect(doc, select, {
      subtitles: {
        '1': 'Fastest & original N64 look',
        '2': 'Sharp HD edges',
        '3': 'Full 1080p+ clarity',
        '4': 'Ultra-crisp 4K desktop',
      },
    });
  }

  return {
    supported: true,
    getFactor: () => current,
    getEffectiveFactor: (streamingHost: boolean) =>
      effectiveResFactor({ requested: current, desktopSupported: true, streamingHost }),
    dispose() {
      customSelect?.dispose();
      select.removeEventListener?.('change', onSelectChange);
      card.remove?.();
    },
  };
}
