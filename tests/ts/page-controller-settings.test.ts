import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeGamepadProfile, type GamepadProfile } from '../../web/src/gamepad-profile.ts';
import { createGamepadManager } from '../../web/src/page/gamepad-manager.ts';
import type { WirePayload } from '../../web/src/wire.ts';
import {
  capturedInput,
  cStickAxes,
  deadzoneRingRadius,
  deadzoneText,
  gamepadBindingName,
  hundredthsFromSlider,
  keyMapWithKey,
  N64_BUTTONS,
  percentText,
  profileAfterCapture,
  rangeFromSlider,
  rangeRingRadius,
  resetStorageKeys,
  savedKeyboardMap,
  sliderHundredths,
} from '../../web/src/page/controller-settings/logic.ts';
import { C_STICK_SVG, LEFT_STICK_SVG, PANEL_CSS } from '../../web/src/page/controller-settings/markup.ts';
import {
  type ControllerSettingsHost,
  type ControllerSettingsPanel,
  startControllerSettings,
} from '../../web/src/page/controller-settings/panel.ts';
import { DEFAULT_KEY_MAP, WIZARD_STEPS } from '../../web/src/play/remap-wizard.ts';
import { DEFAULT_N64_KEYMAP } from '../../web/src/page/shared.ts';

// ── a fake page ──────────────────────────────────────────────────────────────

type FakeStyle = { [property: string]: string };
/** What a cell remembers while it listens. */
type FakeDataset = { prevText?: string };
type FakeEvent = { readonly target: FakeElement };
type FakeChild = FakeElement | FakeText;

class FakeText {
  nodeValue: string;
  constructor(text: string) {
    this.nodeValue = text;
  }
}

/** A ring or dot of a stick drawing: found by class, and only its attributes are written. */
class FakePart {
  readonly attributes = new Map<string, string>();
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
}

class FakeElement {
  readonly tag: string;
  className = '';
  value?: string;
  checked?: boolean;
  readonly style: FakeStyle = {};
  readonly dataset: FakeDataset = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, ((event: FakeEvent) => void)[]>();
  readonly parts = new Map<string, FakePart>();
  children: FakeChild[] = [];
  parent: FakeElement | null = null;
  markup = '';
  readonly classList = {
    add: (name: string): void => {
      if (!this.classNames().includes(name)) this.className = [...this.classNames(), name].join(' ');
    },
    remove: (name: string): void => {
      this.className = this.classNames()
        .filter((n) => n !== name)
        .join(' ');
    },
  };

  constructor(tag: string) {
    this.tag = tag;
  }

  classNames(): string[] {
    return this.className.split(' ').filter((n) => n !== '');
  }

  get textContent(): string | null {
    return this.children.map((c) => (c instanceof FakeText ? c.nodeValue : c.textContent)).join('');
  }

  set textContent(text: string | null) {
    this.children = text ? [new FakeText(text)] : [];
  }

  get innerHTML(): string {
    return this.markup;
  }

  set innerHTML(markup: string) {
    this.markup = markup;
    this.children = [];
    this.parts.clear();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'value') this.value = value;
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  appendChild(child: FakeChild): void {
    if (child instanceof FakeElement) {
      child.remove();
      child.parent = this;
    }
    this.children.push(child);
  }

  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  /** A part of the drawing set as innerHTML, when the markup has an element of that class. */
  querySelector(selector: string): FakePart | null {
    if (!this.markup.includes(`class="${selector.slice(1)}"`)) return null;
    const part = this.parts.get(selector) ?? new FakePart();
    this.parts.set(selector, part);
    return part;
  }

  fire(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ target: this });
  }

  /** Every element under this one, in document order. */
  descendants(): FakeElement[] {
    return this.children.flatMap((c) => (c instanceof FakeElement ? [c, ...c.descendants()] : []));
  }
}

/** Everything about an element a player or a test could see. */
type Shot =
  | string
  | {
      readonly tag: string;
      readonly className: string;
      readonly attributes: readonly (readonly [string, string])[];
      readonly style: FakeStyle;
      readonly prevText: string | null;
      readonly value: string | null;
      readonly checked: boolean | null;
      readonly markup: string;
      readonly parts: readonly (readonly [string, readonly (readonly [string, string])[]])[];
      readonly listens: readonly string[];
      readonly children: readonly Shot[];
    };

const shot = (node: FakeChild): Shot =>
  node instanceof FakeText
    ? node.nodeValue
    : {
        tag: node.tag,
        className: node.className,
        attributes: [...node.attributes],
        style: { ...node.style },
        prevText: node.dataset.prevText ?? null,
        value: node.value ?? null,
        checked: node.checked ?? null,
        markup: node.markup,
        parts: [...node.parts].map(([selector, part]) => [selector, [...part.attributes]]),
        listens: [...node.listeners.keys()],
        children: node.children.map(shot),
      };

type KeyPress = {
  readonly key: string;
  readonly keyCode: number;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
};
type KeyListener = (event: KeyPress) => void;

type FakePad = { axes: number[]; buttons: { pressed: boolean }[] };
type ActivePad = { readonly id: string; readonly profileName: string; profile: GamepadProfile };
type Settings = {
  range: number;
  sensitivity: number;
  deadzones: { lx: number; ly: number; cx: number; cy: number };
};

interface PageOptions {
  readonly saved?: readonly (readonly [string, string])[];
  readonly active?: ActivePad | null;
  readonly slot?: number | null;
  readonly romHash?: string | null;
  readonly ownToast?: boolean;
  readonly switch2?: boolean;
  readonly storageBlocked?: boolean;
}

