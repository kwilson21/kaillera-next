import type { N64Input } from '../../shared/protocol/wire-codec.ts';
import {
  analogScale,
  axisTransform,
  C_X_MASK,
  C_Y_MASK,
  digitalSnap,
  gamepadDisplayName,
  n64StickMax,
  type AxisName,
} from './gamepad-axes.ts';
import {
  builtInProfile,
  createSafeGamepadStorage,
  decodeGamepadProfileJson,
  DEFAULT_DEADZONE,
  type GamepadStorageLike,
  type PadProfile,
  type ResolvedProfile,
} from './gamepad-profile.ts';
import type { InputSabWriter } from './input-sab.ts';

export { createSafeGamepadStorage, type GamepadStorageLike } from './gamepad-profile.ts';

export interface PadReading {
  readonly id: string;
  readonly mapping: string;
  readonly connected?: boolean | undefined;
  readonly buttons: ArrayLike<{ readonly pressed: boolean }>;
  readonly axes: ArrayLike<number>;
}

export interface GamepadEnv {
  readonly getGamepads: () => ArrayLike<PadReading | null | undefined>;
  readonly storage: GamepadStorageLike;
  readonly getRomHash: () => string | null;
  readonly now: () => number;
  readonly listen: (poll: () => void) => void;
  readonly unlisten: (poll: () => void) => void;
  readonly every: (poll: () => void, ms: number) => () => void;
  readonly warn: (message: string) => void;
}

export interface StartOptions {
  readonly playerSlot?: number | undefined;
  readonly onUpdate?: (() => void) | null | undefined;
}

export interface DetectedGamepad {
  readonly index: number;
  readonly id: string;
  readonly profileName: string;
}

export interface SlotAssignment {
  readonly gamepadIndex: number;
  readonly profileName: string;
  readonly gamepadId: string;
}

export type SlotAssignmentMap = { readonly [slot: string]: SlotAssignment };

export interface GamepadSettingsSnapshot {
  readonly range: number;
  readonly sensitivity: number;
  readonly deadzones: {
    readonly lx: number;
    readonly ly: number;
    readonly cx: number;
    readonly cy: number;
  };
}

export interface ActiveGamepadProfile {
  readonly id: string;
  readonly profileName: string;
  readonly profile: ResolvedProfile;
}

export interface GamepadManager {
  start(opts?: StartOptions | null): void;
  stop(): void;
  setPlayerSlot(slot: number): void;
  readGamepad(slot: number): N64Input | null;
  axisTransform: typeof axisTransform;
  axisCenter(gpIndex: number, axisIndex: number): number;
  displayName(id: string): string;
  hasGamepad(slot: number): boolean;
  getAssignments(): SlotAssignmentMap;
  reassignSlot(slot: number, gamepadIndex: number): void;
  getDetected(): readonly DetectedGamepad[];
  saveGamepadProfile(gamepadId: string, profile: PadProfile): void;
  clearGamepadProfile(gamepadId: string): void;
  getDefaultProfile(gamepadId: string, mapping?: string): ResolvedProfile;
  hasCustomProfile(gamepadId: string): boolean;
  nativeGetGamepads(): ArrayLike<PadReading | null | undefined>;
  getCurrentSettings(): GamepadSettingsSnapshot;
  getActiveProfile(slot: number): ActiveGamepadProfile | null;
  setSetting(key: string, value: number | string, scope?: 'game' | 'global'): void;
}

interface DetectedEntry {
  readonly id: string;
  readonly mapping: string;
  profileName: string;
  profile: ResolvedProfile;
}

const DEFAULT_RANGE = 66;
const RANGE_CACHE_MS = 1000;
const CENTER_MAX = 0.15;
const CENTER_STEADY = 0.02;

export function createBrowserGamepadEnv(opts?: { readonly getRomHash?: () => string | null }): GamepadEnv {
  return {
    getGamepads: () =>
      typeof globalThis.navigator !== 'undefined' && typeof globalThis.navigator.getGamepads === 'function'
        ? globalThis.navigator.getGamepads()
        : [],
    storage: createSafeGamepadStorage(),
    getRomHash: opts?.getRomHash ?? (() => null),
    now: () => (typeof globalThis.performance !== 'undefined' ? globalThis.performance.now() : Date.now()),
    listen: (poll: () => void) => {
      if (typeof globalThis.addEventListener !== 'function') return;
      globalThis.addEventListener('gamepadconnected', poll);
      globalThis.addEventListener('gamepaddisconnected', poll);
    },
    unlisten: (poll: () => void) => {
      if (typeof globalThis.removeEventListener !== 'function') return;
      globalThis.removeEventListener('gamepadconnected', poll);
      globalThis.removeEventListener('gamepaddisconnected', poll);
    },
    every: (poll: () => void, ms: number) => {
      const id = globalThis.setInterval(poll, ms);
      return () => globalThis.clearInterval(id);
    },
    warn: (message: string) => console.warn(message),
  };
}

