import assert from 'node:assert/strict';
import test from 'node:test';
import { VANILLA_SSB64_SHA256 } from '../../shared/roms/known-roms.ts';
import { createInputSab, InputSabReader } from '../../web/input/input-sab.ts';
import { mountContextualReset } from '../../web/play/contextual-reset-v2.ts';
import {
  bindLiveInputControls,
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_R,
  N64_BTN_START,
  N64_BTN_Z,
} from '../../web/play/controls.ts';
import { DEFAULT_V2_KEYMAP } from '../../web/play/keyboard-input.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

const RESET_MASK = N64_BTN_A | N64_BTN_B | N64_BTN_R | N64_BTN_Z;

class FakeEl extends EventTarget {
  hidden = true;
  textContent = '';
  id = '';
  parentElement: FakeEl | null = null;
  readonly children: FakeEl[] = [];
  setAttribute(): void {}
  focus(): void {}
  blur(): void {}
  closest(sel: string): FakeEl | null {
    for (let cur: FakeEl | null = this; cur; cur = cur.parentElement) if (sel === `#${cur.id}`) return cur;
    return null;
  }
  querySelector = (sel: string): FakeEl | null =>
    sel === 'p' ? (this.children[0] ?? null) : sel === 'button' ? (this.children[1] ?? null) : null;
  appendChild<T extends FakeEl>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
}

function verifyContextualResetKey(opts: {
  readonly key: string;
  readonly code: string;
  readonly keyMap?: Readonly<Record<string, number>>;
}): void {
  const prevHtml = globalThis.HTMLElement;
  Reflect.set(globalThis, 'HTMLElement', FakeEl);
  const panel = new FakeEl();
  panel.id = PLAY_IDS.contextualReset;
  panel.appendChild(new FakeEl());
  const button = panel.appendChild(new FakeEl());
  const captures = new Map<string, Array<(ev: Event) => void>>();
  const docTarget = new EventTarget();
  // SAFETY: minimal Document stub preserving capture-phase ordering for controls + contextual-reset.
  const doc = Object.defineProperties(Object.create(null) as Document, {
    hidden: { value: false },
    activeElement: { value: button },
    hasFocus: { value: () => true },
    querySelector: { value: () => null },
    querySelectorAll: { value: () => [] },
    getElementById: { value: (id: string) => (id === PLAY_IDS.contextualReset ? panel : null) },
    addEventListener: {
      value: (type: string, fn: (ev: Event) => void, capture?: boolean) =>
        capture ? captures.set(type, [...(captures.get(type) ?? []), fn]) : docTarget.addEventListener(type, fn),
    },
    removeEventListener: {
      value: (type: string, fn: (ev: Event) => void, capture?: boolean) =>
        capture
          ? captures.set(
              type,
              (captures.get(type) ?? []).filter((f) => f !== fn),
            )
          : docTarget.removeEventListener(type, fn),
    },
  });

  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const timers = new Set<() => void>();
  const controls = bindLiveInputControls(sab, doc, { getGamepads: () => [], keyMap: opts.keyMap });
  const reset = mountContextualReset({
    doc,
    isActive: () => true,
    getLocalSlot: () => 0,
    getRomSha256: () => VANILLA_SSB64_SHA256,
    getMatchKey: () => 'RM10-1',
    onHoldChange: (held) => controls.setResetComboHeld(held),
    schedule: (fn) => (timers.add(fn), () => timers.delete(fn)),
  });
  const dispatch = (type: 'keydown' | 'keyup', target: FakeEl, repeat = false): void => {
    const ev = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      key: opts.key,
      code: opts.code,
      repeat,
    });
    Object.defineProperty(ev, 'target', { value: target });
    for (const fn of captures.get(type) ?? []) fn(ev);
    target.dispatchEvent(ev);
  };
  try {
    reset.updatePause({ owner: 0, mode: 'normal', requested: false });
    for (const fn of Array.from(timers)) fn();
    dispatch('keydown', button, false);
    assert.equal(reader.consumeForward().buttons, RESET_MASK);
    dispatch('keydown', button, true);
    const held = reader.consumeForward().buttons;
    assert.deepEqual([held, held & N64_BTN_START], [RESET_MASK, 0]);
    dispatch('keyup', button, false);
    assert.equal(reader.consumeForward().buttons, 0);
    // Key outside #contextual-reset still injects N64_BTN_START.
    const stage = new FakeEl();
    dispatch('keydown', stage, false);
    assert.equal(reader.consumeForward().buttons, N64_BTN_START);
    dispatch('keyup', stage, false);
    assert.equal(reader.consumeForward().buttons, 0);
  } finally {
    reset.dispose();
    controls.dispose();
    if (prevHtml === undefined) Reflect.deleteProperty(globalThis, 'HTMLElement');
    else globalThis.HTMLElement = prevHtml;
  }
}

test('contextual-reset Enter press and hold never inject N64_BTN_START under capture-phase listener', () => {
  verifyContextualResetKey({ key: 'Enter', code: 'Enter' });
});

test('contextual-reset Space press and hold never inject mapped N64 button under capture-phase listener', () => {
  verifyContextualResetKey({ key: ' ', code: 'Space', keyMap: { ...DEFAULT_V2_KEYMAP, Space: 3 } });
});
