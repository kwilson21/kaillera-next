import assert from 'node:assert/strict';
import test from 'node:test';
import { createGamepadManager, type GamepadStorageLike } from '../../web/input/gamepad-manager.ts';
import { createInputSab, InputSabReader } from '../../web/input/input-sab.ts';
import { KEYBOARD_MAP_KEY } from '../../web/input/remap-step.ts';
import {
  bindLiveInputControls,
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_DRIGHT,
  N64_BTN_START,
  N64_BTN_Z,
  type GamepadLike,
} from '../../web/play/controls.ts';

type Listener = (ev: Event) => void;

class FakeEl extends EventTarget {
  tagName = 'DIV';
  isContentEditable = false;
  hidden = false;
  open = false;
  parentElement: FakeEl | null = null;
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  closest(selector: string): FakeEl | null {
    for (let cur: FakeEl | null = this; cur; cur = cur.parentElement) {
      if (selector.includes('[hidden]') && cur.hidden) return cur;
      if (selector.includes('.hidden') && cur.classes.has('hidden')) return cur;
    }
    return null;
  }
}

class FakeInput extends FakeEl {
  override tagName = 'INPUT';
  type = 'text';
}

class FakeTextarea extends FakeEl {
  override tagName = 'TEXTAREA';
}

class FakeKeyEvent extends Event {
  readonly code: string;
  private readonly overrideTarget: EventTarget | null;
  preventDefaultCount = 0;

  constructor(type: string, code: string, target: EventTarget | null = null) {
    super(type);
    this.code = code;
    this.overrideTarget = target;
  }

  override get target(): EventTarget | null {
    return this.overrideTarget;
  }

  override preventDefault(): void {
    this.preventDefaultCount += 1;
  }
}

function createFakeDomEnv() {
  const docListeners = new Map<string, Set<Listener>>();
  const winListeners = new Map<string, Set<Listener>>();
  const rafQueue = new Map<number, () => void>();
  let nextRaf = 1;
  let dialogOpen = false;
  let activeElement: FakeEl | null = null;
  let hidden = false;
  let focused = true;
  const roleDialogs: FakeEl[] = [];

  const matchesDialogSelector = (el: FakeEl, selector: string): boolean => {
    if (selector.includes('dialog[open]') && el.tagName === 'DIALOG' && el.open) return true;
    if (
      selector.includes('[role="dialog"]:not(.hidden):not([hidden])') &&
      el.getAttribute('role') === 'dialog' &&
      !el.classes.has('hidden') &&
      !el.hidden
    ) {
      return true;
    }
    return false;
  };
  const queryMatchingDialogs = (selector: string): FakeEl[] => {
    const out: FakeEl[] = [];
    if (dialogOpen && selector.includes('dialog[open]')) {
      const dlg = new FakeEl();
      dlg.tagName = 'DIALOG';
      dlg.open = true;
      out.push(dlg);
    }
    for (const el of roleDialogs) {
      if (matchesDialogSelector(el, selector)) out.push(el);
    }
    return out;
  };

  // SAFETY: bare object populated with the exact Document members read by bindLiveInputControls.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      get hidden(): boolean {
        return hidden;
      },
      set hidden(val: boolean) {
        hidden = val;
      },
      get activeElement(): FakeEl | null {
        return activeElement;
      },
      set activeElement(el: FakeEl | null) {
        activeElement = el;
      },
      querySelector: (selector: string) => queryMatchingDialogs(selector)[0] ?? null,
      querySelectorAll: (selector: string) => queryMatchingDialogs(selector),
      hasFocus: (): boolean => focused,
      addEventListener: (type: string, fn: Listener) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: Listener) => {
        docListeners.get(type)?.delete(fn);
      },
    }),
  );

  const prevHtmlElement = globalThis.HTMLElement;
  const prevHtmlInput = globalThis.HTMLInputElement;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  Reflect.set(globalThis, 'HTMLElement', FakeEl);
  Reflect.set(globalThis, 'HTMLInputElement', FakeInput);
  // SAFETY: captures global blur listeners registered by bindLiveInputControls for deterministic test dispatch.
  globalThis.addEventListener = ((type: string, fn: Listener) => {
    let set = winListeners.get(type);
    if (!set) {
      set = new Set();
      winListeners.set(type, set);
    }
    set.add(fn);
  }) as typeof globalThis.addEventListener;
  // SAFETY: removes global blur listeners captured by the test double above.
  globalThis.removeEventListener = ((type: string, fn: Listener) => {
    winListeners.get(type)?.delete(fn);
  }) as typeof globalThis.removeEventListener;
  // SAFETY: synchronous rAF queue stub so unit tests drive poll ticks deterministically.
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextRaf;
    nextRaf += 1;
    rafQueue.set(id, () => cb(id));
    return id;
  }) as typeof globalThis.requestAnimationFrame;
  // SAFETY: cancels queued synchronous rAF entries on dispose().
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafQueue.delete(id);
  }) as typeof globalThis.cancelAnimationFrame;

  return {
    doc,
    setHidden(next: boolean): void {
      hidden = next;
    },
    setHasFocus(next: boolean): void {
      focused = next;
    },
    setDialogOpen(next: boolean): void {
      dialogOpen = next;
    },
    addRoleDialog(el: FakeEl): void {
      roleDialogs.push(el);
    },
    setActiveElement(next: FakeEl | null): void {
      activeElement = next;
    },
    emitKey(type: 'keydown' | 'keyup', code: string, target: EventTarget | null = null): FakeKeyEvent {
      const ev = new FakeKeyEvent(type, code, target);
      for (const fn of docListeners.get(type) ?? []) fn(ev);
      return ev;
    },
    emitVisibilityChange(): void {
      const ev = new Event('visibilitychange');
      for (const fn of docListeners.get('visibilitychange') ?? []) fn(ev);
    },
    emitBlur(): void {
      const ev = new Event('blur');
      for (const fn of winListeners.get('blur') ?? []) fn(ev);
    },
    tickRaf(): void {
      const batch = [...rafQueue.values()];
      rafQueue.clear();
      for (const fn of batch) fn();
    },
    listenerCount(scope: 'doc' | 'win', type: string): number {
      return (scope === 'doc' ? docListeners : winListeners).get(type)?.size ?? 0;
    },
    restore(): void {
      if (prevHtmlElement === undefined) Reflect.deleteProperty(globalThis, 'HTMLElement');
      else globalThis.HTMLElement = prevHtmlElement;
      if (prevHtmlInput === undefined) Reflect.deleteProperty(globalThis, 'HTMLInputElement');
      else globalThis.HTMLInputElement = prevHtmlInput;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    },
  };
}

