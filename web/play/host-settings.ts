import { MAX_DELAY, MIN_DELAY } from '../../shared/constants.ts';
import type { GameMode } from '../../shared/protocol/room-schemas.ts';
import { z } from '../../shared/zod-jitless.ts';
import { formatEffectiveDelayText } from './auto-delay.ts';

export const HOST_SETTINGS_STORAGE_KEY = 'kn-v2:host-settings';
export const DEFAULT_HOST_DELAY_FRAMES = 2;

export type HostMode = 'rollback' | 'classic' | 'streaming';
export type HostResyncMode = 'auto' | 'manual' | 'off';
export type RawDelayValue = number | string | null | undefined;
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface HostSettings {
  readonly mode: HostMode;
  readonly listed: boolean;
  readonly resync: HostResyncMode;
  readonly earlyVideo: boolean;
  readonly delayAuto: boolean;
  readonly delayFrames: number;
  readonly sfuOnly: boolean;
}

export const DEFAULT_HOST_SETTINGS: HostSettings = Object.freeze({
  mode: 'rollback',
  listed: false,
  resync: 'auto',
  // Baked in by default: Chromium WebGL2 bench measured -17.38ms p50 / -18.57ms p99 presentation
  // latency with 0 RDRAM/CPU/pixel parity diffs across 1,133 G5 rollbacks.
  earlyVideo: true,
  delayAuto: true,
  delayFrames: DEFAULT_HOST_DELAY_FRAMES,
  sfuOnly: false,
});

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface HostControlsView {
  readonly delaySelectDisabled: boolean;
  readonly showClassicHint: boolean;
  readonly showRollbackOptions: boolean;
  readonly showDelayPicker: boolean;
  readonly effectiveDelayText: string;
}

/** Clamps a numeric/string frame delay to an integer in `MIN_DELAY..MAX_DELAY` (`1..12`), defaulting to `2`. */
export function clampHostDelayFrames(value: RawDelayValue): number {
  if (typeof value !== 'number' && typeof value !== 'string') return DEFAULT_HOST_DELAY_FRAMES;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_HOST_DELAY_FRAMES;
  return Math.max(MIN_DELAY, Math.min(MAX_DELAY, Math.trunc(parsed)));
}

export function isHostMode(value: string): value is HostMode {
  return value === 'rollback' || value === 'classic' || value === 'streaming';
}

export function isHostResyncMode(value: string): value is HostResyncMode {
  return value === 'auto' || value === 'manual' || value === 'off';
}

/** Maps a UI/host mode string (`'rollback' | 'classic' | 'streaming'`) to wire `GameMode`. */
export function hostModeToGameMode(mode: string | undefined, fallback: GameMode = 'rollback'): GameMode {
  if (mode === 'classic' || mode === 'lockstep') return 'lockstep';
  if (mode === 'streaming') return 'streaming';
  if (mode === 'rollback') return 'rollback';
  return fallback;
}

/** Maps wire `GameMode` (`'lockstep'` -> `'classic'`) to the host settings / shell mode label. */
export function gameModeToHostMode(mode: GameMode): HostMode {
  return mode === 'lockstep' ? 'classic' : mode;
}

const HostSettingsSchema = z.object({
  mode: z.enum(['rollback', 'classic', 'streaming']).catch('rollback'),
  listed: z.boolean().catch(false),
  resync: z.enum(['auto', 'manual', 'off']).catch('auto'),
  earlyVideo: z.boolean().catch(true),
  delayAuto: z.boolean().catch(true),
  delayFrames: z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .catch(DEFAULT_HOST_DELAY_FRAMES)
    .transform(clampHostDelayFrames),
  sfuOnly: z.boolean().catch(false),
});

/** Validates and normalizes untrusted stored JSON into a complete `HostSettings` record. */
export function normalizeHostSettings(raw: JsonValue | Partial<HostSettings>): HostSettings {
  const parsed = HostSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_HOST_SETTINGS;
}

export function resolveHostSettingsStorage(
  storage?: Pick<StorageLike, 'getItem' | 'setItem'> | null,
): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

/** Loads host settings safely from Web Storage (tolerates null, corrupted JSON, and blocked storage). */
export function loadHostSettings(storage: Pick<StorageLike, 'getItem'> | null | undefined): HostSettings {
  if (!storage) return DEFAULT_HOST_SETTINGS;
  try {
    const raw = storage.getItem(HOST_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_HOST_SETTINGS;
    // SAFETY: JSON.parse output is immediately validated field-by-field by HostSettingsSchema.safeParse.
    return normalizeHostSettings(JSON.parse(raw) as JsonValue);
  } catch {
    return DEFAULT_HOST_SETTINGS;
  }
}

/** Saves normalized host settings safely to Web Storage, returning `false` on private/quota throws. */
export function saveHostSettings(
  storage: Pick<StorageLike, 'setItem'> | null | undefined,
  settings: HostSettings,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(HOST_SETTINGS_STORAGE_KEY, JSON.stringify(normalizeHostSettings(settings)));
    return true;
  } catch {
    return false;
  }
}

/** Pure DOM visibility & delay readout state derived from `HostSettings`. */
export function deriveHostControlsView(
  settings: HostSettings,
  autoDelayFrames = DEFAULT_HOST_DELAY_FRAMES,
): HostControlsView {
  const showDelayPicker = settings.mode !== 'streaming';
  const frames = clampHostDelayFrames(settings.delayFrames);
  return {
    delaySelectDisabled: settings.delayAuto,
    showClassicHint: settings.mode === 'classic',
    showRollbackOptions: settings.mode === 'rollback',
    showDelayPicker,
    effectiveDelayText: formatEffectiveDelayText(settings.delayAuto, autoDelayFrames, frames, settings.mode),
  };
}
