import type { GamepadStorageLike, PadProfile } from './gamepad-profile.ts';

export const KEYBOARD_MAP_KEY = 'keyboard-mapping';

export type StepKind = 'button' | 'axis' | 'cbutton';
export type InputKind = 'button' | 'axis' | 'key' | 'skip';
export type StepVerdict = 'advance' | 'done' | 'ignore' | 'wrongStick';

export function stepVerdict(
  stepKind: StepKind,
  input: InputKind,
  hasPad: boolean,
  pairedAxis: number,
  inputAxis: number,
  step: number,
  stepCount: number,
): StepVerdict {
  if (input === 'button') {
    if (!hasPad || stepKind === 'axis') return 'ignore';
  }
  if (input === 'axis') {
    if (!hasPad || stepKind === 'button') return 'ignore';
    if (stepKind === 'axis' && pairedAxis >= 0 && pairedAxis !== inputAxis) return 'wrongStick';
  }
  if (step === stepCount - 1) return 'done';
  return 'advance';
}

export function stepAfter(step: number, verdict: StepVerdict): number {
  if (verdict === 'advance' || verdict === 'done') return step + 1;
  return step;
}

export type StickGroup = 'stickX' | 'stickY';

export type WizardStep =
  | { readonly prompt: string; readonly type: 'button' | 'cbutton'; readonly bit: number }
  | { readonly prompt: string; readonly type: 'axis'; readonly bit: number; readonly axisGroup: StickGroup };

export const WIZARD_STEPS: readonly WizardStep[] = [
  { prompt: 'Press: A', type: 'button', bit: 0 },
  { prompt: 'Press: B', type: 'button', bit: 1 },
  { prompt: 'Press: Start', type: 'button', bit: 3 },
  { prompt: 'Press: Z', type: 'button', bit: 12 },
  { prompt: 'Press: L', type: 'button', bit: 10 },
  { prompt: 'Press: R', type: 'button', bit: 11 },
  { prompt: 'Press: D-Up', type: 'button', bit: 4 },
  { prompt: 'Press: D-Down', type: 'button', bit: 5 },
  { prompt: 'Press: D-Left', type: 'button', bit: 6 },
  { prompt: 'Press: D-Right', type: 'button', bit: 7 },
  { prompt: 'Push stick UP', type: 'axis', bit: 19, axisGroup: 'stickY' },
  { prompt: 'Push stick DOWN', type: 'axis', bit: 18, axisGroup: 'stickY' },
  { prompt: 'Push stick LEFT', type: 'axis', bit: 17, axisGroup: 'stickX' },
  { prompt: 'Push stick RIGHT', type: 'axis', bit: 16, axisGroup: 'stickX' },
  { prompt: 'Press: C-Up', type: 'cbutton', bit: 23 },
  { prompt: 'Press: C-Down', type: 'cbutton', bit: 22 },
  { prompt: 'Press: C-Left', type: 'cbutton', bit: 20 },
  { prompt: 'Press: C-Right', type: 'cbutton', bit: 21 },
];

export type WizardKeyMap = Readonly<Record<number, number>>;

export const DEFAULT_KEY_MAP = {
  67: 0,
  88: 1,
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
} satisfies WizardKeyMap;

const CODE_TO_KEYCODE = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
  Escape: 27,
  Space: 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
} satisfies Readonly<Record<string, number>>;

export function resolveEventKeyCode(ev: {
  readonly keyCode?: number;
  readonly code?: string;
  readonly key?: string;
}): number {
  if (typeof ev.keyCode === 'number' && ev.keyCode > 0) return ev.keyCode;
  if (ev.key === 'Escape') return 27;
  if (ev.code && Object.hasOwn(CODE_TO_KEYCODE, ev.code)) {
    // SAFETY: Object.hasOwn guarantees `ev.code` is a key of `CODE_TO_KEYCODE`.
    return CODE_TO_KEYCODE[ev.code as keyof typeof CODE_TO_KEYCODE];
  }
  if (ev.code) {
    if (/^Key[A-Z]$/.test(ev.code)) return ev.code.charCodeAt(3);
    if (/^Digit[0-9]$/.test(ev.code)) return ev.code.charCodeAt(5);
  }
  return 0;
}