/** Merge a gamepad reading on top of a keyboard/touch base input frame. */
export function mergeGamepadInput(base: N64Input, pad: N64Input | null): N64Input {
  if (!pad) return base;
  return {
    buttons: (base.buttons | pad.buttons) & 0xffff,
    lx: pad.lx !== 0 ? pad.lx : base.lx,
    ly: pad.ly !== 0 ? pad.ly : base.ly,
    cx: pad.cx !== 0 ? pad.cx : base.cx,
    cy: pad.cy !== 0 ? pad.cy : base.cy,
  };
}

/** Read the slot's gamepad, merge with optional keyboard/touch base, and publish to `InputSabWriter`. */
export function publishGamepadToSab(
  writer: InputSabWriter,
  pad: N64Input | null,
  base: N64Input = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 },
): N64Input {
  const merged = mergeGamepadInput(base, pad);
  writer.publish(merged);
  return merged;
}

export function createGamepadManager(env: GamepadEnv = createBrowserGamepadEnv()): GamepadManager {
  const getSetting = (
    key: string,
    parse: (stored: string) => number,
    validate: (value: number) => boolean,
    fallback: number,
  ): number => {
    try {
      const hash = env.getRomHash();
      if (hash) {
        const gv = parse(env.storage.getItem(`kn-gamepad:${hash}:${key}`) ?? '');
        if (validate(gv)) return gv;
      }
      const v = parse(env.storage.getItem(key) ?? '');
      if (validate(v)) return v;
    } catch {
      /* storage error reads as nothing stored */
    }
    return fallback;
  };

  let cachedRange: number | null = null;
  let cachedRangeTime = 0;

  const getRange = (): number => {
    const now = env.now();
    if (cachedRange !== null && now - cachedRangeTime < RANGE_CACHE_MS) return cachedRange;
    const range = getSetting(
      'kn-analog-range',
      (s) => parseInt(s, 10),
      (v) => v >= 0 && v <= 100,
      DEFAULT_RANGE,
    );
    cachedRange = range;
    cachedRangeTime = now;
    return range;
  };

  const getDeadzone = (key: string): number => getSetting(key, parseFloat, (v) => v >= 0 && v <= 1, DEFAULT_DEADZONE);
  const getSensitivity = (): number =>
    getSetting('kn-analog-sensitivity', parseFloat, (v) => v >= 0.5 && v <= 2.0, 1.0);
  const scaleAnalog = (value: number, dz: number): number =>
    Math.abs(value) < dz ? 0 : analogScale(value, dz, getRange(), getSensitivity());
  const snapDigital = (value: number, dz: number): number =>
    Math.abs(value) < dz ? 0 : digitalSnap(value, dz, getRange());

  let stopPolling: (() => void) | null = null;
  let playerSlot = 0;
  let onUpdate: (() => void) | null = null;
  const assignments: Record<string, number> = {};
  const detected: Record<string, DetectedEntry> = {};
  let previousPadCount = 0;
  const centers: Record<string, Record<string, number>> = {};
  const centerCandidates: Record<string, number[]> = {};

  const resolveProfile = (id: string, mapping: string | undefined): ResolvedProfile => {
    try {
      const saved = env.storage.getItem(`gamepad-profile:${id}`);
      if (saved) {
        const profile = decodeGamepadProfileJson(saved);
        if (profile) return { ...profile, name: 'Custom', match: () => true };
        env.warn(`[gamepad] saved profile for "${id}" is not usable; using the built-in one`);
      }
    } catch {
      /* fall back to built-in profile */
    }
    return builtInProfile(id, mapping);
  };

  const axisCenter = (gpIndex: number, axisIndex: number): number => centers[gpIndex]?.[axisIndex] ?? 0;

  const updateCenter = (i: number, gp: PadReading, profile: PadProfile): void => {
    if (profile.axisCenter !== 'auto' || centers[i]) return;
    const rawIndices: (number | undefined)[] = [profile.axes?.stickX?.index, profile.axes?.stickY?.index];
    for (const k of Object.keys(profile.axisButtons ?? {})) rawIndices.push(Number(k));
    const axes: number[] = [];
    for (const idx of rawIndices) {
      if (idx !== undefined && Number.isInteger(idx) && idx >= 0 && idx < gp.axes.length) axes.push(idx);
    }
    const values: number[] = [];
    for (const a of axes) values.push(gp.axes[a] ?? Number.NaN);
    if (values.every((v) => v === 0)) return;
    if (values.some((v) => Math.abs(v) > CENTER_MAX)) {
      delete centerCandidates[i];
      return;
    }
    const prev = centerCandidates[i];
    if (prev && values.every((v, n) => Math.abs(v - (prev[n] ?? Number.NaN)) <= CENTER_STEADY)) {
      const centerMap: Record<string, number> = {};
      for (let n = 0; n < axes.length; n += 1) centerMap[String(axes[n])] = values[n] ?? Number.NaN;
      centers[i] = centerMap;
      delete centerCandidates[i];
    } else {
      centerCandidates[i] = values;
    }
  };

  const scan = (slotChanged: boolean): void => {
    const gamepads = env.getGamepads();
    let changed = slotChanged;
    for (let i = 0; i < Math.max(previousPadCount, gamepads.length); i += 1) {
      const gp = gamepads[i];
      if (!gp || gp.connected === false) {
        if (detected[i]) {
          for (const slot of Object.keys(assignments)) {
            if (assignments[slot] === i) delete assignments[slot];
          }
          delete detected[i];
          delete centers[i];
          delete centerCandidates[i];
          changed = true;
        }
        continue;
      }
      let entry = detected[i];
      if (!entry || entry.id !== gp.id) {
        const profile = resolveProfile(gp.id, gp.mapping);
        entry = { id: gp.id, mapping: gp.mapping, profileName: profile.name, profile };
        detected[i] = entry;
        delete centers[i];
        delete centerCandidates[i];
        changed = true;
      }
      updateCenter(i, gp, entry.profile);
    }
    previousPadCount = gamepads.length;
    if (assignments[playerSlot] === undefined) {
      const assigned = new Set(Object.values(assignments));
      for (const key of Object.keys(detected)) {
        const idx = Number(key);
        if (!assigned.has(idx)) {
          assignments[playerSlot] = idx;
          changed = true;
          break;
        }
      }
    }
    if (changed && onUpdate) onUpdate();
  };

  const poll = (): void => scan(false);
  const changeSlot = (slot: number): boolean => {
    if (slot === playerSlot) return false;
    const selected = assignments[playerSlot];
    if (selected !== undefined) {
      assignments[slot] ??= selected;
      delete assignments[playerSlot];
    }
    playerSlot = slot;
    return true;
  };

  const readGamepad = (slot: number): N64Input | null => {
    const gpIndex = assignments[slot];
    if (gpIndex === undefined) return null;
    const gp = env.getGamepads()[gpIndex];
    if (!gp || gp.connected === false) return null;
    const entry = detected[gpIndex];
    if (!entry) return null;

    const profile = entry.profile;
    let buttons = 0;
    for (const [btnIdx, bitmask] of Object.entries(profile.buttons)) {
      const idx = parseInt(btnIdx, 10);
      if (idx < gp.buttons.length && gp.buttons[idx]?.pressed) buttons |= bitmask;
    }
    const readAxis = (name: AxisName, axisIndex: number): number =>
      axisTransform(profile, name)(gp.axes[axisIndex] ?? Number.NaN, axisCenter(gpIndex, axisIndex));

    let lx = 0;
    let ly = 0;
    if (profile.axes) {
      const axX = profile.axes.stickX;
      const axY = profile.axes.stickY;
      if (axX && axX.index < gp.axes.length) lx = scaleAnalog(readAxis('lx', axX.index), getDeadzone('kn-deadzone-lx'));
      if (axY && axY.index < gp.axes.length) ly = scaleAnalog(readAxis('ly', axY.index), getDeadzone('kn-deadzone-ly'));
    }
    let cx = 0;
    let cy = 0;
    if (profile.axisButtons) {
      for (const [idx, cfg] of Object.entries(profile.axisButtons)) {
        const ai = parseInt(idx, 10);
        if (ai >= gp.axes.length) continue;
        if (cfg.pos & C_X_MASK || cfg.neg & C_X_MASK)
          cx = snapDigital(-readAxis('cx', ai), getDeadzone('kn-deadzone-cx'));
        if (cfg.pos & C_Y_MASK || cfg.neg & C_Y_MASK)
          cy = snapDigital(readAxis('cy', ai), getDeadzone('kn-deadzone-cy'));
      }
    }
    if (cx === 0) {
      const cl = buttons & (1 << 20);
      const cr = buttons & (1 << 21);
      if (cl && !cr) cx = n64StickMax(getRange());
      else if (cr && !cl) cx = -n64StickMax(getRange());
    }
    if (cy === 0) {
      const cd = buttons & (1 << 22);
      const cu = buttons & (1 << 23);
      if (cd && !cu) cy = n64StickMax(getRange());
      else if (cu && !cd) cy = -n64StickMax(getRange());
    }
    return { buttons, lx, ly, cx, cy };
  };

  const reresolve = (gamepadId: string): void => {
    for (const entry of Object.values(detected)) {
      if (entry.id === gamepadId) {
        const resolved = resolveProfile(gamepadId, entry.mapping);
        entry.profile = resolved;
        entry.profileName = resolved.name;
      }
    }
    if (onUpdate) onUpdate();
  };

  return {
    start(opts?: StartOptions | null): void {
      const slotChanged = changeSlot(opts?.playerSlot ?? 0);
      if (opts?.onUpdate !== undefined) onUpdate = opts.onUpdate;
      scan(slotChanged);
      env.listen(poll);
      if (stopPolling) stopPolling();
      stopPolling = env.every(poll, 500);
    },
    stop(): void {
      if (stopPolling) {
        stopPolling();
        stopPolling = null;
      }
      env.unlisten(poll);
    },
    setPlayerSlot(slot: number): void {
      if (changeSlot(slot)) scan(true);
    },
    readGamepad,
    axisTransform,
    axisCenter,
    displayName: gamepadDisplayName,
    hasGamepad(slot: number): boolean {
      const gpIndex = assignments[slot];
      return gpIndex !== undefined && Boolean(detected[gpIndex]);
    },
    getAssignments(): SlotAssignmentMap {
      const entries: [string, SlotAssignment][] = [];
      for (const [slot, gpIndex] of Object.entries(assignments)) {
        const entry = detected[gpIndex];
        if (entry) entries.push([slot, { gamepadIndex: gpIndex, profileName: entry.profileName, gamepadId: entry.id }]);
      }
      return Object.fromEntries(entries);
    },
    reassignSlot(slot: number, gamepadIndex: number): void {
      if (detected[gamepadIndex]) {
        assignments[slot] = gamepadIndex;
        if (onUpdate) onUpdate();
      }
    },
    getDetected(): readonly DetectedGamepad[] {
      const list: DetectedGamepad[] = [];
      for (const [idx, entry] of Object.entries(detected)) {
        list.push({ index: parseInt(idx, 10), id: entry.id, profileName: entry.profileName });
      }
      return list;
    },
    saveGamepadProfile(gamepadId: string, profile: PadProfile): void {
      try {
        env.storage.setItem(`gamepad-profile:${gamepadId}`, JSON.stringify(profile));
      } catch {
        /* profile remains active in memory if storage fails */
      }
      reresolve(gamepadId);
    },
    clearGamepadProfile(gamepadId: string): void {
      try {
        env.storage.removeItem(`gamepad-profile:${gamepadId}`);
      } catch {
        /* ignore */
      }
      reresolve(gamepadId);
    },
    getDefaultProfile(
      gamepadId: string,
      mapping: string | undefined = Object.values(detected).find((e) => e.id === gamepadId)?.mapping,
    ): ResolvedProfile {
      return builtInProfile(gamepadId, mapping);
    },
    hasCustomProfile(gamepadId: string): boolean {
      try {
        return env.storage.getItem(`gamepad-profile:${gamepadId}`) !== null;
      } catch {
        return false;
      }
    },
    nativeGetGamepads: () => env.getGamepads(),
    getCurrentSettings: () => ({
      range: getRange(),
      sensitivity: getSensitivity(),
      deadzones: {
        lx: getDeadzone('kn-deadzone-lx'),
        ly: getDeadzone('kn-deadzone-ly'),
        cx: getDeadzone('kn-deadzone-cx'),
        cy: getDeadzone('kn-deadzone-cy'),
      },
    }),
    getActiveProfile(slot: number): ActiveGamepadProfile | null {
      const gpIndex = assignments[slot];
      if (gpIndex === undefined) return null;
      const entry = detected[gpIndex];
      return entry ? { id: entry.id, profileName: entry.profileName, profile: entry.profile } : null;
    },
    setSetting(key: string, value: number | string, scope?: 'game' | 'global'): void {
      const hash = scope === 'game' ? env.getRomHash() : null;
      env.storage.setItem(hash ? `kn-gamepad:${hash}:${key}` : key, String(value));
      cachedRange = null;
      cachedRangeTime = 0;
    },
  };
}
