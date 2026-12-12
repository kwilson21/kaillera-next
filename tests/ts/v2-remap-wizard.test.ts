import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGamepadManager, type PadReading } from '../../web/input/gamepad-manager.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  createRemapWizardBinder,
  DEFAULT_KEY_MAP,
  finishedProfile,
  KEYBOARD_MAP_KEY,
  loadSavedWizardKeyMap,
  startWizardState,
  WIZARD_STEPS,
  wizardInput,
  wizardProfileFromPadProfile,
  wizardPrompt,
} from '../../web/input/remap-wizard.ts';

class FakeTextNode {
  textContent: string;
  constructor(text: string) {
    this.textContent = text;
  }
}

class FakeNode {
  readonly tagName: string;
  id = '';
  className = '';
  hidden = false;
  disabled = false;
  readonly listeners = new Map<string, ((ev: Event) => void)[]>();
  readonly childNodes: (FakeNode | FakeTextNode)[] = [];
  parentNode: FakeNode | null = null;
  private textValue: string | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get classList() {
    const getList = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (name: string) => {
        const set = new Set(getList());
        set.add(name);
        this.className = [...set].join(' ');
      },
      remove: (name: string) => {
        this.className = getList()
          .filter((c) => c !== name)
          .join(' ');
      },
      toggle: (name: string, force?: boolean) => {
        const has = getList().includes(name);
        const next = force ?? !has;
        if (next) this.classList.add(name);
        else this.classList.remove(name);
        return next;
      },
      contains: (name: string) => getList().includes(name),
    };
  }

  get textContent(): string | null {
    if (this.childNodes.length === 0) return this.textValue;
    return this.childNodes.map((c) => (c instanceof FakeTextNode ? c.textContent : (c.textContent ?? ''))).join('');
  }

  set textContent(val: string | null) {
    this.childNodes.length = 0;
    this.textValue = val;
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn),
    );
  }

  appendChild(child: FakeNode | FakeTextNode): FakeNode | FakeTextNode {
    if (child instanceof FakeNode) child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  fire(type: string): void {
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn(new Event(type));
  }
}

function createFakeDoc() {
  const body = new FakeNode('body');
  const docListeners = new Map<string, Set<(ev: KeyboardEvent) => void>>();
  const findById = (node: FakeNode, id: string): FakeNode | null => {
    if (node.id === id) return node;
    for (const c of node.childNodes) {
      if (c instanceof FakeNode) {
        const hit = findById(c, id);
        if (hit) return hit;
      }
    }
    return null;
  };
  // SAFETY: bare test-double populated with the exact Document APIs consumed by RemapWizardBinder.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      getElementById: (id: string) => findById(body, id),
      addEventListener: (type: string, fn: (ev: KeyboardEvent) => void) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: KeyboardEvent) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    }),
  );

  const emitKey = (key: string, keyCode: number, code = '') => {
    // SAFETY: bare test-double populated with KeyboardEvent fields consumed by RemapWizardBinder.
    const bareEv = Object.create(null) satisfies object as KeyboardEvent;
    const ev = Object.defineProperties(bareEv, {
      key: { value: key },
      keyCode: { value: keyCode },
      code: { value: code },
      preventDefault: { value: () => {} },
      stopPropagation: { value: () => {} },
    });
    for (const fn of Array.from(docListeners.get('keydown') ?? [])) fn(ev);
  };

  const makeEl = (tag: string, id: string) => {
    const node = new FakeNode(tag);
    node.id = id;
    body.appendChild(node);
    return node;
  };

  return { doc, makeEl, emitKey };
}