/** A page with a pad, storage, the other scripts' globals, and queues the test runs by hand. */
const page = (options: PageOptions = {}) => {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const stored = new Map<string, string>(options.saved ?? []);
  /** What the panel asked the other scripts to do, in order. */
  const calls: string[] = [];
  const frames = new Map<number, () => void>();
  let nextFrame = 1;
  const timers: (() => void)[] = [];
  const timerDelays: number[] = [];
  const keyListeners: KeyListener[] = [];
  const padListeners: (() => void)[] = [];
  const pads: (FakePad | null)[] = [];
  const settings: Settings = { range: 66, sensitivity: 1, deadzones: { lx: 0.15, ly: 0.15, cx: 0.15, cy: 0.15 } };
  const padSlot = options.slot ?? 0;
  const state = {
    active: options.active === undefined ? null : options.active && structuredClone(options.active),
    assigned: options.active ? 0 : null,
    confirmAnswer: true,
  };
  const blocked = (): never => {
    throw new Error('blocked');
  };

  const localStorage = {
    getItem: (key: string): string | null => (options.storageBlocked ? blocked() : (stored.get(key) ?? null)),
    setItem: (key: string, value: string): void => {
      if (options.storageBlocked) blocked();
      stored.set(key, String(value));
    },
    removeItem: (key: string): void => {
      if (options.storageBlocked) blocked();
      stored.delete(key);
    },
  };

  const GamepadManager = {
    getAssignments: () => (state.assigned === null ? {} : { [padSlot]: { gamepadIndex: state.assigned } }),
    getActiveProfile: (slot: number) => (slot === padSlot ? state.active : null),
    saveGamepadProfile: (gamepadId: string, profile: GamepadProfile): void => {
      const text = JSON.stringify(profile);
      calls.push(`save ${gamepadId} ${text}`);
      // As the gamepad manager does: what was saved is read back and decoded.
      const decoded = decodeGamepadProfile(JSON.parse(text));
      if (state.active && state.active.id === gamepadId && decoded) state.active.profile = decoded;
    },
    clearGamepadProfile: (gamepadId: string): void => {
      calls.push(`clear ${gamepadId}`);
    },
    getCurrentSettings: () => settings,
    setSetting: (key: string, value: number, scope: 'game' | 'global'): void => {
      calls.push(`set ${key} ${String(value)} ${scope}`);
      if (key === 'kn-analog-range') settings.range = value;
      if (key === 'kn-analog-sensitivity') settings.sensitivity = value;
      if (key === 'kn-deadzone-lx') settings.deadzones.lx = value;
      if (key === 'kn-deadzone-cx') settings.deadzones.cx = value;
    },
    axisTransform: (_profile: GamepadProfile, name: string) => (raw: number, center: number) =>
      (raw - center) * (name === 'ly' ? -1 : 1),
    axisCenter: (gamepadIndex: number, axisIndex: number): number => (gamepadIndex + axisIndex) / 100,
    displayName: (id: string): string => `Pad ${id}`,
  };

  const APISandbox = {
    nativeRAF: (callback: () => void): number => {
      frames.set(nextFrame, callback);
      return nextFrame++;
    },
    nativeCancelRAF: (id: number): void => {
      frames.delete(id);
    },
    nativeGetGamepads: () => pads,
  };

  const document = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_namespace: string, name: string) => new FakeElement(name),
    createTextNode: (text: string) => new FakeText(text),
    addEventListener: (_type: 'keydown', listener: KeyListener, _capture: boolean): void => {
      keyListeners.push(listener);
    },
    removeEventListener: (_type: 'keydown', listener: KeyListener, _capture: boolean): void => {
      const at = keyListeners.indexOf(listener);
      if (at >= 0) keyListeners.splice(at, 1);
    },
  };

  const host: ControllerSettingsHost & { ControllerSettings?: ControllerSettingsPanel } = {
    document,
    localStorage,
    addEventListener: (_type: 'gamepadconnected' | 'gamepaddisconnected', listener: () => void): void => {
      padListeners.push(listener);
    },
    setTimeout: (callback: () => void, ms: number): void => {
      timers.push(callback);
      timerDelays.push(ms);
    },
    confirm: (message: string): boolean => {
      calls.push(`confirm ${message}`);
      return state.confirmAnswer;
    },
    GamepadManager,
    APISandbox,
    KNShared: {
      refreshKeyMap: () => calls.push('refreshKeyMap'),
      DEFAULT_N64_KEYMAP: { 67: 0, 88: 1, 13: 3, 86: 3, 38: 4, 40: 5, 68: 16, 65: 17, 74: 20, 73: 23 },
    },
    KNState: { remapActive: false, romHash: options.romHash ?? null, slot: options.slot ?? 0 },
    NetplayRollback: { refreshKeyMap: () => calls.push('refreshKeyMap') },
    _startIngameRemap: () => calls.push('startIngameRemap'),
    showToast: options.ownToast ? undefined : (message: string) => calls.push(`toast ${message}`),
    Switch2USB: options.switch2 ? { isSupported: () => true } : undefined,
  };

  return {
    host,
    head,
    body,
    stored,
    calls,
    frames,
    timers,
    timerDelays,
    keyListeners,
    padListeners,
    pads,
    state,
    settings,
  };
};

type Page = ReturnType<typeof page>;

/** As web/static/controller-settings.js starts it. */
const startNew = (fake: Page): ControllerSettingsPanel => {
  fake.host.ControllerSettings = startControllerSettings(fake.host);
  return fake.host.ControllerSettings;
};

// ── what a player can do ─────────────────────────────────────────────────────

const withClass = (fake: Page, name: string): FakeElement[] =>
  fake.body.descendants().filter((e) => e.classNames().includes(name));
const withTag = (fake: Page, tag: string): FakeElement[] => fake.body.descendants().filter((e) => e.tag === tag);