test('controls button constants match libretro JOYPAD bit layout and keyboard mapping', () => {
  assert.equal(N64_BTN_A, 1 << 0);
  assert.equal(N64_BTN_B, 1 << 1);
  assert.equal(N64_BTN_START, 1 << 3);
  assert.equal(N64_BTN_Z, 1 << 12);

  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const binding = bindLiveInputControls(sab, env.doc, { getGamepads: () => [] });
  try {
    assert.equal(env.emitKey('keydown', 'KeyC').preventDefaultCount, 1);
    assert.equal(reader.consumeForward().buttons, 1 << 0);
    env.emitKey('keyup', 'KeyC');

    env.emitKey('keydown', 'KeyX');
    assert.equal(reader.consumeForward().buttons, 1 << 1);
    env.emitKey('keyup', 'KeyX');

    env.emitKey('keydown', 'KeyZ');
    assert.equal(reader.consumeForward().buttons, 1 << 12);
    env.emitKey('keyup', 'KeyZ');

    env.emitKey('keydown', 'Enter');
    assert.equal(reader.consumeForward().buttons, 1 << 3);
    env.emitKey('keyup', 'Enter');

    env.emitKey('keydown', 'KeyV');
    assert.equal(reader.consumeForward().buttons, 1 << 3);
    env.emitKey('keyup', 'KeyV');

    // WASD opposing-axis cancellation
    env.emitKey('keydown', 'KeyD');
    assert.equal(reader.consumeForward().lx, 83);
    env.emitKey('keydown', 'KeyA');
    assert.equal(reader.consumeForward().lx, 0);
    env.emitKey('keyup', 'KeyD');
    assert.equal(reader.consumeForward().lx, -83);
    env.emitKey('keyup', 'KeyA');

    env.emitKey('keydown', 'KeyW');
    env.emitKey('keydown', 'KeyS');
    assert.equal(reader.consumeForward().ly, 0);
    env.emitKey('keyup', 'KeyW');
    assert.equal(reader.consumeForward().ly, 83);
    env.emitKey('keyup', 'KeyS');
  } finally {
    binding.dispose();
    env.restore();
  }
});

