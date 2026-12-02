/**
 * A gamepad profile the player saved from the remap wizard or the
 * controller settings panel: which pad button is which N64 button, and how
 * the pad's axes are read. web/src/page/gamepad-manager.ts keeps one per pad
 * id in localStorage and reads it back when the pad connects.
 */
import { makeOptionDecoder, s, type Infer, type Validator } from './wire.ts';

/** A missing value, or the null that JSON writes for one that was not a number. */
const maybe = <T>(schema: Validator<T>) => s.optional(s.nullOr(schema));

const PAD_INDEX = /^(0|[1-9][0-9]*)$/;

const hasOnlyPadIndexKeys = <Value>(record: { readonly [key: string]: Value }): boolean =>
  Object.keys(record).every((key) => PAD_INDEX.test(key));

/** One stick axis: the pad axis it reads and the N64 bit each end means. */
const StickAxis = s.struct({
  index: s.int({ min: 0 }),
  bits: maybe(s.array(s.int())),
});

/** A pad axis that acts as two buttons: the N64 mask each end presses. */
const AxisButton = s.struct({
  pos: s.int(),
  neg: s.int(),
});

export const GamepadProfile = s.struct({
  name: maybe(s.string()),
  /** Pad button index to N64 button mask. */
  buttons: s.record(s.int(), { filter: hasOnlyPadIndexKeys }),
  axes: maybe(s.struct({ stickX: maybe(StickAxis), stickY: maybe(StickAxis) })),
  /** Pad axis index to the two masks it presses. */
  axisButtons: maybe(s.record(AxisButton, { filter: hasOnlyPadIndexKeys })),
  /** The raw axis value of full deflection. */
  axisRange: maybe(s.finite({ gt: 0 })),
  axisCenter: maybe(s.literal('auto')),
  deadzone: maybe(s.finite()),
});
export type GamepadProfile = Infer<typeof GamepadProfile>;

/** The profile in a value read from storage, or null if it is not one. */
export const decodeGamepadProfile = makeOptionDecoder(GamepadProfile);