type Step =
  | { readonly kind: 'open' | 'close' | 'toggle' | 'refreshGrid' | 'quickSetup' }
  | { readonly kind: 'frame' | 'timers' | 'perGame' | 'done' | 'backdrop' }
  | { readonly kind: 'cell'; readonly index: number }
  | { readonly kind: 'button'; readonly text: string }
  | { readonly kind: 'key'; readonly key: string; readonly keyCode: number }
  | { readonly kind: 'slider'; readonly index: number; readonly value: string }
  | { readonly kind: 'pads'; readonly pads: readonly (FakePad | null)[] }
  | { readonly kind: 'reset'; readonly confirm: boolean }
  | { readonly kind: 'padChange'; readonly active: ActivePad | null }
  | { readonly kind: 'romHash'; readonly hash: string | null };

/** Do one thing on a page. Returns what the step itself reported, for the two pages to agree on. */
const apply = (fake: Page, panel: ControllerSettingsPanel, step: Step): string => {
  switch (step.kind) {
    case 'open':
      panel.open();
      return '';
    case 'close':
      panel.close();
      return '';
    case 'toggle':
      panel.toggle();
      return '';
    case 'refreshGrid':
      panel._refreshGrid();
      return '';
    case 'quickSetup':
      panel.startQuickSetup();
      return '';
    case 'frame':
      // One animation frame: every callback asked for before it runs once.
      for (const [id, callback] of Array.from(fake.frames)) {
        if (!fake.frames.delete(id)) continue;
        callback();
      }
      return '';
    case 'timers':
      for (const callback of fake.timers.splice(0)) callback();
      return '';
    case 'perGame': {
      const checkbox = withTag(fake, 'input').find((e) => e.attributes.get('type') === 'checkbox');
      if (checkbox) checkbox.checked = !checkbox.checked;
      return String(checkbox?.checked);
    }
    case 'done':
      withClass(fake, 'cs-quick-btn')
        .find((e) => e.textContent === 'Done')
        ?.fire('click');
      return '';
    case 'backdrop':
      for (const e of fake.body.descendants()) if (e.attributes.get('id') === 'cs-backdrop') e.fire('click');
      return '';
    case 'cell':
      withClass(fake, 'cs-map-bind')[step.index]?.fire('click');
      return '';
    case 'button':
      withTag(fake, 'button')
        .find((e) => e.textContent === step.text)
        ?.fire('click');
      return '';
    case 'key': {
      let prevented = 0;
      let stopped = 0;
      const event = {
        key: step.key,
        keyCode: step.keyCode,
        preventDefault: () => prevented++,
        stopPropagation: () => stopped++,
      };
      // A listener removed by an earlier one does not hear the event.
      for (const listener of Array.from(fake.keyListeners)) if (fake.keyListeners.includes(listener)) listener(event);
      return `${prevented} ${stopped}`;
    }
    case 'slider': {
      const slider = withTag(fake, 'input').filter((e) => e.attributes.get('type') === 'range')[step.index];
      if (slider) {
        slider.value = step.value;
        slider.fire('input');
      }
      return '';
    }
    case 'pads':
      fake.pads.splice(0, fake.pads.length, ...structuredClone(step.pads));
      return '';
    case 'reset':
      fake.state.confirmAnswer = step.confirm;
      withClass(fake, 'cs-footer-reset')[0]?.fire('click');
      return '';
    case 'padChange':
      fake.state.active = step.active && structuredClone(step.active);
      fake.state.assigned = step.active ? 0 : null;
      for (const listener of fake.padListeners) listener();
      return '';
    case 'romHash':
      if (fake.host.KNState) fake.host.KNState.romHash = step.hash;
      return '';
  }
};

// ── random inputs ────────────────────────────────────────────────────────────

/** A small seeded generator, so a failure names inputs that can be run again. */
const seeded = (seed: number) => {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (below: number): number => Math.floor(next() * below);
  const pick = <T>(items: readonly [T, ...T[]]): T => items[int(items.length)] ?? items[0];
  return { next, int, pick };
};
type Random = ReturnType<typeof seeded>;

const BITS = N64_BUTTONS.map((b) => b.bit);

const randomMask = (random: Random): number => {
  const roll = random.int(10);
  if (roll === 0) return 0;
  if (roll === 1) return (1 << (BITS[random.int(BITS.length)] ?? 0)) | (1 << (BITS[random.int(BITS.length)] ?? 0));
  return 1 << (BITS[random.int(BITS.length)] ?? 0);
};

/** The `bits` of a stick in a stored profile: missing, null, or a list of any length. */
type StickBits = { bits?: number[] | null };

const randomBits = (random: Random): StickBits => {
  const roll = random.int(8);
  if (roll === 0) return {};
  if (roll === 1) return { bits: null };
  if (roll === 2) return { bits: [] };
  if (roll === 3) return { bits: [16 + random.int(4)] };
  return { bits: [16 + random.int(4), 16 + random.int(4)] };
};

/** A profile as the gamepad manager hands one over: built in, or decoded from storage. */
const randomProfile = (random: Random): GamepadProfile => {
  const buttons = Object.fromEntries(
    Array.from({ length: random.int(12) }, () => [String(random.int(17)), randomMask(random)]),
  );
  const stick = () => ({ index: random.int(6), ...randomBits(random) });
  const sticks = [
    ...(random.int(4) > 0 ? [['stickX', stick()] as const] : []),
    ...(random.int(4) > 0 ? [['stickY', stick()] as const] : []),
  ];
  if (random.int(2) === 0) sticks.reverse();
  const axisButtons = Object.fromEntries(
    Array.from({ length: random.int(4) }, () => [
      String(random.int(6)),
      { pos: randomMask(random), neg: randomMask(random) },
    ]),
  );
  const fields: (readonly [string, WirePayload])[] = [];
  if (random.int(2) === 0) fields.push(['name', 'Custom']);
  fields.push(['buttons', buttons]);
  if (random.int(6) > 0) fields.push(['axes', random.int(8) === 0 ? null : Object.fromEntries(sticks)]);
  if (random.int(5) > 0) fields.push(['axisButtons', random.int(8) === 0 ? null : axisButtons]);
  if (random.int(3) === 0) fields.push(['axisRange', 0.8], ['axisCenter', 'auto']);
  if (random.int(2) === 0) fields.push(['deadzone', 0.15]);
  const candidate = Object.fromEntries(fields);
  const profile = decodeGamepadProfile(candidate);
  assert.ok(profile, `the generator made a profile the decoder refuses: ${JSON.stringify(candidate)}`);
  return profile;
};