export type StickAxis = { readonly index: number; readonly bits: readonly [number, number] };
export type AxisButtons = { readonly pos: number; readonly neg: number };

export interface WizardPadProfile {
  readonly name: string;
  readonly buttons: Readonly<Record<number, number>>;
  readonly axes: Readonly<Record<string, StickAxis>>;
  readonly axisButtons?: Readonly<Record<number, AxisButtons>> | undefined;
  readonly axisRange?: number | undefined;
  readonly axisCenter?: 'auto' | null | undefined;
  readonly deadzone?: number | undefined;
}

export function wizardProfileFromPadProfile(current: PadProfile): WizardPadProfile {
  const axesEntries: [string, StickAxis][] = [];
  const sx = current.axes?.stickX;
  const sy = current.axes?.stickY;
  if (sx && sx.bits && sx.bits.length >= 2) {
    axesEntries.push(['stickX', { index: sx.index, bits: [sx.bits[0] ?? 16, sx.bits[1] ?? 17] }]);
  }
  if (sy && sy.bits && sy.bits.length >= 2) {
    axesEntries.push(['stickY', { index: sy.index, bits: [sy.bits[0] ?? 18, sy.bits[1] ?? 19] }]);
  }
  const axisButtonsEntries: [number, AxisButtons][] = [];
  for (const [k, v] of Object.entries(current.axisButtons ?? {})) {
    axisButtonsEntries.push([Number(k), { pos: v.pos, neg: v.neg }]);
  }
  const buttonEntries: [number, number][] = [];
  for (const [k, v] of Object.entries(current.buttons)) {
    buttonEntries.push([Number(k), v]);
  }
  return {
    name: 'Custom',
    buttons: Object.fromEntries(buttonEntries),
    axes: Object.fromEntries(axesEntries),
    axisButtons: Object.fromEntries(axisButtonsEntries),
    axisRange: current.axisRange ?? undefined,
    axisCenter: current.axisCenter,
    deadzone: current.deadzone || 0.3,
  };
}

type AxisCapture = {
  readonly index: number;
  readonly posBit?: number | undefined;
  readonly negBit?: number | undefined;
};

export interface WizardState {
  readonly step: number;
  readonly profile: WizardPadProfile | null;
  readonly keyMap: WizardKeyMap;
  readonly axisCaptures: Readonly<Partial<Record<StickGroup, AxisCapture>>>;
  readonly history: readonly WizardState[];
}

export function startWizardState(profile: WizardPadProfile | null, savedKeyMap: WizardKeyMap | null): WizardState {
  return {
    step: 0,
    profile,
    keyMap: savedKeyMap !== null && Object.keys(savedKeyMap).length > 0 ? { ...savedKeyMap } : { ...DEFAULT_KEY_MAP },
    axisCaptures: {},
    history: [],
  };
}

export type WizardInput =
  | { readonly kind: 'button'; readonly index: number }
  | { readonly kind: 'axis'; readonly index: number; readonly positive: boolean }
  | { readonly kind: 'key'; readonly keyCode: number }
  | { readonly kind: 'skip' }
  | { readonly kind: 'back' };

export type WizardOutcome =
  | { readonly state: WizardState; readonly result: 'advanced' | 'done' | 'ignored' }
  | { readonly state: WizardState; readonly result: 'wrong-stick'; readonly pairName: 'UP' | 'LEFT' };

export interface WizardPrompt {
  readonly prompt: string;
  readonly progress: string;
  readonly canGoBack: boolean;
}

const taken = (state: WizardState, verdict: 'advance' | 'done', changes: Partial<WizardState>): WizardOutcome => ({
  state: { ...state, ...changes, step: stepAfter(state.step, verdict), history: [...state.history, state] },
  result: verdict === 'done' ? 'done' : 'advanced',
});

