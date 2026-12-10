import { z } from '../../shared/zod-jitless.ts';
import type { AxisProfile } from './gamepad-axes.ts';

export type JsonPrimitive = string | number | boolean | null | undefined;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

const PAD_INDEX = /^(0|[1-9][0-9]*)$/;

const maybe = <T extends z.ZodType>(schema: T) => schema.nullable().optional();

const StickAxisSchema = z.object({
  index: z.number().int().min(0),
  bits: maybe(z.array(z.number().int())),
});

const AxisButtonSchema = z.object({
  pos: z.number().int(),
  neg: z.number().int(),
});

export const GamepadProfileSchema = z.object({
  name: maybe(z.string()),
  buttons: z.record(z.string().regex(PAD_INDEX), z.number().int()),
  axes: maybe(
    z.object({
      stickX: maybe(StickAxisSchema),
      stickY: maybe(StickAxisSchema),
    }),
  ),
  axisButtons: maybe(z.record(z.string().regex(PAD_INDEX), AxisButtonSchema)),
  axisRange: maybe(z.number().finite().gt(0)),
  axisCenter: maybe(z.literal('auto')),
  deadzone: maybe(z.number().finite()),
});

export type GamepadProfile = z.infer<typeof GamepadProfileSchema>;

/** A gamepad profile: built in, or as the player saved it. */
export interface PadProfile extends AxisProfile {
  readonly name?: string | null | undefined;
  readonly match?: ((id: string, mapping?: string) => boolean) | undefined;
  /** Pad button index to N64 button mask. */
  readonly buttons: Readonly<Record<string, number>>;
  readonly axisCenter?: 'auto' | null | undefined;
  readonly deadzone?: number | null | undefined;
}

/** A profile chosen for a pad: it always has a name and a matcher. */
export interface ResolvedProfile extends PadProfile {
  readonly name: string;
  readonly match: (id: string, mapping?: string) => boolean;
}

export const DEFAULT_DEADZONE = 0.15;

const STANDARD_MAPPING = {
  buttons: {
    0: 1 << 0, // face bottom (A/Cross) -> N64 A (JOYPAD_B)
    1: 1 << 1, // face right (B/Circle) -> N64 B (JOYPAD_Y)
    9: 1 << 3, // start -> Start
    12: 1 << 4, // dpad up -> D-Up
    13: 1 << 5, // dpad down -> D-Down
    14: 1 << 6, // dpad left -> D-Left
    15: 1 << 7, // dpad right -> D-Right
    4: 1 << 10, // LB -> L (JOYPAD_L)
    5: 1 << 11, // RB -> R (JOYPAD_R)
    6: 1 << 12, // LT -> Z (JOYPAD_L2)
  },
  axes: {
    stickX: { index: 0, bits: [16, 17] },
    stickY: { index: 1, bits: [18, 19] },
  },
  axisButtons: {
    2: { pos: 1 << 21, neg: 1 << 20 }, // R stick X: pos(right)->CRight(21), neg(left)->CLeft(20)
    3: { pos: 1 << 22, neg: 1 << 23 }, // R stick Y: pos->CDown(22), neg->CUp(23)
  },
  deadzone: DEFAULT_DEADZONE,
} satisfies PadProfile;

export const STANDARD_PROFILE: ResolvedProfile = {
  name: 'Standard',
  match: () => true,
  ...STANDARD_MAPPING,
};

/**
 * Ordered built-in profile registry. First match wins:
 * Raphnet N64 and Switch 2 Pro before Standard fallback.
 */
export const BUILT_IN_PROFILES: readonly ResolvedProfile[] = [
  {
    name: 'Raphnet N64',
    match: (id: string) => id.includes('Raphnet') || id.includes('0964'),
    ...STANDARD_MAPPING,
  },
  {
    name: 'Switch 2 Pro',
    match: (id: string, mapping?: string) => /\b0?57e\b/i.test(id) && /\b2069\b/.test(id) && mapping !== 'standard',
    buttons: {
      0: 1 << 0, // B (bottom face) -> N64 A
      1: 1 << 1, // A (right face) -> N64 B
      6: 1 << 3, // + -> Start
      11: 1 << 4, // dpad up -> D-Up
      8: 1 << 5, // dpad down -> D-Down
      10: 1 << 6, // dpad left -> D-Left
      9: 1 << 7, // dpad right -> D-Right
      12: 1 << 10, // L -> L
      4: 1 << 11, // R -> R
      13: 1 << 12, // ZL -> Z
    },
    axes: {
      stickX: { index: 0, bits: [16, 17] },
      stickY: { index: 1, bits: [19, 18] }, // +Y is UP on Switch 2 Pro
    },
    axisButtons: {
      3: { pos: 1 << 21, neg: 1 << 20 },
      5: { pos: 1 << 23, neg: 1 << 22 },
    },
    axisRange: 0.8,
    axisCenter: 'auto',
    deadzone: DEFAULT_DEADZONE,
  },
  STANDARD_PROFILE,
];

/** Select the matching built-in profile for a gamepad `id` and browser `mapping`. */
export function builtInProfile(id: string, mapping: string | undefined): ResolvedProfile {
  return BUILT_IN_PROFILES.find((p) => p.match(id, mapping)) ?? STANDARD_PROFILE;
}

/** Decode a parsed JSON value into a `GamepadProfile`, or null if invalid. */
export function decodeGamepadProfile(raw: JsonValue | PadProfile): GamepadProfile | null {
  const result = GamepadProfileSchema.safeParse(raw);
  return result.success ? result.data : null;
}

/** Parse and validate a JSON string into a `GamepadProfile`, or null if invalid. */
export function decodeGamepadProfileJson(rawJson: string): GamepadProfile | null {
  if (!rawJson) return null;
  try {
    // SAFETY: JSON.parse output is immediately validated by GamepadProfileSchema.safeParse.
    return decodeGamepadProfile(JSON.parse(rawJson) as JsonValue);
  } catch {
    return null;
  }
}

export interface GamepadStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type StorageBackingLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Safe Web Storage wrapper with an in-memory fallback when storage throws or is unavailable. */
export function createSafeGamepadStorage(rawStorage?: StorageBackingLike | null): GamepadStorageLike {
  const memory = new Map<string, string>();
  const overrides = new Map<string, string | null>();
  const resolveBacking = (): StorageBackingLike | null => {
    if (rawStorage !== undefined) return rawStorage;
    try {
      return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
    } catch {
      return null;
    }
  };
  return {
    getItem(key: string): string | null {
      if (overrides.has(key)) return overrides.get(key) ?? null;
      const backing = resolveBacking();
      if (backing) {
        try {
          const val = backing.getItem(key);
          if (val !== null) return val;
        } catch {
          /* fall through to in-memory store */
        }
      }
      return memory.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      memory.set(key, value);
      const backing = resolveBacking();
      if (backing) {
        try {
          backing.setItem(key, value);
          overrides.delete(key);
          return;
        } catch {
          /* fall through to override when backing rejects write */
        }
      }
      overrides.set(key, value);
    },
    removeItem(key: string): void {
      memory.delete(key);
      const backing = resolveBacking();
      if (backing) {
        try {
          backing.removeItem(key);
          overrides.delete(key);
          return;
        } catch {
          /* fall through to tombstone when backing rejects remove */
        }
      }
      overrides.set(key, null);
    },
  };
}