const randomPad = (random: Random): FakePad => ({
  axes: Array.from({ length: random.int(7) }, () =>
    random.int(3) === 0 ? 0 : Math.round(random.next() * 200 - 100) / 100,
  ),
  buttons: Array.from({ length: random.int(18) }, () => ({ pressed: random.int(12) === 0 })),
});

const randomActive = (random: Random): ActivePad | null =>
  random.int(5) === 0
    ? null
    : {
        id: random.pick(['045e-0b13-Xbox Wireless Controller', 'x'.repeat(50), 'Raphnet']),
        profileName: random.pick(['Standard', 'Custom', 'Switch 2 Pro']),
        profile: randomProfile(random),
      };

/** Saved keyboard mappings used by keyboard-rebind tests. */
const _SAVED_KEY_MAPS = [
  null,
  '',
  'x',
  '{',
  '0',
  '5',
  '-1',
  'true',
  'false',
  'null',
  '""',
  '"abc"',
  '[]',
  '[3,4]',
  '[null,5,"x",[1],{"a":1}]',
  '{}',
  '{"65":0}',
  '{"65":0,"66":1,"13":3,"90":12,"74":20}',
  '{"65":"0","66":"1"}',
  '{"a":1}',
  '{"a":1,"b":2,"70":3}',
  '{"12abc":3,"-5":2,"1.9":4,"x":7}',
  '{"x":7,"-5":2,"12abc":3}',
  '{"__proto__":3}',
  '{"__proto__":{"65":3},"66":1}',
  '{"65":null,"66":{"x":1},"67":[1],"68":true,"69":1.5}',
  '{"65":0,"065":1}',
  '{"065":1,"65":0}',
  '{"NaN":1,"x":2}',
  '{" 7":1}',
  '{"1e3":2}',
  '{"0x10":1}',
  '{"65":0,"66":0}',
  '{"65":16,"66":16,"67":17}',
  '{"4294967296":1,"70":2}',
  '{"constructor":1,"toString":2}',
  '{"65":[16],"66":"16","67":16}',
  ' {"65":0} ',
  '{"65":0}x',
] as const;

const randomStep = (random: Random): Step => {
  const roll = random.int(30);
  if (roll < 3) return { kind: 'open' };
  if (roll < 4) return { kind: 'close' };
  if (roll < 5) return { kind: 'toggle' };
  if (roll < 9) return { kind: 'cell', index: random.int(N64_BUTTONS.length * 2 + 1) };
  if (roll < 12) {
    return random.int(6) === 0
      ? { kind: 'key', key: 'Escape', keyCode: 27 }
      : { kind: 'key', key: 'k', keyCode: random.pick([65, 66, 67, 13, 88, 90, 70, 71, 0, 255]) };
  }
  if (roll < 16)
    return {
      kind: 'pads',
      pads: Array.from({ length: random.int(3) }, () => (random.int(4) === 0 ? null : randomPad(random))),
    };
  if (roll < 20) return { kind: 'frame' };
  if (roll < 22) {
    return {
      kind: 'slider',
      index: random.int(6),
      value: random.pick(['10', '66', '100', '50', '200', '0', '37', '', 'x', '12.7']),
    };
  }
  if (roll < 23) return { kind: 'perGame' };
  if (roll < 24) return { kind: 'reset', confirm: random.int(3) > 0 };
  if (roll < 25) return { kind: random.pick(['done', 'backdrop', 'refreshGrid', 'quickSetup']) };
  if (roll < 26) return { kind: 'button', text: random.pick(['×', 'Quick Setup ▸']) };
  if (roll < 28) return { kind: 'padChange', active: randomActive(random) };
  if (roll < 29) return { kind: 'timers' };
  return { kind: 'romHash', hash: random.pick([null, 'abc123', '']) };
};

// ── the panel as a whole ─────────────────────────────────────────────────────

test('seeded sessions preserve unrelated storage and exercise every panel action cleanly', () => {
  const seen = new Map<string, number>();
  for (let seed = 1; seed <= 40; seed++) {
    const random = seeded(seed);
    const fake = page({
      saved: [
        ['unrelated', 'kept'],
        ...(random.int(2) === 0 ? [['kn-gamepad:abc123:kn-analog-range', '80'] as const] : []),
      ],
      active: randomActive(random),
      romHash: random.pick([null, 'abc123']),
      switch2: random.int(3) === 0,
    });
    const panel = startNew(fake);
    for (let i = 0; i < 40; i++) apply(fake, panel, randomStep(random));
    // Unrelated keys in localStorage are never clobbered by panel actions or Reset.
    assert.equal(fake.stored.get('unrelated'), 'kept');
    const savedKeys = fake.stored.get('keyboard-mapping');
    if (savedKeys !== undefined) assert.ok(savedKeyboardMap(savedKeys) !== null);
    for (const call of fake.calls) {
      const kind = call.split(' ')[0] ?? '';
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
    }
  }
  for (const kind of ['save', 'set', 'clear', 'confirm', 'refreshKeyMap', 'toast', 'startIngameRemap']) {
    assert.ok((seen.get(kind) ?? 0) >= 1, `expected at least one "${kind}" call across seeded sessions`);
  }
});