test('controls preserves sticky-tap presses and clears SAB on blur and hidden visibilitychange', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const binding = bindLiveInputControls(sab, env.doc, { getGamepads: () => [] });
  try {
    // Sub-frame tap: keydown + keyup before consumeForward() still delivers the latched press.
    env.emitKey('keydown', 'KeyC');
    env.emitKey('keyup', 'KeyC');
    assert.equal(reader.consumeForward().buttons, 1 << 0);
    assert.equal(reader.consumeForward().buttons, 0);

    // Window blur clears held keyboard, touch, and latched SAB bits.
    env.emitKey('keydown', 'KeyX');
    binding.setTouchButton(N64_BTN_Z, true);
    binding.setTouchStick(50, -50);
    env.emitBlur();
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

    // Hidden visibilitychange clears held keyboard and SAB; non-hidden leaves keys intact.
    env.emitKey('keydown', 'KeyC');
    env.setHidden(false);
    env.emitVisibilityChange();
    assert.equal(reader.consumeForward().buttons, 1 << 0);
    env.setHidden(true);
    env.emitVisibilityChange();
    assert.equal(reader.consumeForward().buttons, 0);
    env.setHidden(false);
    env.setHasFocus(false);
    env.emitKey('keydown', 'KeyC');
    assert.equal(reader.consumeForward().buttons, 0);
    env.setHasFocus(true);
    env.emitKey('keydown', 'KeyC');
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
  } finally {
    binding.dispose();
    env.restore();
  }
});

test('controls suppresses typing targets and open dialogs, maps gamepad buttons, and cleans up on dispose', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  let pads: GamepadLike[] = [];
  const binding = bindLiveInputControls(sab, env.doc, { getGamepads: () => pads });
  try {
    const inputEl = new FakeInput();
    const textAreaEl = new FakeTextarea();
    assert.equal(env.emitKey('keydown', 'KeyC', inputEl).preventDefaultCount, 0);
    assert.equal(env.emitKey('keydown', 'KeyX', textAreaEl).preventDefaultCount, 0);
    assert.equal(reader.consumeForward().buttons, 0);

    // Open dialog suppresses both keydown preventDefault and active key publication.
    env.emitKey('keydown', 'KeyC');
    assert.equal(reader.consumeForward().buttons, 1 << 0);
    env.setDialogOpen(true);
    env.tickRaf();
    assert.equal(reader.consumeForward().buttons, 0);
    assert.equal(env.emitKey('keydown', 'KeyZ').preventDefaultCount, 0);
    assert.equal(reader.consumeForward().buttons, 0);

    // Releasing KeyC while dialog is open removes it cleanly; closing dialog allows new game inputs again.
    env.emitKey('keyup', 'KeyC');
    env.setDialogOpen(false);
    assert.equal(reader.consumeForward().buttons, 0);
    env.emitKey('keydown', 'KeyZ');
    assert.equal(reader.consumeForward().buttons, N64_BTN_Z);
    env.emitKey('keyup', 'KeyZ');

    // Gamepad buttons[0] -> 1 << 0 (A), buttons[1] -> 1 << 1 (B).
    pads = [
      {
        connected: true,
        buttons: [{ pressed: true }, { pressed: true }],
        axes: [1, -1, 0, 0],
      },
    ];
    env.tickRaf();
    assert.deepEqual(reader.consumeForward(), {
      buttons: (1 << 0) | (1 << 1),
      lx: 83,
      ly: -83,
      cx: 0,
      cy: 0,
    });
  } finally {
    binding.dispose();
    assert.equal(env.listenerCount('doc', 'keydown'), 0);
    assert.equal(env.listenerCount('doc', 'keyup'), 0);
    assert.equal(env.listenerCount('doc', 'visibilitychange'), 0);
    assert.equal(env.listenerCount('win', 'blur'), 0);
    env.restore();
  }
});

test('controls suppresses mapped game keys when role="dialog" is visible and allows them when hidden', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const binding = bindLiveInputControls(sab, env.doc, { getGamepads: () => [] });
  try {
    const backdrop = new FakeEl();
    backdrop.hidden = true;
    const modal = new FakeEl();
    modal.setAttribute('role', 'dialog');
    modal.parentElement = backdrop;
    modal.hidden = true;
    modal.classes.add('hidden');
    env.addRoleDialog(modal);

    // Hidden role="dialog" (and hidden ancestor) does NOT suppress mapped game keys.
    assert.equal(env.emitKey('keydown', 'ArrowRight').preventDefaultCount, 1);
    assert.equal(reader.consumeForward().buttons, N64_BTN_DRIGHT);
    env.emitKey('keyup', 'ArrowRight');
    assert.equal(env.emitKey('keydown', 'Enter').preventDefaultCount, 1);
    assert.equal(reader.consumeForward().buttons, N64_BTN_START);
    env.emitKey('keyup', 'Enter');

    // Visible role="dialog" (neither hidden nor .hidden on itself or ancestor) suppresses game keys.
    backdrop.hidden = false;
    modal.hidden = false;
    modal.classes.delete('hidden');
    assert.equal(env.emitKey('keydown', 'ArrowRight').preventDefaultCount, 0);
    assert.equal(env.emitKey('keydown', 'Enter').preventDefaultCount, 0);
    assert.equal(reader.consumeForward().buttons, 0);

    // Hidden ancestor alone also keeps role="dialog" non-suppressing.
    backdrop.hidden = true;
    assert.equal(env.emitKey('keydown', 'ArrowRight').preventDefaultCount, 1);
    assert.equal(reader.consumeForward().buttons, N64_BTN_DRIGHT);
    env.emitKey('keyup', 'ArrowRight');
  } finally {
    binding.dispose();
    env.restore();
  }
});

