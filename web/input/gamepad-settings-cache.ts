import { DEFAULT_DEADZONE, type GamepadStorageLike } from './gamepad-profile.ts';

export const DEFAULT_RANGE = 66;
export const DEFAULT_SENSITIVITY = 1.0;
export const RANGE_CACHE_MS = 1000;

export interface GamepadSettingsCacheEnv {
  readonly storage: Pick<GamepadStorageLike, 'getItem'>;
  readonly getRomHash: () => string | null;
  readonly now: () => number;
  readonly ttlMs?: number | undefined;
}

export interface GamepadSettingsCache {
  getRange(): number;
  getDeadzone(key: string): number;
  getSensitivity(): number;
  clearCache(): void;
}

interface CachedSetting {
  readonly value: number;
  readonly time: number;
  readonly romHash: string | null;
}

export function createGamepadSettingsCache(env: GamepadSettingsCacheEnv): GamepadSettingsCache {
  const ttlMs = env.ttlMs ?? RANGE_CACHE_MS;
  const cache = new Map<string, CachedSetting>();

  const readUncached = (
    key: string,
    romHash: string | null,
    parse: (stored: string) => number,
    validate: (value: number) => boolean,
    fallback: number,
  ): number => {
    try {
      if (romHash) {
        const gv = parse(env.storage.getItem(`kn-gamepad:${romHash}:${key}`) ?? '');
        if (validate(gv)) return gv;
      }
      const v = parse(env.storage.getItem(key) ?? '');
      if (validate(v)) return v;
    } catch {
      /* storage error reads as nothing stored */
    }
    return fallback;
  };

  const getCachedSetting = (
    key: string,
    parse: (stored: string) => number,
    validate: (value: number) => boolean,
    fallback: number,
  ): number => {
    const romHash = env.getRomHash();
    const now = env.now();
    const cached = cache.get(key);
    if (cached && cached.romHash === romHash && now >= cached.time && now - cached.time < ttlMs) {
      return cached.value;
    }
    const value = readUncached(key, romHash, parse, validate, fallback);
    cache.set(key, { value, time: now, romHash });
    return value;
  };

  return {
    getRange: (): number =>
      getCachedSetting(
        'kn-analog-range',
        (s) => parseInt(s, 10),
        (v) => v >= 0 && v <= 100,
        DEFAULT_RANGE,
      ),
    getDeadzone: (key: string): number => getCachedSetting(key, parseFloat, (v) => v >= 0 && v <= 1, DEFAULT_DEADZONE),
    getSensitivity: (): number =>
      getCachedSetting('kn-analog-sensitivity', parseFloat, (v) => v >= 0.5 && v <= 2.0, DEFAULT_SENSITIVITY),
    clearCache: (): void => {
      cache.clear();
    },
  };
}