test('panel markup renders CSS, SVGs, mapping cells, pad status, Switch 2 hint, and per-game checkbox', () => {
  const noPad = page({ romHash: 'abc123', saved: [['kn-gamepad:abc123:kn-analog-range', '80']], switch2: true });
  startNew(noPad).open();
  assert.equal(noPad.head.children.length, 1);
  assert.equal(noPad.head.descendants()[0]?.textContent, PANEL_CSS);
  const ids = noPad.body.descendants().flatMap((e) => e.attributes.get('id') ?? []);
  assert.deepEqual(ids, ['cs-backdrop', 'controller-settings']);
  assert.deepEqual(
    withTag(noPad, 'svg').map((e) => e.markup),
    [LEFT_STICK_SVG, C_STICK_SVG],
  );
  assert.equal(withClass(noPad, 'cs-map-bind').length, N64_BUTTONS.length * 2);
  const allText = noPad.body
    .descendants()
    .map((e) => e.textContent)
    .join(' ');
  assert.match(allText, /No controller detected/);
  assert.match(allText, /Switch 2 Pro/);
  const perGame = withTag(noPad, 'input').find((el) => el.attributes.get('type') === 'checkbox');
  assert.equal(perGame?.checked, true);

  const withPad = page({
    active: {
      id: 'Xbox Wireless Controller',
      profileName: 'Standard',
      profile: { buttons: { 0: 1 << 0, 1: 1 << 1 } },
    },
  });
  startNew(withPad).open();
  const padText = withPad.body
    .descendants()
    .map((e) => e.textContent)
    .join(' ');
  assert.match(padText, /Pad Xbox Wireless Controller \(Standard\)/);
  assert.equal(withClass(withPad, 'cs-map-bind')[0]?.textContent, 'Btn 0');
  assert.equal(withClass(withPad, 'cs-map-bind')[2]?.textContent, 'Btn 1');
});

test('a guest rebinds the pad assigned to their seat', () => {
  const active = { id: 'guest pad', profileName: 'Standard', profile: { buttons: {} } };
  const fake = page({ slot: 2, active });
  fake.state.assigned = 1;
  const panel = startNew(fake);
  apply(fake, panel, {
    kind: 'pads',
    pads: [
      { axes: [], buttons: [{ pressed: true }] },
      { axes: [], buttons: [{ pressed: false }, { pressed: true }] },
    ],
  });
  apply(fake, panel, { kind: 'open' });
  apply(fake, panel, { kind: 'cell', index: 0 });
  apply(fake, panel, { kind: 'frame' });
  assert.ok(fake.calls.some((call) => call.startsWith('save guest pad ')));
  assert.equal(fake.state.active?.profile.buttons[1], 1);
});

test('pad rebinding saves profileAfterCapture and updates the mapping grid cell', () => {
  let saves = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const random = seeded(seed + 10_000);
    const active = { id: 'pad', profileName: 'Standard', profile: randomProfile(random) };
    const row = random.int(N64_BUTTONS.length);
    const held = randomPad(random);
    const pushed = randomPad(random);
    if (random.int(2) === 0) pushed.buttons = pushed.buttons.map(() => ({ pressed: false }));
    const steps: Step[] = [
      { kind: 'pads', pads: [held] },
      { kind: 'open' },
      { kind: 'cell', index: row * 2 },
      { kind: 'frame' },
      { kind: 'pads', pads: random.int(5) === 0 ? [null, pushed] : [pushed] },
      { kind: 'frame' },
      { kind: 'frame' },
    ];
    const bit = N64_BUTTONS[row]?.bit ?? 0;
    const captured = capturedInput(bit, pushed.buttons, pushed.axes, held.axes);
    const check = page({ active });
    const panel = startNew(check);
    for (const step of steps) apply(check, panel, step);
    const saved = check.calls.filter((call) => call.startsWith('save '));
    const firstFrame = capturedInput(bit, held.buttons, held.axes, held.axes);
    if (firstFrame === null) {
      assert.deepEqual(
        saved,
        captured ? [`save pad ${JSON.stringify(profileAfterCapture(active.profile, bit, captured))}`] : [],
      );
      if (captured) {
        const expectedLabel = gamepadBindingName(bit, profileAfterCapture(active.profile, bit, captured));
        assert.equal(withClass(check, 'cs-map-bind')[row * 2]?.textContent, expectedLabel);
      }
    }
    saves += saved.length;
  }
  assert.ok(saves >= 15, `only ${saves} of the runs saved a profile`);
});

test('keyboard rebinding persists keyMapWithKey to storage, refreshes the engine, and updates the grid', () => {
  for (const saved of [null, '{}', 'not-json', '{"65":0,"66":1}']) {
    const fake = page({ saved: saved === null ? [] : [['keyboard-mapping', saved]] });
    const panel = startNew(fake);
    apply(fake, panel, { kind: 'open' });
    // Rebind row 0 (A, bit 0) to key 70 ('F')
    apply(fake, panel, { kind: 'cell', index: 1 });
    apply(fake, panel, { kind: 'key', key: 'f', keyCode: 70 });

    const persisted = fake.stored.get('keyboard-mapping');
    assert.ok(persisted !== undefined, `expected persisted map for initial=${saved}`);
    const parsed = JSON.parse(persisted);
    assert.equal(parsed['70'], 0);
    assert.ok(fake.calls.includes('refreshKeyMap'));
    assert.equal(withClass(fake, 'cs-map-bind')[1]?.textContent, 'F');
  }
});

