import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VANILLA_SSB64_SHA256 } from '../../shared/roms/known-roms.ts';
import {
  contextualResetIntent,
  makeRdramWordReader,
  nativePauseEqual,
  normalizeRomSha256,
  readNativePause,
  readRemixResetPhase,
  REMIX_200_SHA256,
  REMIX_201_SHA256,
} from '../../shared/roms/native-pause.ts';
import { createInputSab, InputSabReader } from '../../web/input/input-sab.ts';
import { mountContextualReset } from '../../web/play/contextual-reset-v2.ts';
import { bindLiveInputControls, N64_BTN_A, N64_BTN_B, N64_BTN_R, N64_BTN_Z } from '../../web/play/controls.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindFeedbackChrome } from '../../web/site/feedback-chrome.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RESET_MASK = N64_BTN_A | N64_BTN_B | N64_BTN_R | N64_BTN_Z;

class FakeEl extends EventTarget {
  hidden = true;
  textContent = '';
  focused = false;
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  readonly captured: number[] = [];
  readonly classList = {
    toggle: (token: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
  };
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  focus(): void {
    this.focused = true;
  }
  blur(): void {
    this.focused = false;
  }
  setPointerCapture(id: number): void {
    this.captured.push(id);
  }
  querySelector(sel: string): FakeEl | null {
    if (sel === 'p') return this.children[0] ?? null;
    if (sel === 'button') return this.children[1] ?? null;
    return null;
  }
  appendChild<T extends FakeEl>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore<T extends FakeEl>(child: T, ref: FakeEl | null): T {
    child.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
}

function makeEventDoc<T extends Record<string, unknown>>(props: T): Document {
  const et = new EventTarget();
  // SAFETY: minimal test Document stub forwarding EventTarget methods and test-supplied members.
  const bare = Object.create(null) satisfies object as Document;
  Object.defineProperties(bare, {
    addEventListener: { value: et.addEventListener.bind(et), configurable: true },
    removeEventListener: { value: et.removeEventListener.bind(et), configurable: true },
    dispatchEvent: { value: et.dispatchEvent.bind(et), configurable: true },
    ...Object.getOwnPropertyDescriptors(props),
  });
  return bare;
}

function makePauseDoc() {
  const panel = new FakeEl();
  const status = panel.appendChild(new FakeEl());
  const button = panel.appendChild(new FakeEl());
  let hidden = false;
  let focused = true;
  const doc = makeEventDoc({
    get hidden(): boolean {
      return hidden;
    },
    get activeElement(): FakeEl | null {
      return button.focused ? button : null;
    },
    hasFocus: () => focused,
    getElementById: (id: string) => (id === PLAY_IDS.contextualReset ? panel : null),
  });
  return {
    doc,
    panel,
    status,
    button,
    setHidden: (v: boolean) => void (hidden = v),
    setFocused: (v: boolean) => void (focused = v),
  };
}

test('makeRdramWordReader decodes Mupen64Plus little-endian RDRAM words and readNativePause covers SSB64 + Remix 2.0.0/2.0.1', () => {
  const rdramBase = 64;
  const rdramSize = 0x400000;
  const heap = new Uint8Array(rdramBase + rdramSize);
  const view = new DataView(heap.buffer);
  const writeWord = (addr: number, word: number): void => {
    view.setUint32(rdramBase + (addr & 0x1fffffff), word >>> 0, true);
  };

  // Populate battle scene + paused status + owner P2 + Remix 12CB hook.
  writeWord(0x800a4ad0, 22 << 24);
  writeWord(0x800a50e8, 0x800a4d08);
  writeWord(0x800a4d18, 2 << 16);
  writeWord(0x801317e4, 1 << 24);
  writeWord(0x801144d0, 0x0c080000);
  writeWord(0x80200000, 0x3c0f8030);
  writeWord(0x80200004, 0x35ef0000);
  writeWord(0x80200008, 0x8def0000);
  writeWord(0x8020000c, 0x15e00004);
  writeWord(0x80200010, 0);
  writeWord(0x80200020, 0x3c088030);
  writeWord(0x80200024, 0x35080004);
  writeWord(0x80200028, 0x8d0f0000);
  writeWord(0x80300000, 1);
  writeWord(0x80300004, 0);

  const read = makeRdramWordReader(heap, rdramBase, rdramSize);
  assert.equal(read(0x800a4ad1), null, 'unaligned address fails closed');
  assert.equal(read(0x80400000), null, 'out-of-bounds physical address fails closed');
  assert.equal(makeRdramWordReader(heap, 0, rdramSize)(0x800a4ad0), null, 'null rdram ptr fails closed');

  assert.equal(normalizeRomSha256(`S${VANILLA_SSB64_SHA256.toUpperCase()}`), VANILLA_SSB64_SHA256);
  assert.deepEqual(readNativePause(VANILLA_SSB64_SHA256, read), { owner: 1, mode: 'normal', requested: false });
  assert.deepEqual(readNativePause(REMIX_200_SHA256, read), { owner: 1, mode: '12cb', requested: false });
  assert.deepEqual(readNativePause(`S${REMIX_201_SHA256}`, read), { owner: 1, mode: '12cb', requested: false });
  assert.equal(readNativePause('deadbeef', read), null);

  // 12CB requested=1 -> approval phase; owner >= 2 rejected in 12CB mode.
  writeWord(0x80300004, 1);
  assert.deepEqual(readRemixResetPhase(read), { mode: '12cb', requested: true });
  assert.deepEqual(readNativePause(REMIX_200_SHA256, read), { owner: 1, mode: '12cb', requested: true });
  writeWord(0x801317e4, 2 << 24);
  assert.equal(readNativePause(REMIX_200_SHA256, read), null);
  assert.deepEqual(readNativePause(VANILLA_SSB64_SHA256, read), { owner: 2, mode: 'normal', requested: false });

  // Malformed boolean value fails closed.
  writeWord(0x801317e4, 0);
  writeWord(0x80300004, 2);
  assert.equal(readNativePause(REMIX_201_SHA256, read), null);
  assert.equal(nativePauseEqual({ owner: 0, mode: 'normal', requested: false }, null), false);
  assert.equal(contextualResetIntent(true, true, true, 0, 0, true, false), 2);
  assert.equal(contextualResetIntent(true, true, true, 0, 1, false, false), 0);
});

test('mountContextualReset enforces 1s delay, owner/12CB copy, hold/release, and auto-hides on unpause/blur', () => {
  const { doc, panel, status, button, setHidden, setFocused } = makePauseDoc();
  let active = true;
  let localSlot = 0;
  let matchKey = 'RM01-1';
  const holds: boolean[] = [];
  const pendingTimers = new Set<() => void>();

  const handle = mountContextualReset({
    doc,
    isActive: () => active,
    getLocalSlot: () => localSlot,
    getRomSha256: () => REMIX_200_SHA256,
    getMatchKey: () => matchKey,
    onHoldChange: (h) => holds.push(h),
    delayMs: 1000,
    schedule: (fn) => {
      pendingTimers.add(fn);
      return () => pendingTimers.delete(fn);
    },
  });

  try {
    // Another player pausing never shows the popup.
    handle.updatePause({ owner: 1, mode: 'normal', requested: false });
    assert.equal(panel.hidden, true);
    assert.equal(pendingTimers.size, 0);

    // Local player pauses: pending for 1000ms (still hidden until elapsed).
    handle.updatePause({ owner: 0, mode: 'normal', requested: false });
    assert.equal(panel.hidden, true);
    assert.equal(pendingTimers.size, 1);
    assert.match(status.textContent, /Paused game/);

    // Fire 1s timer -> panel appears; hold via pointerdown -> releases on pointerup.
    const fireAll = (): void => {
      const fns = Array.from(pendingTimers);
      pendingTimers.clear();
      for (const fn of fns) fn();
    };
    fireAll();
    assert.equal(panel.hidden, false);

    const down = Object.assign(new Event('pointerdown', { cancelable: true }), {
      isPrimary: true,
      button: 0,
      pointerId: 7,
    });
    button.dispatchEvent(down);
    assert.deepEqual(holds, [true]);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(button.captured, [7]);

    button.dispatchEvent(new Event('pointerup'));
    assert.deepEqual(holds, [true, false]);
    assert.equal(button.getAttribute('aria-pressed'), 'false');

    // 12CB request -> approval transitions re-arm delay and update prompt text.
    handle.updatePause({ owner: 0, mode: '12cb', requested: false });
    assert.equal(panel.hidden, true);
    assert.match(status.textContent, /request a reset/);
    fireAll();
    assert.equal(panel.hidden, false);

    handle.updatePause({ owner: 0, mode: '12cb', requested: true });
    assert.equal(panel.hidden, true);
    assert.match(status.textContent, /hold to approve/);
    fireAll();
    assert.equal(panel.hidden, false);

    // Keyboard hold + unpause immediately releases held combo and hides panel.
    button.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: ' ', repeat: false }));
    assert.deepEqual(holds, [true, false, true]);
    handle.updatePause(null);
    assert.deepEqual(holds, [true, false, true, false]);
    assert.equal(panel.hidden, true);

    // Document hidden cancels hold; becoming visible + focused re-arms when still paused.
    handle.updatePause({ owner: 0, mode: 'normal', requested: false });
    fireAll();
    button.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat: false }));
    assert.equal(holds.at(-1), true);
    setHidden(true);
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(holds.at(-1), false);
    assert.equal(panel.hidden, true);

    setHidden(false);
    setFocused(true);
    doc.dispatchEvent(new Event('visibilitychange'));
    fireAll();
    assert.equal(panel.hidden, false);

    // Attempt change clears stale ready state and re-arms cleanly; inactive suppresses.
    matchKey = 'RM01-2';
    active = false;
    handle.refresh();
    assert.equal(panel.hidden, true);
    localSlot = 1;
  } finally {
    handle.dispose();
  }
});