type TakenInput = Exclude<WizardInput, { readonly kind: 'back' }>;

const changesFor = (state: WizardState, step: WizardStep, input: TakenInput): Partial<WizardState> => {
  if (input.kind === 'skip') return {};
  if (input.kind === 'key') return { keyMap: { ...state.keyMap, [input.keyCode]: step.bit } };
  const profile = state.profile;
  if (profile === null) return {};
  if (input.kind === 'button') {
    return { profile: { ...profile, buttons: { ...profile.buttons, [input.index]: 1 << step.bit } } };
  }
  if (step.type === 'axis') {
    const captured = state.axisCaptures[step.axisGroup];
    const nextCapture: AxisCapture = {
      index: input.index,
      posBit: input.positive ? step.bit : captured?.posBit,
      negBit: input.positive ? captured?.negBit : step.bit,
    };
    return { axisCaptures: { ...state.axisCaptures, [step.axisGroup]: nextCapture } };
  }
  const masks = profile.axisButtons?.[input.index] ?? { pos: 0, neg: 0 };
  const bit = 1 << step.bit;
  const pressed = input.positive ? { ...masks, pos: masks.pos | bit } : { ...masks, neg: masks.neg | bit };
  return { profile: { ...profile, axisButtons: { ...profile.axisButtons, [input.index]: pressed } } };
};

export function wizardInput(state: WizardState, input: WizardInput): WizardOutcome {
  if (input.kind === 'back') {
    const previous = state.history.at(-1);
    return previous === undefined || state.step === 0
      ? { state, result: 'ignored' }
      : { state: previous, result: 'advanced' };
  }
  const step = WIZARD_STEPS[state.step];
  if (step === undefined) return { state, result: 'ignored' };
  const pairedAxis = step.type === 'axis' ? (state.axisCaptures[step.axisGroup]?.index ?? -1) : -1;
  const verdict = stepVerdict(
    step.type,
    input.kind,
    state.profile !== null,
    pairedAxis,
    input.kind === 'axis' ? input.index : -1,
    state.step,
    WIZARD_STEPS.length,
  );
  if (verdict === 'ignore') return { state, result: 'ignored' };
  if (verdict === 'wrongStick') {
    return {
      state,
      result: 'wrong-stick',
      pairName: step.type === 'axis' && step.axisGroup === 'stickX' ? 'LEFT' : 'UP',
    };
  }
  return taken(state, verdict, changesFor(state, step, input));
}

export function finishedProfile(state: WizardState): WizardPadProfile | null {
  if (state.profile === null) return null;
  const capturedEntries: [string, StickAxis][] = [];
  for (const [group, capture] of Object.entries(state.axisCaptures)) {
    if (capture && capture.posBit !== undefined && capture.negBit !== undefined) {
      capturedEntries.push([group, { index: capture.index, bits: [capture.posBit, capture.negBit] }]);
    }
  }
  return { ...state.profile, axes: { ...state.profile.axes, ...Object.fromEntries(capturedEntries) } };
}

export function wizardPrompt(state: WizardState): WizardPrompt {
  return {
    prompt: `${WIZARD_STEPS[state.step]?.prompt ?? ''} (gamepad or key)`,
    progress: `(${state.step + 1}/${WIZARD_STEPS.length})`,
    canGoBack: state.step > 0,
  };
}

export function loadSavedWizardKeyMap(storage: Pick<GamepadStorageLike, 'getItem'>): WizardKeyMap | null {
  try {
    const raw = storage.getItem(KEYBOARD_MAP_KEY);
    if (!raw) return null;
    // SAFETY: parsed JSON object is validated entry-by-entry for integer keyCode/bit values below.
    const parsed = JSON.parse(raw) as Record<string, number> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entries: [number, number][] = [];
    for (const [k, v] of Object.entries(parsed)) {
      const code = parseInt(k, 10);
      if (Number.isInteger(code) && typeof v === 'number' && Number.isInteger(v)) {
        entries.push([code, v]);
      }
    }
    return entries.length > 0 ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}