test('M16: with storage blocked the panel opens, rebinds, and resets without throwing', () => {
  const blocked = page({ storageBlocked: true, romHash: 'abc123' });
  const panel = startNew(blocked);
  assert.doesNotThrow(() => {
    apply(blocked, panel, { kind: 'open' });
    apply(blocked, panel, { kind: 'frame' });
    apply(blocked, panel, { kind: 'cell', index: 1 });
    apply(blocked, panel, { kind: 'key', key: 'f', keyCode: 70 });
    apply(blocked, panel, { kind: 'reset', confirm: true });
    apply(blocked, panel, { kind: 'close' });
  });
  const perGame = withTag(blocked, 'input').find((el) => el.attributes.get('type') === 'checkbox');
  assert.equal(perGame?.checked ?? false, false);
});

test('C4: Controller Settings uses KNState.slot for guest players (P2–P4)', () => {
  for (const guestSlot of [1, 2, 3]) {
    const fake = page({
      slot: guestSlot,
      active: {
        id: `guest-pad-${guestSlot}`,
        profileName: 'Standard',
        profile: {
          buttons: { 2: 1 << 0 },
          axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [18, 19] } },
        },
      },
    });
    const panel = startNew(fake);
    apply(fake, panel, {
      kind: 'pads',
      pads: [
        {
          axes: [0.5, -0.25, 0, 0],
          buttons: [{ pressed: false }, { pressed: false }, { pressed: false }, { pressed: false }],
        },
      ],
    });
    apply(fake, panel, { kind: 'open' });

    // Header shows the guest's controller, not "No controller detected".
    const text = fake.body
      .descendants()
      .map((e) => e.textContent)
      .join(' ');
    assert.match(text, new RegExp(`Pad guest-pad-${guestSlot} \\(Standard\\)`));
    assert.doesNotMatch(text, /No controller detected/);

    // Mapping grid shows the guest's button 2 -> A binding.
    assert.equal(withClass(fake, 'cs-map-bind')[0]?.textContent, 'Btn 2');

    // Live stick preview reads the guest's pad and hides the no-gamepad banner.
    apply(fake, panel, { kind: 'frame' });
    const noGamepad = withClass(fake, 'cs-no-gamepad')[0];
    assert.equal(noGamepad?.style['display'], 'none');

    // Pad rebind saves to the guest's active profile.
    apply(fake, panel, { kind: 'cell', index: 0 });
    apply(fake, panel, {
      kind: 'pads',
      pads: [
        {
          axes: [0, 0, 0, 0],
          buttons: [{ pressed: false }, { pressed: false }, { pressed: false }, { pressed: true }],
        },
      ],
    });
    apply(fake, panel, { kind: 'frame' });
    assert.ok(fake.calls.some((c) => c.startsWith(`save guest-pad-${guestSlot} `)));
    assert.equal(withClass(fake, 'cs-map-bind')[0]?.textContent, 'Btn 3');

    // Reset clears the guest's profile.
    apply(fake, panel, { kind: 'reset', confirm: true });
    assert.ok(fake.calls.includes(`clear guest-pad-${guestSlot}`));
  }
});

test('C4: GamepadManager.start migrates pre-connected gamepad when guest slot changes from 0 to P2–P4', () => {
  const pad = {
    id: 'Xbox Wireless Controller',
    mapping: 'standard',
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 0 })),
    axes: [0, 0, 0, 0],
  };
  let listener: (() => void) | null = null;
  const gm = createGamepadManager({
    getGamepads: () => [pad],
    state: () => undefined,
    now: () => 1000,
    setItem: () => {},
    listen: (cb) => {
      listener = cb;
    },
    unlisten: () => {
      listener = null;
    },
    every: () => () => {},
    warn: () => {},
  });

  // Initial DOMContentLoaded start before users-updated assigns a guest slot:
  gm.start({ playerSlot: 0 });
  assert.ok(gm.hasGamepad(0));
  assert.ok(gm.readGamepad(0) !== null);
  assert.equal(gm.readGamepad(2), null);

  // Guest receives slot 2 from users-updated -> start({ playerSlot: 2 }):
  gm.start({ playerSlot: 2 });
  assert.equal(gm.hasGamepad(0), false);
  assert.equal(gm.hasGamepad(2), true);
  const input = gm.readGamepad(2);
  assert.ok(input !== null, 'pre-connected gamepad must produce input on guest slot 2');
  assert.ok((input.buttons & 1) !== 0, 'A button press must be read on guest slot 2');
  assert.equal(gm.getActiveProfile(2)?.id, 'Xbox Wireless Controller');
  assert.ok(listener !== null);
  gm.stop();
});

test('without play.js’s toast, Done shows the panel’s own for 1.5 s and removes it 0.3 s after it fades', () => {
  const newPage = page({ ownToast: true });
  const newPanel = startNew(newPage);
  for (const step of [{ kind: 'open' }, { kind: 'done' }] satisfies Step[]) {
    apply(newPage, newPanel, step);
  }
  const toasts = (fake: Page) =>
    fake.body.children.map(shot).filter((s) => typeof s !== 'string' && s.style['zIndex'] === '200');
  assert.equal(toasts(newPage).length, 1);
  assert.equal(newPage.timerDelays[0], 1500);
  // Fire the 1.5s fade-out timer
  newPage.timers.shift()?.();
  const faded = toasts(newPage)[0];
  assert.ok(faded && typeof faded !== 'string' && faded.style['opacity'] === '0');
  assert.equal(newPage.timerDelays[1], 300);
  // Fire the 0.3s removal timer
  newPage.timers.shift()?.();
  assert.equal(toasts(newPage).length, 0);
});

test('the panel exposes the expected public API', () => {
  const newPanel = startNew(page());
  assert.deepEqual(Object.keys(newPanel), ['open', 'close', 'toggle', 'startQuickSetup', '_refreshGrid']);
});

test('what counts as no saved mapping', () => {
  for (const saved of [null, '', 'x', '{', '0', '5', 'true', 'false', 'null', '""', '[]', '{}', '{"65":0}x']) {
    assert.equal(savedKeyboardMap(saved), null, `${saved}`);
  }
  assert.deepEqual(savedKeyboardMap('{"65":0,"12abc":3,"x":"y"}'), { 65: 0, 12: 3, NaN: 'y' });
  assert.deepEqual(savedKeyboardMap('"ab"'), { 0: 'a', 1: 'b' });
  assert.deepEqual(savedKeyboardMap('[7,null]'), { 0: 7, 1: null });
});