test('controls loads saved keymap, polls GamepadManager, supports reloadBindings and setRemapPaused (#719)', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const store = new Map<string, string>([
    [KEYBOARD_MAP_KEY, JSON.stringify({ 32: 0 })],
    ['gamepad-profile:pad-1', JSON.stringify({ name: 'Custom', buttons: { 2: N64_BTN_Z }, axes: {}, axisButtons: {} })],
  ]);
  const storage: GamepadStorageLike = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, v),
    removeItem: (k) => void store.delete(k),
  };
  const noop = () => {};
  const pad = {
    id: 'pad-1',
    mapping: 'standard',
    connected: true,
    buttons: [{ pressed: false }, { pressed: false }, { pressed: true }],
    axes: [0, 0],
  };
  const gamepadManager = createGamepadManager({
    getGamepads: () => [pad],
    storage,
    getRomHash: () => null,
    now: () => 0,
    listen: noop,
    unlisten: noop,
    every: () => noop,
    warn: noop,
  });
  const binding = bindLiveInputControls(sab, env.doc, {
    storage,
    gamepadManager,
    ownsGamepadLifecycle: true,
    getLocalSlot: () => 0,
  });
  try {
    env.emitKey('keydown', 'Space');
    assert.equal(reader.readLatest().buttons & (N64_BTN_A | N64_BTN_Z), N64_BTN_A | N64_BTN_Z);
    binding.setRemapPaused(true);
    assert.equal(reader.readLatest().buttons, 0);
    env.emitKey('keydown', 'Space');
    assert.equal(reader.readLatest().buttons, 0);
    binding.setRemapPaused(false);
    binding.reloadBindings({ 80: 1 });
    env.emitKey('keydown', 'Space');
    assert.equal(reader.readLatest().buttons & N64_BTN_A, 0);
    env.emitKey('keydown', 'KeyP');
    assert.equal(reader.readLatest().buttons & N64_BTN_B, N64_BTN_B);
  } finally {
    binding.dispose();
    env.restore();
  }
});

test('controls readFirstGamepad maps axes[2] polarity and enforces opts.hasFocus', () => {
  const [env, sab] = [createFakeDomEnv(), createInputSab()];
  const reader = new InputSabReader(sab);
  let [pads, focused]: [GamepadLike[], boolean] = [[], true];
  const binding = bindLiveInputControls(sab, env.doc, { getGamepads: () => pads, hasFocus: () => focused });
  try {
    for (const [a2, a3, cx, cy] of [
      [1, 0, -83, 0],
      [-1, 0, 83, 0],
      [0, -1, 0, -83],
      [0, 1, 0, 83],
    ] as const) {
      pads = [{ connected: true, buttons: [], axes: [0, 0, a2, a3] }];
      env.tickRaf();
      const g = reader.consumeForward();
      assert.equal(g.cx, cx);
      assert.equal(g.cy, cy);
    }
    pads = [];
    env.emitKey('keydown', 'KeyC');
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
    focused = false;
    env.tickRaf();
    assert.equal(reader.consumeForward().buttons, 0);
    focused = true;
    env.emitKey('keydown', 'KeyC');
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
    env.emitKey('keyup', 'KeyC');
    reader.consumeForward();

    // Touch stick & atomic batch buttons skip querySelectorAll dialog scans when no keyboard keys are held/pending.
    let qsaCalls = 0;
    const origQsa = env.doc.querySelectorAll;
    Object.defineProperty(env.doc, 'querySelectorAll', {
      configurable: true,
      value: (sel: string) => {
        qsaCalls += 1;
        return origQsa.call(env.doc, sel);
      },
    });
    binding.setTouchStick(60, -40);
    binding.setTouchButtons(N64_BTN_A | N64_BTN_B, 83, 0);
    env.tickRaf();
    assert.equal(qsaCalls, 0);
    assert.deepEqual(reader.consumeForward(), { buttons: N64_BTN_A | N64_BTN_B, lx: 60, ly: -40, cx: 83, cy: 0 });
  } finally {
    binding.dispose();
    env.restore();
  }
});