test('bindLiveInputControls holds RESET_COMBO_MASK cleanly and clears on release, blur, and remap', () => {
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  let hidden = false;
  const doc = makeEventDoc({
    get hidden(): boolean {
      return hidden;
    },
    activeElement: null,
    hasFocus: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  });

  const controls = bindLiveInputControls(sab, doc);
  try {
    controls.setResetComboHeld(true);
    assert.equal(reader.consumeForward().buttons, RESET_MASK);
    // Still held on subsequent frame without re-calling.
    assert.equal(reader.consumeForward().buttons, RESET_MASK);
    controls.setResetComboHeld(false);
    assert.equal(reader.consumeForward().buttons, 0);

    controls.setResetComboHeld(true);
    assert.equal(reader.consumeForward().buttons, RESET_MASK);
    controls.setRemapPaused(true);
    assert.equal(reader.consumeForward().buttons, 0);
    controls.setResetComboHeld(true);
    assert.equal(reader.consumeForward().buttons, 0);
    controls.setRemapPaused(false);

    controls.setResetComboHeld(true);
    assert.equal(reader.consumeForward().buttons, RESET_MASK);
    hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(reader.consumeForward().buttons, 0);
  } finally {
    controls.dispose();
  }
});

test('v2 toolbar End/Leave swap, feedback menu ordering, safe-area padding, and strict-CSP hygiene', () => {
  const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
  const css = readFileSync(resolve(ROOT, 'web/play/play-v2.css'), 'utf8');

  // End Game is on #toolbar (before #more-wrapper); Leave Game is inside #more-dropdown; reset-combo menu item removed.
  const toolbarStart = html.indexOf(`id="${PLAY_IDS.toolbar}"`);
  const moreStart = html.indexOf(`id="${PLAY_IDS.moreDropdown}"`);
  const endPos = html.indexOf(`id="${PLAY_IDS.toolbarEnd}"`);
  const leavePos = html.indexOf(`id="${PLAY_IDS.toolbarLeave}"`);
  assert.ok(toolbarStart >= 0 && endPos > toolbarStart && endPos < moreStart, 'End Game must live on #toolbar');
  assert.ok(leavePos > moreStart, 'Leave Game must live inside #more-dropdown');
  assert.equal(html.includes('Reset paused game'), false, 'manual reset-combo menu button must be removed');
  assert.ok(html.includes(`id="${PLAY_IDS.contextualReset}"`), 'declarative #contextual-reset section must exist');
  assert.match(css, /calc\(6px \+ env\(safe-area-inset-bottom, 0px\)\)/);

  // Feedback item inserts directly above #toolbar-leave when #toolbar-end lives outside #more-dropdown.
  const toolbar = new FakeEl();
  const endOnBar = toolbar.appendChild(new FakeEl());
  const dropdown = new FakeEl();
  const infoBtn = dropdown.appendChild(new FakeEl());
  const leaveInMenu = dropdown.appendChild(new FakeEl());
  const body = new FakeEl();
  const ids = new Map<string, FakeEl>([
    [PLAY_IDS.toolbarEnd, endOnBar],
    [PLAY_IDS.toolbarLeave, leaveInMenu],
    [PLAY_IDS.moreDropdown, dropdown],
  ]);
  const fbDoc = makeEventDoc({
    body,
    getElementById: (id: string) => ids.get(id) ?? null,
    createElement: () => new FakeEl(),
  });
  const fb = bindFeedbackChrome({
    doc: fbDoc,
    location: { href: 'https://t/play', pathname: '/play', search: '' },
    storage: null,
  });
  assert.equal(dropdown.children[0], infoBtn);
  assert.equal(dropdown.children.at(-1), leaveInMenu, 'Leave Game must stay at the bottom of #more-dropdown');
  assert.equal(dropdown.children.length, 3);
  fb.dispose();

  for (const relPath of ['shared/roms/native-pause.ts', 'web/play/contextual-reset-v2.ts']) {
    const content = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.ok(content.split('\n').length <= 500, `${relPath} must be <= 500 LOC`);
    assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false, `${relPath} window.*`);
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false, `${relPath} innerHTML`);
    assert.equal(/\.style\b|style\s*=/.test(content), false, `${relPath} inline style`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false, `${relPath} explicit any`);
  }
});