test('binding a key takes it from its old input and clears the input’s old keys', () => {
  assert.deepEqual(keyMapWithKey({ 65: 0, 66: 1 }, 70, 0), { 66: 1, 70: 0 });
  assert.deepEqual(keyMapWithKey({ 65: 0, 66: 1 }, 66, 0), { 66: 0 });
  assert.deepEqual(keyMapWithKey({ 65: 0, 66: 0, 67: 2 }, 67, 0), { 67: 0 });
  // A saved value that is not a number is not that input's key, and stays.
  assert.deepEqual(keyMapWithKey({ 65: '0', 66: 1 }, 70, 0), { 65: '0', 66: 1, 70: 0 });
});

test('a stick the profile lists as null is skipped', () => {
  const profile = decodeGamepadProfile({ buttons: {}, axes: { stickX: null, stickY: { index: 1, bits: [18, 19] } } });
  assert.ok(profile);
  assert.equal(gamepadBindingName(19, profile), 'Axis1-');
  assert.deepEqual(profileAfterCapture(profile, 19, { kind: 'button', index: 4 }), {
    buttons: { 4: 1 << 19 },
    axes: { stickX: null },
  });
});

test('what a pad reading binds', () => {
  const up = [{ pressed: false }, { pressed: false }];
  assert.deepEqual(capturedInput(0, [{ pressed: false }, { pressed: true }, { pressed: true }], [1], []), {
    kind: 'button',
    index: 1,
  });
  // An axis does not bind a plain button.
  assert.equal(capturedInput(0, up, [1, -1], []), null);
  assert.deepEqual(capturedInput(16, up, [0.2, -0.9], []), { kind: 'axis', index: 1, positive: false });
  assert.deepEqual(capturedInput(23, up, [0.51], []), { kind: 'axis', index: 0, positive: true });
  // Exactly half way, or held there from the start, is not a push.
  assert.equal(capturedInput(16, up, [0.5], []), null);
  assert.equal(capturedInput(16, up, [0.9], [0.7]), null);
  assert.equal(capturedInput(16, up, [-0.75], [-0.5]), null);
  assert.deepEqual(capturedInput(16, up, [0.9], [0.5]), { kind: 'axis', index: 0, positive: true });
  assert.deepEqual(capturedInput(16, up, [0.9, -0.9], [0.9]), { kind: 'axis', index: 1, positive: false });
});

test('a captured input changes only the bit it was bound to', () => {
  const standard = decodeGamepadProfile({
    name: 'Standard',
    buttons: { 0: 1, 1: 2, 9: 8 },
    axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [18, 19] } },
    axisButtons: { 2: { pos: 1 << 21, neg: 1 << 20 }, 3: { pos: 1 << 22, neg: 1 << 23 } },
    deadzone: 0.15,
  });
  assert.ok(standard);
  // A to button 5: button 0 no longer presses A.
  assert.deepEqual(profileAfterCapture(standard, 0, { kind: 'button', index: 5 }).buttons, { 1: 2, 5: 1, 9: 8 });
  // Stick Up to a button: the Y axis that drove it goes.
  assert.deepEqual(profileAfterCapture(standard, 19, { kind: 'button', index: 5 }).axes, {
    stickX: { index: 0, bits: [16, 17] },
  });
  // Stick Left to axis 4 pushed negative: X is read from axis 4, right keeps bit 16.
  assert.deepEqual(profileAfterCapture(standard, 17, { kind: 'axis', index: 4, positive: false }).axes, {
    stickX: { index: 4, bits: [16, 17] },
    stickY: { index: 1, bits: [18, 19] },
  });
  // Stick Up to axis 1 pushed positive: the pad's +Y is up.
  assert.deepEqual(profileAfterCapture(standard, 19, { kind: 'axis', index: 1, positive: true }).axes?.stickY, {
    index: 1,
    bits: [19, 19],
  });
  // C-Up to axis 5 pushed positive: axis 3 loses it.
  assert.deepEqual(profileAfterCapture(standard, 23, { kind: 'axis', index: 5, positive: true }).axisButtons, {
    2: { pos: 1 << 21, neg: 1 << 20 },
    3: { pos: 1 << 22, neg: 0 },
    5: { pos: 1 << 23, neg: 0 },
  });
  // C-Right to a button: axis 2 keeps only C-Left.
  assert.deepEqual(profileAfterCapture(standard, 21, { kind: 'button', index: 7 }).axisButtons, {
    2: { pos: 0, neg: 1 << 20 },
    3: { pos: 1 << 22, neg: 1 << 23 },
  });
  // What was not touched is carried over.
  const after = profileAfterCapture(standard, 0, { kind: 'button', index: 5 });
  assert.equal(after.name, 'Standard');
  assert.equal(after.deadzone, 0.15);
});

test('slider positions are read, and settings shown, as the old script did', () => {
  // The old script's expressions, from its three onInput handlers and buildDzSlider.
  for (const position of ['10', '66', '100', '50', '200', '0', '37', '5', '', 'x', '12.7', ' 40', '-3', '1e2']) {
    assert.equal(rangeFromSlider(position), parseInt(position, 10));
    assert.equal(hundredthsFromSlider(position), parseInt(position, 10) / 100);
  }
  for (let hundredths = 0; hundredths <= 200; hundredths++) {
    const value = hundredths / 100;
    assert.equal(sliderHundredths(value), String(Math.round(value * 100)));
    assert.equal(hundredthsFromSlider(sliderHundredths(value)), value);
    assert.equal(deadzoneText(value), value.toFixed(2));
  }
});

