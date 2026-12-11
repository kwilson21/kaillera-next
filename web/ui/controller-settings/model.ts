import type { AxisName } from '../../input/gamepad-axes.ts';
import type {
  ActiveGamepadProfile,
  DetectedGamepad,
  GamepadSettingsSnapshot,
  GamepadStorageLike,
  PadReading,
  SlotAssignmentMap,
} from '../../input/gamepad-manager.ts';
import type { PadProfile } from '../../input/gamepad-profile.ts';
import type { Switch2State } from '../../input/switch2-usb.ts';

export const KEYBOARD_MAP_KEY = 'keyboard-mapping';
export const RANGE_KEY = 'kn-analog-range';
export const SENSITIVITY_KEY = 'kn-analog-sensitivity';

export type DeadzoneKey = 'kn-deadzone-lx' | 'kn-deadzone-ly' | 'kn-deadzone-cx' | 'kn-deadzone-cy';

export const ANALOG_KEYS: readonly string[] = [
  RANGE_KEY,
  SENSITIVITY_KEY,
  'kn-deadzone-lx',
  'kn-deadzone-ly',
  'kn-deadzone-cx',
  'kn-deadzone-cy',
];

/** Legacy keyCode -> N64 input bit mapping persisted in `keyboard-mapping`. */
export type KeyMap = { readonly [key: string]: number };

export const DEFAULT_LEGACY_KEYMAP = {
  67: 0,
  88: 1,
  13: 3,
  86: 3,
  38: 4,
  40: 5,
  37: 6,
  39: 7,
  84: 10,
  89: 11,
  90: 12,
  68: 16,
  65: 17,
  83: 18,
  87: 19,
  74: 20,
  76: 21,
  75: 22,
  73: 23,
} satisfies KeyMap;

export interface N64Button {
  readonly label: string;
  readonly bit: number;
  readonly group: 'face' | 'dpad' | 'stick' | 'cbutton';
}

export const N64_BUTTONS: readonly N64Button[] = [
  { label: 'A', bit: 0, group: 'face' },
  { label: 'B', bit: 1, group: 'face' },
  { label: 'Start', bit: 3, group: 'face' },
  { label: 'Z', bit: 12, group: 'face' },
  { label: 'L', bit: 10, group: 'face' },
  { label: 'R', bit: 11, group: 'face' },
  { label: 'D-Up', bit: 4, group: 'dpad' },
  { label: 'D-Down', bit: 5, group: 'dpad' },
  { label: 'D-Left', bit: 6, group: 'dpad' },
  { label: 'D-Right', bit: 7, group: 'dpad' },
  { label: 'Stick Up', bit: 19, group: 'stick' },
  { label: 'Stick Down', bit: 18, group: 'stick' },
  { label: 'Stick Left', bit: 17, group: 'stick' },
  { label: 'Stick Right', bit: 16, group: 'stick' },
  { label: 'C-Up', bit: 23, group: 'cbutton' },
  { label: 'C-Down', bit: 22, group: 'cbutton' },
  { label: 'C-Left', bit: 20, group: 'cbutton' },
  { label: 'C-Right', bit: 21, group: 'cbutton' },
];

export type Captured =
  | { readonly kind: 'button'; readonly index: number }
  | { readonly kind: 'axis'; readonly index: number; readonly positive: boolean };

export interface CStickAxes {
  readonly cx: number;
  readonly cy: number;
}

export interface ControllerSettingsPanel {
  readonly open: () => void;
  readonly close: () => void;
  readonly toggle: () => void;
  readonly startQuickSetup: () => void;
  readonly refreshGrid: () => void;
  readonly isOpen: () => boolean;
  readonly dispose: () => void;
}

export interface PanelGamepads {
  readonly getAssignments: () => SlotAssignmentMap;
  readonly getDetected: () => readonly DetectedGamepad[];
  readonly reassignSlot: (slot: number, gamepadIndex: number) => void;
  readonly getActiveProfile: (slot: number) => ActiveGamepadProfile | null;
  readonly saveGamepadProfile: (gamepadId: string, profile: PadProfile) => void;
  readonly clearGamepadProfile: (gamepadId: string) => void;
  readonly getCurrentSettings: () => GamepadSettingsSnapshot;
  readonly setSetting: (key: string, value: number | string, scope?: 'game' | 'global') => void;
  readonly axisTransform: (profile: PadProfile, name: AxisName) => (raw: number, center?: number) => number;
  readonly axisCenter: (gamepadIndex: number, axisIndex: number) => number;
  readonly displayName: (id: string) => string;
  readonly nativeGetGamepads: () => ArrayLike<PadReading | null | undefined>;
}

export interface Switch2PanelBridge {
  readonly isSupported: () => boolean;
  readonly connect: () => Promise<void>;
  readonly getState: () => Switch2State;
  readonly subscribe?: ((listener: (state: Switch2State) => void) => () => void) | undefined;
}

export type TimerHandle = number | ReturnType<typeof globalThis.setTimeout>;

export interface ControllerSettingsHost {
  readonly document: Document;
  readonly gamepadManager: PanelGamepads;
  readonly storage?: GamepadStorageLike | undefined;
  readonly switch2?: Switch2PanelBridge | undefined;
  readonly getSlot?: (() => number) | undefined;
  readonly getRomHash?: (() => string | null) | undefined;
  readonly defaultKeyMap?: KeyMap | undefined;
  readonly onRemapActiveChange?: ((active: boolean) => void) | undefined;
  readonly onKeyMapChanged?: ((keyMap: KeyMap) => void) | undefined;
  readonly onStartRemap?: (() => void) | undefined;
  readonly isRemapWizardActive?: (() => boolean) | undefined;
  readonly onToast?: ((message: string) => void) | undefined;
  readonly confirm?: ((message: string) => boolean) | undefined;
  readonly requestAnimationFrame?: ((cb: () => void) => number) | undefined;
  readonly cancelAnimationFrame?: ((id: number) => void) | undefined;
  readonly setTimeout?: ((cb: () => void, ms: number) => TimerHandle) | undefined;
  readonly clearTimeout?: ((id: TimerHandle) => void) | undefined;
  readonly addGamepadEventListener?:
    | ((type: 'gamepadconnected' | 'gamepaddisconnected', listener: () => void) => void)
    | undefined;
  readonly removeGamepadEventListener?:
    | ((type: 'gamepadconnected' | 'gamepaddisconnected', listener: () => void) => void)
    | undefined;
}
