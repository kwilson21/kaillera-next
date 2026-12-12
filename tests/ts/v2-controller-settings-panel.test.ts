import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGamepadManager, type GamepadStorageLike, type PadReading } from '../../web/input/gamepad-manager.ts';
import type { Switch2State } from '../../web/input/switch2-usb.ts';
import { gameSettingKey, savedKeyboardMap } from '../../web/ui/controller-settings/logic.ts';
import { KEYBOARD_MAP_KEY, RANGE_KEY } from '../../web/ui/controller-settings/model.ts';
import { mountControllerSettingsPanel } from '../../web/ui/controller-settings/panel.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SVG_NS = 'http://www.w3.org/2000/svg';

type FakeChild = FakeNode | { textContent: string };

class FakeNode {
  readonly tagName: string;
  readonly ns: string | null;
  id = '';
  className = '';
  value = '';
  disabled = false;
  checked = false;
  selected = false;
  hidden = false;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ((ev: Event) => void)[]>();
  readonly children: FakeChild[] = [];
  parentNode: FakeNode | null = null;
  private rawText: string | null = null;
  constructor(tag: string, ns: string | null = null) {
    this.tagName = tag.toUpperCase();
    this.ns = ns;
  }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => void (this.className = [...new Set([...tokens(), c])].join(' ')),
      remove: (c: string) =>
        void (this.className = tokens()
          .filter((x) => x !== c)
          .join(' ')),
      toggle: (c: string, force?: boolean) => {
        const next = force ?? !tokens().includes(c);
        if (next) this.classList.add(c);
        else this.classList.remove(c);
        return next;
      },
      contains: (c: string) => tokens().includes(c),
    };
  }
  get textContent(): string | null {
    return this.children.length === 0 ? this.rawText : this.children.map((c) => c.textContent ?? '').join('');
  }
  set textContent(v: string | null) {
    this.children.length = 0;
    this.rawText = v;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  addEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  appendChild(c: FakeChild) {
    if (c instanceof FakeNode) c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...nodes: FakeChild[]) {
    for (const n of nodes) this.appendChild(n);
  }
  replaceChildren() {
    for (const c of this.children) if (c instanceof FakeNode) c.parentNode = null;
    this.children.length = 0;
    this.rawText = null;
  }
  remove() {
    const idx = this.parentNode?.children.indexOf(this) ?? -1;
    if (idx >= 0) this.parentNode?.children.splice(idx, 1);
    this.parentNode = null;
  }
  fire(type: string) {
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn(new Event(type));
  }
  descendants(): FakeNode[] {
    const out: FakeNode[] = [];
    for (const c of this.children) if (c instanceof FakeNode) out.push(c, ...c.descendants());
    return out;
  }
}

function createFakeHostEnv() {
  const body = new FakeNode('body');
  const docKeyListeners = new Set<(ev: KeyboardEvent) => void>();
  // SAFETY: bare test-double populated with the exact Document methods consumed by panel.ts & viz.ts.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      createElement: (tag: string) => new FakeNode(tag),
      createElementNS: (ns: string, tag: string) => new FakeNode(tag, ns),
      createTextNode: (text: string) => ({ textContent: text }),
      addEventListener: (t: string, fn: (ev: KeyboardEvent) => void) =>
        void (t === 'keydown' && docKeyListeners.add(fn)),
      removeEventListener: (t: string, fn: (ev: KeyboardEvent) => void) =>
        void (t === 'keydown' && docKeyListeners.delete(fn)),
    }),
  );
  const emitKey = (key: string, keyCode: number, code = '') => {
    // SAFETY: bare test-double populated with KeyboardEvent fields read by panel.ts.
    const bareEv = Object.create(null) satisfies object as KeyboardEvent;
    const ev = Object.defineProperties(bareEv, {
      key: { value: key },
      keyCode: { value: keyCode },
      code: { value: code },
      preventDefault: { value: () => {} },
      stopPropagation: { value: () => {} },
    });
    for (const fn of Array.from(docKeyListeners)) fn(ev);
  };
  return { doc, body, emitKey, docKeyListeners };
}