test('Remap Wizard state machine handles Back, Skip, Cancel, wrong-stick rejection, and reload persistence', () => {
  const upStep = WIZARD_STEPS.findIndex((s) => s.prompt === 'Push stick UP');
  let st = startWizardState(
    wizardProfileFromPadProfile({
      name: 'Standard',
      buttons: { 0: 1 },
      axes: { stickX: { index: 0, bits: [16, 17] }, stickY: { index: 1, bits: [18, 19] } },
      axisButtons: {},
    }),
    null,
  );
  for (let i = 0; i < upStep; i += 1) st = wizardInput(st, { kind: 'skip' }).state;
  st = wizardInput(st, { kind: 'axis', index: 1, positive: false }).state;
  const rejected = wizardInput(st, { kind: 'axis', index: 0, positive: true });
  assert.equal(rejected.result, 'wrong-stick');
  const backed = wizardInput(rejected.state, { kind: 'back' }).state;
  assert.equal(backed.step, upStep);
  assert.equal(wizardPrompt(backed).canGoBack, true);

  const { doc, makeEl, emitKey } = createFakeDoc();
  const statusEl = makeEl('div', PLAY_IDS.gamepadStatus);
  const controlsEl = makeEl('div', PLAY_IDS.gamepadControls);
  const wizardEl = makeEl('div', PLAY_IDS.remapWizard);
  wizardEl.hidden = true;
  const promptEl = makeEl('span', PLAY_IDS.remapPrompt);
  const progressEl = makeEl('span', PLAY_IDS.remapProgress);
  const backBtn = makeEl('button', PLAY_IDS.remapBack);
  makeEl('button', PLAY_IDS.remapSkip);
  const cancelBtn = makeEl('button', PLAY_IDS.remapCancel);

  const ingameEl = makeEl('div', PLAY_IDS.ingameRemap);
  ingameEl.hidden = true;
  ingameEl.classList.add('hidden');
  const igPrompt = makeEl('div', PLAY_IDS.ingameRemapPrompt);
  const igProgress = makeEl('div', PLAY_IDS.ingameRemapProgress);
  const igBack = makeEl('button', PLAY_IDS.ingameRemapBack);
  const igSkip = makeEl('button', PLAY_IDS.ingameRemapSkip);
  const igCancel = makeEl('button', PLAY_IDS.ingameRemapCancel);

  const backing = new Map<string, string>();
  const storage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => void backing.set(k, v),
    removeItem: (k: string) => void backing.delete(k),
  };
  const pads: PadReading[] = [
    {
      id: 'TestPad',
      mapping: 'standard',
      buttons: Array.from({ length: 16 }, () => ({ pressed: false })),
      axes: [0, 0, 0, 0],
    },
  ];
  const gm = createGamepadManager({
    getGamepads: () => pads,
    storage,
    getRomHash: () => null,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm.start({ playerSlot: 0 });
  const activeHistory: boolean[] = [];
  let clock = 1000;
  const binder = createRemapWizardBinder({
    doc,
    gamepadManager: gm,
    storage,
    now: () => (clock += 500),
    onActiveChange: (a) => activeHistory.push(a),
  });

  binder.start(false);
  assert.equal(binder.isActive(), true);
  assert.equal(wizardEl.hidden, false);
  assert.equal(controlsEl.hidden, true);
  assert.equal(statusEl.hidden, true);
  assert.equal(promptEl.textContent, 'Press: A (gamepad or key)');
  assert.equal(progressEl.textContent, `(1/${WIZARD_STEPS.length})`);
  assert.equal(backBtn.disabled, true);

  emitKey('z', 90);
  assert.equal(progressEl.textContent, `(2/${WIZARD_STEPS.length})`);
  assert.equal(backBtn.disabled, false);
  backBtn.fire('click');
  assert.equal(progressEl.textContent, `(1/${WIZARD_STEPS.length})`);
  cancelBtn.fire('click');
  assert.equal(binder.isActive(), false);
  assert.equal(wizardEl.hidden, true);
  assert.equal(controlsEl.hidden, false);

  binder.start(true);
  assert.equal(ingameEl.hidden, false);
  assert.equal(igPrompt.textContent, 'Press: A (gamepad or key)');
  binder.handleInput({ kind: 'button', index: 5 });
  assert.equal(igProgress.textContent, `(2/${WIZARD_STEPS.length})`);
  igBack.fire('click');
  emitKey('k', 75);
  for (let i = 1; i < WIZARD_STEPS.length; i += 1) igSkip.fire('click');
  assert.equal(binder.isActive(), false);

  const reloadedKeyMap = loadSavedWizardKeyMap(storage);
  assert.equal(reloadedKeyMap?.[75], 0);
  assert.ok(backing.has(KEYBOARD_MAP_KEY));
  const gm2 = createGamepadManager({
    getGamepads: () => pads,
    storage,
    getRomHash: () => null,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm2.start({ playerSlot: 0 });
  assert.equal(gm2.hasCustomProfile('TestPad'), true);
  assert.equal(gm2.getActiveProfile(0)?.profileName, 'Custom');

  binder.start(true);
  emitKey('Escape', 27);
  assert.equal(binder.isActive(), false);
  igCancel.fire('click'); // safe no-op when inactive
  assert.deepEqual(activeHistory, [true, false, true, false, true, false]);
  assert.equal(DEFAULT_KEY_MAP[67], 0);
  assert.equal(DEFAULT_KEY_MAP[13], 3);
  assert.equal(finishedProfile(startWizardState(null, null)), null);

  binder.dispose();
  gm.stop();
  gm2.stop();
});

test('Remap Wizard pollGamepads captures axis > 0.5, reverts wrong-stick UI after 1s, and emits hot-plug toasts', async () => {
  const { doc, makeEl, emitKey } = createFakeDoc();
  makeEl('div', PLAY_IDS.gamepadStatus);
  makeEl('div', PLAY_IDS.gamepadControls);
  makeEl('div', PLAY_IDS.remapWizard).hidden = true;
  const promptEl = makeEl('span', PLAY_IDS.remapPrompt);
  const progressEl = makeEl('span', PLAY_IDS.remapProgress);
  makeEl('button', PLAY_IDS.remapBack);
  makeEl('button', PLAY_IDS.remapSkip);
  makeEl('button', PLAY_IDS.remapCancel);

  const padAxes = [0, 0, 0, 0];
  const padList: (PadReading | null)[] = [
    {
      id: 'PollPad',
      mapping: 'standard',
      buttons: Array.from({ length: 16 }, () => ({ pressed: false })),
      axes: padAxes,
    },
  ];
  const toasts: string[] = [];
  const gm = createGamepadManager({
    getGamepads: () => padList,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    getRomHash: () => null,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm.start({ playerSlot: 0 });

  let nowMs = 1000;
  const binder = createRemapWizardBinder({
    doc,
    gamepadManager: gm,
    now: () => (nowMs += 200),
    onToast: (msg, tone) => toasts.push(`${tone}:${msg}`),
  });

  binder.start(false);
  const upStep = WIZARD_STEPS.findIndex((s) => s.prompt === 'Push stick UP');
  for (let i = 0; i < upStep; i += 1) binder.skip();
  assert.equal(progressEl.textContent, `(${upStep + 1}/${WIZARD_STEPS.length})`);

  // Poll captures axis 1 (-0.8 -> Push stick UP) automatically via 16ms timer
  padAxes[1] = -0.8;
  const deadline = Date.now() + 500;
  while (binder.getState()?.step === upStep && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  padAxes[1] = 0;
  assert.equal(binder.getState()?.step, upStep + 1);

  // Trigger wrong-stick on Push stick DOWN (axis 0 instead of axis 1), verify prompt & 1s revert
  padAxes[0] = 0.8;
  const d2 = Date.now() + 500;
  while (!String(promptEl.textContent).includes('Must use same stick as UP') && Date.now() < d2) {
    await new Promise((r) => setTimeout(r, 15));
  }
  padAxes[0] = 0;
  assert.equal(promptEl.textContent, 'Must use same stick as UP — try again');

  // Wait ~1.05s for wrong-stick UI revert AND hot-plug poll ticks (30+ frames)
  padList[0] = null;
  await new Promise((r) => setTimeout(r, 1080));
  assert.equal(promptEl.textContent, 'Push stick DOWN (gamepad or key)');
  assert.ok(
    toasts.includes('warn:Controller disconnected'),
    `expected disconnect toast, got ${JSON.stringify(toasts)}`,
  );

  padList[0] = {
    id: 'PollPad',
    mapping: 'standard',
    buttons: Array.from({ length: 16 }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
  await new Promise((r) => setTimeout(r, 550));
  assert.ok(toasts.includes('success:Controller connected'), `expected connect toast, got ${JSON.stringify(toasts)}`);

  binder.cancel();
  padList.length = 0;
  gm.start({ playerSlot: 0 });
  binder.start(false);
  assert.equal(binder.getState()?.profile, null);
  emitKey('k', 75);
  padList[0] = { id: 'HotPad', mapping: 'standard', buttons: [{ pressed: false }], axes: [0, 0, 0, 0] };
  await new Promise((r) => setTimeout(r, 550));
  assert.ok(binder.getState()?.profile !== null && binder.getState()?.keyMap[75] === 0);
  binder.dispose();
  gm.stop();
});

test('Remap Wizard does not let a held button block stick axis polling or cascade held axes (#691)', async (t) => {
  const { doc, makeEl } = createFakeDoc();
  makeEl('div', PLAY_IDS.gamepadStatus);
  makeEl('div', PLAY_IDS.gamepadControls);
  makeEl('div', PLAY_IDS.remapWizard).hidden = true;
  makeEl('span', PLAY_IDS.remapPrompt);
  makeEl('span', PLAY_IDS.remapProgress);
  makeEl('button', PLAY_IDS.remapBack);
  makeEl('button', PLAY_IDS.remapSkip);
  makeEl('button', PLAY_IDS.remapCancel);

  const padButtons = Array.from({ length: 16 }, () => ({ pressed: false }));
  const padAxes = [0, 0, 0, 0];
  const gm = createGamepadManager({
    getGamepads: () => [{ id: 'HoldPad', mapping: 'standard', buttons: padButtons, axes: padAxes }],
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    getRomHash: () => null,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm.start({ playerSlot: 0 });

  let nowMs = 1000;
  const binder = createRemapWizardBinder({ doc, gamepadManager: gm, now: () => (nowMs += 200) });
  t.after(() => {
    binder.dispose();
    gm.stop();
  });
  binder.start(false);
  const upStep = WIZARD_STEPS.findIndex((s) => s.prompt === 'Push stick UP');
  for (let i = 0; i < upStep; i += 1) binder.skip();

  // Hold button 0 on a stick step while pushing stick UP — axis must still capture without lockout,
  // and holding the axis must not immediately cascade into Push stick DOWN.
  padButtons[0] = { pressed: true };
  padAxes[1] = -0.8;
  const deadline = Date.now() + 500;
  while (binder.getState()?.step === upStep && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(binder.getState()?.step, upStep + 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(binder.getState()?.step, upStep + 1);

  // Skip through remaining stick steps to C-Up while button 0 stays held — held button must not fire until released.
  const cUpStep = WIZARD_STEPS.findIndex((s) => s.type === 'cbutton');
  while ((binder.getState()?.step ?? 0) < cUpStep) binder.skip();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(binder.getState()?.step, cUpStep);

  padButtons[0] = { pressed: false };
  await new Promise((r) => setTimeout(r, 40));
  padButtons[0] = { pressed: true };
  const cDeadline = Date.now() + 500;
  while (binder.getState()?.step === cUpStep && Date.now() < cDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(binder.getState()?.step, cUpStep + 1);
});