test('the preview’s rings and percentages', () => {
  assert.equal(deadzoneRingRadius(56, 0.15), 8);
  assert.equal(deadzoneRingRadius(56, 0), 2);
  assert.equal(deadzoneRingRadius(36, 0.15), 5);
  assert.equal(rangeRingRadius(66), 37);
  assert.equal(rangeRingRadius(100), 56);
  assert.equal(percentText(0), '   0%');
  assert.equal(percentText(1), ' 100%');
  assert.equal(percentText(-1), '-100%');
  assert.equal(percentText(-0.5), '-50%');
  assert.equal(percentText(0.074), '   7%');
});

test('the C stick is read from the axes the profile names, or 2 and 3', () => {
  assert.deepEqual(cStickAxes(undefined), { cx: 2, cy: 3 });
  assert.deepEqual(cStickAxes(null), { cx: 2, cy: 3 });
  assert.deepEqual(cStickAxes({ 3: { pos: 1 << 21, neg: 1 << 20 }, 5: { pos: 1 << 23, neg: 1 << 22 } }), {
    cx: 3,
    cy: 5,
  });
  assert.deepEqual(cStickAxes({ 4: { pos: 1 << 20, neg: 0 } }), { cx: 4, cy: 3 });
  assert.deepEqual(cStickAxes({ 0: { pos: 0, neg: 1 << 22 }, 1: { pos: 1 << 22, neg: 0 } }), { cx: 2, cy: 1 });
});

test('Reset removes the analog settings, their per-game twins and the keyboard mapping, in order', () => {
  assert.deepEqual(resetStorageKeys(null), [
    'kn-analog-range',
    'kn-analog-sensitivity',
    'kn-deadzone-lx',
    'kn-deadzone-ly',
    'kn-deadzone-cx',
    'kn-deadzone-cy',
    'keyboard-mapping',
  ]);
  assert.deepEqual(resetStorageKeys('').length, 7);
  assert.deepEqual(resetStorageKeys('h').slice(0, 4), [
    'kn-analog-range',
    'kn-gamepad:h:kn-analog-range',
    'kn-analog-sensitivity',
    'kn-gamepad:h:kn-analog-sensitivity',
  ]);
  assert.equal(resetStorageKeys('h').length, 13);
});

// ── against the typed modules that already existed ───────────────────────────

test('the grid lists the remap wizard’s inputs, bit for bit and in its order', () => {
  assert.deepEqual(
    N64_BUTTONS.map((b) => b.bit),
    WIZARD_STEPS.map((s) => s.bit),
  );
});

test('the engine’s default keys are the wizard’s plus Enter for Start', () => {
  // The panel takes its defaults from the engine's table (web/src/page/shared.ts),
  // not from the wizard's: they differ by one key, and this pins which.
  const engine = Object.fromEntries(Object.entries(DEFAULT_N64_KEYMAP));
  assert.deepEqual(engine, { ...DEFAULT_KEY_MAP, 13: 3 });
});

test('a real window satisfies the host the panel asks for', () => {
  const accepts = (host: ControllerSettingsHost): ControllerSettingsHost => host;
  const check = (win: Window): ControllerSettingsHost => accepts(win);
  assert.equal(typeof check, 'function');
});

test('M19: remapActive stays true after completing a rebind while the panel stays open, and clears on close', () => {
  const fake = page();
  const panel = startNew(fake);
  apply(fake, panel, { kind: 'open' });
  assert.equal(fake.host.KNState?.remapActive, true);

  // Start and complete a keyboard rebind (index 1 is the first keyboard bind cell).
  apply(fake, panel, { kind: 'cell', index: 1 });
  assert.ok(withClass(fake, 'cs-map-bind')[1]?.classNames().includes('listening'));
  apply(fake, panel, { kind: 'key', key: 'k', keyCode: 75 });

  // Panel is still open, so remapActive must remain true to suppress in-game inputs.
  const panelEl = fake.body.descendants().find((e) => e.attributes.get('id') === 'controller-settings');
  assert.ok(panelEl?.classNames().includes('open'));
  assert.equal(withClass(fake, 'cs-map-bind')[1]?.classNames().includes('listening'), false);
  assert.equal(fake.host.KNState?.remapActive, true);

  // Closing the panel clears remapActive.
  apply(fake, panel, { kind: 'close' });
  assert.equal(panelEl?.classNames().includes('open'), false);
  assert.equal(fake.host.KNState?.remapActive, false);
});

test('M19: Escape during an active rebind cancels only the rebind and keeps the panel open; next Escape closes it', () => {
  const fake = page();
  const panel = startNew(fake);
  apply(fake, panel, { kind: 'open' });

  const panelEl = fake.body.descendants().find((e) => e.attributes.get('id') === 'controller-settings');
  const kbCell = withClass(fake, 'cs-map-bind')[1];
  assert.ok(kbCell);
  const originalText = kbCell.textContent;

  // Begin rebinding keyboard cell, then press Escape.
  apply(fake, panel, { kind: 'cell', index: 1 });
  assert.ok(kbCell.classNames().includes('listening'));
  apply(fake, panel, { kind: 'key', key: 'Escape', keyCode: 27 });

  // Rebind is cancelled, original label restored, panel stays open, remapActive stays true.
  assert.equal(kbCell.classNames().includes('listening'), false);
  assert.equal(kbCell.textContent, originalText);
  assert.equal(panelEl?.classNames().includes('open'), true);
  assert.equal(fake.host.KNState?.remapActive, true);

  // Pressing Escape again with no active rebind closes the panel.
  apply(fake, panel, { kind: 'key', key: 'Escape', keyCode: 27 });
  assert.equal(panelEl?.classNames().includes('open'), false);
  assert.equal(fake.host.KNState?.remapActive, false);
});