function makeManager(pads: PadReading[], storage: GamepadStorageLike, romHash: string | null) {
  const gm = createGamepadManager({
    getGamepads: () => pads,
    storage,
    getRomHash: () => romHash,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm.start({ playerSlot: 0 });
  return gm;
}

const makeStorage = () => {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  };
};

test('panel open/close/Escape/rebind/sliders/per-game/reset/quick-setup work and respect remap guard', () => {
  const { doc, body, emitKey } = createFakeHostEnv();
  const { map, storage } = makeStorage();
  const pad1Buttons = Array.from({ length: 16 }, () => ({ pressed: false }));
  const gm = makeManager(
    [
      { id: 'XboxPad', mapping: 'standard', buttons: [{ pressed: false }], axes: [0, 0, 0, 0] },
      { id: 'SecondPad', mapping: 'standard', buttons: pad1Buttons, axes: [0, 0, 0, 0] },
    ],
    storage,
    'ROM42',
  );

  let rafId = 1;
  const rafQueue = new Map<number, () => void>();
  let confirmResult = false;
  let wizardActive = false;
  let startRemapCount = 0;
  const remapStates: boolean[] = [];
  const keyChanges: number[] = [];
  let s2State: Switch2State = { supported: true, status: 'Ready', connectVisible: true };
  const s2Subscribers = new Set<(s: Switch2State) => void>();
  let s2Connects = 0;

  const panel = mountControllerSettingsPanel({
    document: doc,
    gamepadManager: gm,
    storage,
    getRomHash: () => 'ROM42',
    onRemapActiveChange: (a) => remapStates.push(a),
    onKeyMapChanged: (km) => keyChanges.push(Object.keys(km).length),
    onStartRemap: () => void (startRemapCount += 1),
    isRemapWizardActive: () => wizardActive,
    confirm: () => confirmResult,
    requestAnimationFrame: (cb) => {
      const id = rafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => void rafQueue.delete(id),
    switch2: {
      isSupported: () => true,
      connect: async () => void (s2Connects += 1),
      getState: () => s2State,
      subscribe: (fn) => (s2Subscribers.add(fn), () => void s2Subscribers.delete(fn)),
    },
  });

  panel.open();
  assert.equal(panel.isOpen(), true);
  assert.equal(s2Subscribers.size, 1);

  const findModal = () =>
    body.children.find((c): c is FakeNode => c instanceof FakeNode && c.id === 'controller-settings');
  const modal = findModal();
  assert.ok(modal);
  assert.equal(modal.classList.contains('open'), true);
  assert.equal(modal.attrs.get('role'), 'dialog');
  assert.equal(modal.attrs.get('aria-modal'), 'true');
  assert.equal(modal.hidden, false);
  assert.ok(modal.descendants().some((n) => n.ns === SVG_NS && n.tagName === 'SVG'));

  const select = modal.descendants().find((n) => n.tagName === 'SELECT');
  assert.ok(select);
  select.value = '1';
  select.fire('change');
  assert.equal(gm.getAssignments()['0']?.gamepadIndex, 1);

  const m2 = findModal();
  assert.ok(m2);
  const s2Btn = m2.descendants().find((n) => n.textContent === 'Connect Switch 2 Pro');
  assert.ok(s2Btn);
  s2Btn.fire('click');
  assert.equal(s2Connects, 1);
  s2State = { supported: true, status: 'Connected!', connectVisible: false };
  for (const fn of s2Subscribers) fn(s2State);
  assert.equal(s2Btn.hidden, true);

  const kbABtn = m2.descendants().filter((n) => n.classList.contains('cs-map-bind'))[1];
  assert.ok(kbABtn);
  kbABtn.fire('click');
  emitKey('Unidentified', 0);
  assert.equal(kbABtn.classList.contains('listening'), true);
  emitKey('Escape', 27);
  assert.equal(panel.isOpen(), true);
  assert.equal(kbABtn.classList.contains('listening'), false);

  kbABtn.fire('click');
  emitKey('m', 77, 'KeyM');
  assert.equal(savedKeyboardMap(map.get(KEYBOARD_MAP_KEY) ?? null)?.['77'], 0);
  assert.ok(keyChanges.length >= 1);

  const padABtn = m2.descendants().filter((n) => n.classList.contains('cs-map-bind'))[0];
  assert.ok(padABtn);
  pad1Buttons[2] = { pressed: true };
  padABtn.fire('click');
  for (const [id, cb] of Array.from(rafQueue)) {
    rafQueue.delete(id);
    cb();
  }
  assert.equal(padABtn.classList.contains('listening'), true);
  pad1Buttons[2] = { pressed: false };
  pad1Buttons[5] = { pressed: true };
  for (const [id, cb] of Array.from(rafQueue)) {
    rafQueue.delete(id);
    cb();
  }
  pad1Buttons[5] = { pressed: false };
  assert.equal(gm.getActiveProfile(0)?.profile.buttons['5'], 1);

  const checkbox = m2.descendants().find((n) => n.attrs.get('type') === 'checkbox');
  const rangeInput = m2.descendants().find((n) => n.attrs.get('max') === '100');
  assert.ok(checkbox && rangeInput);
  checkbox.checked = true;
  rangeInput.value = '80';
  rangeInput.fire('input');
  assert.equal(map.get(gameSettingKey('ROM42', RANGE_KEY)), '80');
  const resetBtn = m2.descendants().find((n) => n.classList.contains('cs-footer-reset'));
  assert.ok(resetBtn);
  resetBtn.fire('click');
  assert.equal(map.get(gameSettingKey('ROM42', RANGE_KEY)), '80');
  confirmResult = true;
  resetBtn.fire('click');
  assert.equal(map.has(gameSettingKey('ROM42', RANGE_KEY)) || map.has(KEYBOARD_MAP_KEY), false);
  wizardActive = true;
  emitKey('Escape', 27);
  assert.equal(panel.isOpen(), true);
  wizardActive = false;
  emitKey('Escape', 27);
  assert.equal(panel.isOpen(), false);
  panel.toggle();
  assert.equal(panel.isOpen(), true);
  panel.startQuickSetup();
  assert.equal(panel.isOpen(), false);
  assert.equal(startRemapCount, 1);
  assert.ok(remapStates.includes(true) && remapStates.at(-1) === false);
  panel.dispose();
  gm.stop();
});

test('panel CSP fallback toast mounts .cs-toast and cleans timers/DOM/listeners on dispose()', () => {
  const { doc, body, docKeyListeners } = createFakeHostEnv();
  const { storage } = makeStorage();
  const gm = makeManager([], storage, null);
  let nextTimerId = 1;
  const activeTimers = new Map<number, () => void>();
  const gpListeners = new Map<string, Set<() => void>>();
  const panel = mountControllerSettingsPanel({
    document: doc,
    gamepadManager: gm,
    storage,
    setTimeout: (cb) => {
      const id = nextTimerId++;
      activeTimers.set(id, cb);
      return id;
    },
    clearTimeout: (id) => void (typeof id === 'number' && activeTimers.delete(id)),
    addGamepadEventListener: (t, fn) => {
      let s = gpListeners.get(t);
      if (!s) gpListeners.set(t, (s = new Set()));
      s.add(fn);
    },
    removeGamepadEventListener: (t, fn) => void gpListeners.get(t)?.delete(fn),
  });
  panel.open();
  const modal = body.children.find((c): c is FakeNode => c instanceof FakeNode && c.id === 'controller-settings');
  const padCell = modal?.descendants().find((n) => n.classList.contains('cs-map-bind'));
  assert.equal(padCell?.disabled, true);
  assert.equal(padCell?.classList.contains('disabled'), true);
  assert.equal(padCell?.attrs.get('aria-disabled'), 'true');
  padCell?.fire('click');
  assert.equal(padCell?.classList.contains('listening'), false);
  const doneBtn = modal?.descendants().find((n) => n.textContent === 'Done');
  assert.ok(doneBtn);
  doneBtn.fire('click');
  assert.equal(panel.isOpen(), false);
  assert.equal(modal?.hidden, true);
  assert.ok(body.children.some((c) => c instanceof FakeNode && c.classList.contains('cs-toast')));
  assert.ok(activeTimers.size > 0);
  panel.dispose();
  assert.equal(body.children.length + activeTimers.size + docKeyListeners.size, 0);
  assert.equal(
    (gpListeners.get('gamepadconnected')?.size ?? 0) + (gpListeners.get('gamepaddisconnected')?.size ?? 0),
    0,
  );
  gm.stop();
});

test('controller-settings panel.ts satisfies <= 500 LOC, CSP, zero window.*, zero any', () => {
  const src = readFileSync(join(ROOT, 'web/ui/controller-settings/panel.ts'), 'utf8');
  const lines = src.split('\n').length;
  assert.ok(lines <= 500, `panel.ts exceeds 500 LOC (${lines})`);
  assert.equal(/\bwindow\./.test(src), false, 'panel.ts contains window.*');
  assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(src), false, 'panel.ts uses innerHTML');
  assert.equal(/\.style\./.test(src), false, 'panel.ts writes .style.*');
  assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false, 'panel.ts uses explicit any');
});
