import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatEffectiveDelayText } from '../../web/play/auto-delay.ts';
import { enhanceCustomSelect, mountPlayCustomSelects } from '../../web/play/custom-select.ts';
import { mountLobbyTabs } from '../../web/play/lobby-tabs-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  DESKTOP_RES_STORAGE_KEY,
  mountDesktopResolutionControl,
  type ResDocLike,
} from '../../web/play/resolution-setting.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface MiniEvent {
  readonly type?: string;
  readonly target?: MiniNode | null;
  readonly relatedTarget?: MiniNode | null;
  readonly newState?: string;
  readonly key?: string;
  readonly stopPropagation?: () => void;
  readonly preventDefault?: () => void;
}

class MiniNode {
  readonly attrs = new Map<string, string>();
  readonly children: MiniNode[] = [];
  readonly listeners = new Map<string, Array<(ev: MiniEvent) => void>>();
  parentElement: MiniNode | null = null;
  className = '';
  textContent: string | null = '';
  hidden = false;
  disabled = false;
  type = '';
  tabIndex = 0;
  value = '';
  htmlFor = '';
  selected = false;
  focusCalls = 0;
  onFocus?: (node: MiniNode) => void;
  readonly classList = {
    add: (...tokens: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const t of tokens) s.add(t);
      this.className = [...s].join(' ');
    },
    remove: (...tokens: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const t of tokens) s.delete(t);
      this.className = [...s].join(' ');
    },
    toggle: (token: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force ?? !s.has(token);
      if (next) s.add(token);
      else s.delete(token);
      this.className = [...s].join(' ');
      return next;
    },
    contains: (token: string) => this.className.split(/\s+/).filter(Boolean).includes(token),
  };
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    if (v) this.attrs.set('id', v);
    else this.attrs.delete('id');
  }
  get options(): MiniNode[] {
    return this.children.filter((c) => c.tag === 'option');
  }
  get selectedIndex(): number {
    const idx = this.options.findIndex((o) => o.value === this.value);
    return idx >= 0 ? idx : 0;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }
  append(...nodes: MiniNode[]): void {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
      if (this.tag === 'select' && n.tag === 'option' && n.selected) this.value = n.value;
    }
  }
  appendChild(node: MiniNode): MiniNode {
    this.append(node);
    return node;
  }
  replaceChildren(...nodes: MiniNode[]): void {
    this.children.length = 0;
    this.append(...nodes);
  }
  insertBefore(node: MiniNode, ref: MiniNode | null): MiniNode {
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx < 0) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return node;
  }
  after(...nodes: MiniNode[]): void {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.children.indexOf(this);
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i]!;
      n.parentElement = parent;
      if (idx < 0) parent.children.push(n);
      else parent.children.splice(idx + 1 + i, 0, n);
    }
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(node: MiniNode | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  focus(): void {
    this.focusCalls += 1;
    this.onFocus?.(this);
  }
  closest(sel: string): MiniNode | null {
    if (sel.startsWith('#') && this.id === sel.slice(1)) return this;
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    if (cls && this.classList.contains(cls)) return this;
    return this.parentElement?.closest(sel) ?? null;
  }
  querySelector(sel: string): MiniNode | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): MiniNode[] {
    const matches = (n: MiniNode): boolean => {
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      const tagAttr = /^([a-z0-9-]+)\[([^=\]]+)="([^"]+)"\]$/i.exec(sel);
      if (tagAttr) {
        return n.tag === tagAttr[1]!.toLowerCase() && n.getAttribute(tagAttr[2]!) === tagAttr[3]!;
      }
      const m = /^(\.[a-z0-9_.-]+)(?:\[([^=\]]+)(?:="([^"]+)")?\])?$/i.exec(sel);
      if (m) {
        const classes = m[1]!.split('.').filter(Boolean);
        if (!classes.every((c) => n.classList.contains(c))) return false;
        if (!m[2]) return true;
        return m[3] !== undefined ? n.getAttribute(m[2]) === m[3] : n.getAttribute(m[2]) !== null;
      }
      if (sel.startsWith('.')) {
        return sel
          .split('.')
          .filter(Boolean)
          .every((c) => n.classList.contains(c));
      }
      return false;
    };
    const out: MiniNode[] = [];
    for (const c of this.children) {
      if (matches(c)) out.push(c);
      out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    const type = ev.type ?? 'change';
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn({ target: this, stopPropagation: () => {}, preventDefault: () => {}, ...ev });
    }
    return true;
  }
}

class MiniSelect extends MiniNode {}
class MiniButton extends MiniNode {}

function createMiniDoc() {
  const byId = new Map<string, MiniNode>();
  const root = new MiniNode('body');
  let activeNode: MiniNode | null = null;
  // SAFETY: bare Document stub supplying DOM methods for custom-select and lobby-tabs unit tests.
  const doc = Object.assign(Object.create(null) satisfies object as Document, {
    activeElement: null,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => {
      const node = tag === 'button' ? new MiniButton(tag) : tag === 'select' ? new MiniSelect(tag) : new MiniNode(tag);
      node.onFocus = (n) => {
        activeNode = n;
      };
      return node;
    },
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: (t: string, fn: (ev: MiniEvent) => void) => root.addEventListener(t, fn),
    removeEventListener: (t: string, fn: (ev: MiniEvent) => void) => root.removeEventListener(t, fn),
  });
  Object.defineProperty(doc, 'activeElement', { get: () => activeNode });
  return { doc, byId, root };
}

test('formatEffectiveDelayText uses plain numbers without f suffix', () => {
  assert.equal(formatEffectiveDelayText(true, 2, 2, 'rollback'), 'Auto (2)');
  assert.equal(formatEffectiveDelayText(false, 2, 5, 'classic'), 'Fixed (5)');
  assert.equal(formatEffectiveDelayText(true, 2, 2, 'streaming'), '');
});

test('enhanceCustomSelect renders Style 1 trigger + subtitles, syncs selection, closes on Escape, and disposes', () => {
  const prevElem = globalThis.HTMLElement;
  const prevBtn = globalThis.HTMLButtonElement;
  const prevSel = globalThis.HTMLSelectElement;
  const prevNode = globalThis.Node;
  const prevEl = globalThis.Element;
  Reflect.set(globalThis, 'HTMLElement', MiniNode);
  Reflect.set(globalThis, 'HTMLButtonElement', MiniButton);
  Reflect.set(globalThis, 'HTMLSelectElement', MiniSelect);
  Reflect.set(globalThis, 'Node', MiniNode);
  Reflect.set(globalThis, 'Element', MiniNode);

  try {
    const { doc, byId, root } = createMiniDoc();
    const row = new MiniNode('div');
    const sel = new MiniSelect('select');
    sel.setAttribute('id', PLAY_IDS.modeSelect);
    for (const [val, label] of [
      ['rollback', 'Rollback'],
      ['classic', 'Classic'],
      ['streaming', 'Streaming'],
    ] as const) {
      const opt = new MiniNode('option');
      opt.value = val;
      opt.textContent = label;
      sel.append(opt);
    }
    sel.value = 'rollback';
    row.append(sel);
    root.append(row);
    byId.set(PLAY_IDS.modeSelect, sel);

    const handle = mountPlayCustomSelects(doc);
    const wrapper = row.querySelector('.kn-cselect')!;
    const trigger = wrapper.querySelector('.kn-cselect-trigger')!;
    const popover = wrapper.querySelector('.kn-cselect-popover')!;
    assert.equal(trigger.querySelector('.kn-cselect-label')?.textContent, 'Rollback');
    assert.equal(popover.hidden, true);
    assert.equal(popover.querySelectorAll('.kn-cselect-option').length, 3);
    assert.equal(popover.querySelectorAll('.kn-cselect-sub')[0]?.textContent, 'Low-latency rollback netplay');

    // Open popover, select Classic, verify select value and change event
    let changeEvents = 0;
    sel.addEventListener('change', () => {
      changeEvents += 1;
    });
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    assert.equal(wrapper.classList.contains('is-open'), true);

    const classicBtn = popover.querySelectorAll('.kn-cselect-option')[1]!;
    popover.dispatchEvent({ type: 'click', target: classicBtn });
    assert.equal(sel.value, 'classic');
    assert.equal(changeEvents, 1);
    assert.equal(popover.hidden, true);
    assert.equal(trigger.querySelector('.kn-cselect-label')?.textContent, 'Classic');

    // Escape closes open popover and stops propagation
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    let docEscStopped = false;
    let docEscPrevented = false;
    root.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      stopPropagation: () => {
        docEscStopped = true;
      },
      preventDefault: () => {
        docEscPrevented = true;
      },
    });
    assert.equal(popover.hidden, true);
    assert.equal(docEscStopped, true);
    assert.equal(docEscPrevented, true);

    // ArrowDown / ArrowUp navigation focuses options and skips disabled items
    const optsBtns = popover.querySelectorAll('.kn-cselect-option');
    optsBtns[1]!.disabled = true;
    trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(popover.hidden, false);
    assert.equal(doc.activeElement, optsBtns[0]);
    trigger.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(popover.hidden, true);

    optsBtns[1]!.disabled = false;
    sel.value = 'rollback';
    sel.dispatchEvent({ type: 'kn-select-sync' });
    trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    const freshBtns = popover.querySelectorAll('.kn-cselect-option');
    assert.equal(doc.activeElement, freshBtns[0]);
    popover.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(doc.activeElement, freshBtns[1]);
    popover.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    assert.equal(doc.activeElement, freshBtns[0]);
    let endPrevented = false;
    popover.dispatchEvent({
      type: 'keydown',
      key: 'End',
      preventDefault: () => {
        endPrevented = true;
      },
    });
    assert.equal(endPrevented, true);
    assert.equal(doc.activeElement, freshBtns[2]);
    let homePrevented = false;
    popover.dispatchEvent({
      type: 'keydown',
      key: 'Home',
      preventDefault: () => {
        homePrevented = true;
      },
    });
    assert.equal(homePrevented, true);
    assert.equal(doc.activeElement, freshBtns[0]);

    // Escape on popover stops propagation & refocuses trigger; Tab closes without refocusing trigger
    let popEscStopped = false;
    const triggerNode = trigger instanceof MiniNode ? trigger : null;
    assert.ok(triggerNode);
    const focusBeforeEsc = triggerNode.focusCalls;
    popover.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      stopPropagation: () => {
        popEscStopped = true;
      },
    });
    assert.equal(popEscStopped, true);
    assert.equal(popover.hidden, true);
    assert.equal(triggerNode.focusCalls, focusBeforeEsc + 1);

    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    const focusBeforeTab = triggerNode.focusCalls;
    popover.dispatchEvent({ type: 'keydown', key: 'Tab' });
    assert.equal(popover.hidden, true);
    assert.equal(triggerNode.focusCalls, focusBeforeTab);

    // focusout outside wrapper closes, inside wrapper stays open
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    wrapper.dispatchEvent({ type: 'focusout', relatedTarget: popover.querySelectorAll('.kn-cselect-option')[0]! });
    assert.equal(popover.hidden, false);
    wrapper.dispatchEvent({ type: 'focusout', relatedTarget: new MiniNode('button') });
    assert.equal(popover.hidden, true);

    // Outside pointerdown closes, inside pointerdown keeps open
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    root.dispatchEvent({ type: 'pointerdown', target: trigger });
    assert.equal(popover.hidden, false);
    root.dispatchEvent({ type: 'pointerdown', target: new MiniNode('div') });
    assert.equal(popover.hidden, true);

    // disabled sync via kn-select-sync closes open popover and disables trigger
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    sel.disabled = true;
    sel.dispatchEvent({ type: 'kn-select-sync' });
    assert.equal(triggerNode.disabled, true);
    assert.equal(wrapper.classList.contains('is-disabled'), true);
    assert.equal(popover.hidden, true);
    sel.disabled = false;
    sel.dispatchEvent({ type: 'kn-select-sync' });
    assert.equal(triggerNode.disabled, false);

    // Spectator hidden state on select propagates to wrapper
    sel.hidden = true;
    sel.dispatchEvent({ type: 'kn-select-sync' });
    assert.equal(wrapper.hidden, true);

    // Standalone enhanceCustomSelect disposal restores select
    handle.dispose();
    assert.equal(row.querySelector('.kn-cselect'), null);
    const subRow = doc.createElement('div');
    const sel2 = doc.createElement('select');
    const opt2 = doc.createElement('option');
    opt2.value = '1';
    opt2.textContent = '1';
    sel2.append(opt2);
    subRow.append(sel2);
    const subHandle = enhanceCustomSelect(doc, sel2);
    assert.ok(subRow.querySelector('.kn-cselect'));
    subHandle.dispose();
    assert.equal(subRow.querySelector('.kn-cselect'), null);
  } finally {
    Reflect.set(globalThis, 'HTMLElement', prevElem);
    Reflect.set(globalThis, 'HTMLButtonElement', prevBtn);
    Reflect.set(globalThis, 'HTMLSelectElement', prevSel);
    Reflect.set(globalThis, 'Node', prevNode);
    Reflect.set(globalThis, 'Element', prevEl);
  }
});

test('enhanceCustomSelect wires <label for>, #more-dropdown toggle close, and MutationObserver option sync', () => {
  const prevElem = globalThis.HTMLElement;
  const prevBtn = globalThis.HTMLButtonElement;
  const prevSel = globalThis.HTMLSelectElement;
  const prevNode = globalThis.Node;
  const prevEl = globalThis.Element;
  const prevMO = globalThis.MutationObserver;
  class FakeMutationObserver {
    static lastCb: (() => void) | null = null;
    constructor(cb: () => void) {
      FakeMutationObserver.lastCb = cb;
    }
    observe(): void {}
    disconnect(): void {}
  }
  Reflect.set(globalThis, 'HTMLElement', MiniNode);
  Reflect.set(globalThis, 'HTMLButtonElement', MiniButton);
  Reflect.set(globalThis, 'HTMLSelectElement', MiniSelect);
  Reflect.set(globalThis, 'Node', MiniNode);
  Reflect.set(globalThis, 'Element', MiniNode);
  Reflect.set(globalThis, 'MutationObserver', FakeMutationObserver);

  try {
    const { doc, root } = createMiniDoc();
    const moreMenu = new MiniNode('div');
    moreMenu.id = PLAY_IDS.moreDropdown;
    const label = new MiniNode('label');
    label.setAttribute('for', PLAY_IDS.vgpVisibilitySelect);
    label.textContent = 'Touch:';
    const sel = doc.createElement('select');
    sel.id = PLAY_IDS.vgpVisibilitySelect;
    for (const [val, txt] of [
      ['auto', 'Auto'],
      ['show', 'Show'],
    ] as const) {
      const o = doc.createElement('option');
      o.value = val;
      o.textContent = txt;
      sel.append(o);
    }
    sel.value = 'auto';
    moreMenu.append(label, sel instanceof MiniNode ? sel : new MiniNode('select'));
    root.append(moreMenu);

    const handle = enhanceCustomSelect(doc, sel);
    const wrapper = moreMenu.querySelector('.kn-cselect')!;
    const trigger = wrapper.querySelector('.kn-cselect-trigger')!;
    const popover = wrapper.querySelector('.kn-cselect-popover')!;
    assert.equal(trigger.getAttribute('aria-label'), 'Touch:');

    // Clicking <label for="..."> prevents default, focuses trigger, and toggles popover
    let labelPrevented = false;
    label.dispatchEvent({
      type: 'click',
      preventDefault: () => {
        labelPrevented = true;
      },
    });
    assert.equal(labelPrevented, true);
    assert.equal(doc.activeElement, trigger);
    assert.equal(popover.hidden, false);

    // #more-dropdown toggle closed resets open popover
    moreMenu.dispatchEvent({ type: 'toggle', newState: 'closed' });
    assert.equal(popover.hidden, true);

    // MutationObserver rebuilds options when <select> children change
    const optHide = doc.createElement('option');
    optHide.value = 'hide';
    optHide.textContent = 'Hide';
    sel.append(optHide);
    FakeMutationObserver.lastCb?.();
    assert.equal(popover.querySelectorAll('.kn-cselect-option').length, 3);

    // Programmatic value update + kn-select-sync (as in syncVgpSel) updates trigger label
    sel.value = 'hide';
    if (sel instanceof MiniNode) sel.dispatchEvent({ type: 'kn-select-sync' });
    assert.equal(trigger.querySelector('.kn-cselect-label')?.textContent, 'Hide');

    handle.dispose();
  } finally {
    Reflect.set(globalThis, 'HTMLElement', prevElem);
    Reflect.set(globalThis, 'HTMLButtonElement', prevBtn);
    Reflect.set(globalThis, 'HTMLSelectElement', prevSel);
    Reflect.set(globalThis, 'Node', prevNode);
    Reflect.set(globalThis, 'Element', prevEl);
    Reflect.set(globalThis, 'MutationObserver', prevMO);
  }
});

test('mountLobbyTabs switches tabs, manages ARIA/hidden, toggles ROM collapse, and checks play-v2.html tabs', () => {
  const prevElem = globalThis.HTMLElement;
  Reflect.set(globalThis, 'HTMLElement', MiniNode);
  try {
    const { doc, byId, root } = createMiniDoc();
    const romCard = new MiniNode('div');
    romCard.className = 'card-section kn-rom-card';
    const romLib = new MiniNode('div');
    const activeRom = new MiniNode('div');
    activeRom.className = 'rom-library-item active';
    romLib.append(activeRom);
    const mismatch = new MiniNode('div');
    mismatch.hidden = true;
    romCard.append(romLib, mismatch);
    byId.set(PLAY_IDS.romLibrary, romLib);
    byId.set(PLAY_IDS.romMismatch, mismatch);

    const tabsWrap = new MiniNode('div');
    const panelsWrap = new MiniNode('div');
    for (const id of ['play', 'matches', 'settings'] as const) {
      const tab = new MiniNode('button');
      tab.className = id === 'play' ? 'kn-lobby-tab is-active' : 'kn-lobby-tab';
      tab.setAttribute('data-lobby-tab', id);
      tabsWrap.append(tab);

      const panel = new MiniNode('div');
      panel.className = 'kn-lobby-panel';
      panel.setAttribute('data-lobby-panel', id);
      panel.hidden = id !== 'play';
      panelsWrap.append(panel);
    }
    root.append(romCard, tabsWrap, panelsWrap);

    const handle = mountLobbyTabs(doc);
    assert.equal(romCard.classList.contains('kn-rom-collapsed'), true);
    const toggleBtn = romCard.querySelector('.kn-rom-toggle-btn')!;
    assert.equal(toggleBtn.hidden, false);
    assert.equal(toggleBtn.textContent, 'Change ROM');
    toggleBtn.dispatchEvent({ type: 'click' });
    assert.equal(romCard.classList.contains('kn-rom-collapsed'), false);
    assert.equal(toggleBtn.textContent, 'Done');

    // Switching active ROM while Change ROM is expanded collapses the ROM card back cleanly
    activeRom.textContent = 'Smash Remix 1.5.2.z64';
    handle.syncRomCompact();
    assert.equal(romCard.classList.contains('kn-rom-collapsed'), true);
    assert.equal(toggleBtn.textContent, 'Change ROM');

    const [playTab, matchesTab, settingsTab] = tabsWrap.children;
    const [playPanel, matchesPanel, settingsPanel] = panelsWrap.children;
    matchesTab!.dispatchEvent({ type: 'click' });
    assert.deepEqual([playPanel!.hidden, matchesPanel!.hidden, settingsPanel!.hidden], [true, false, true]);
    assert.equal(matchesTab!.getAttribute('aria-selected'), 'true');
    assert.equal(playTab!.getAttribute('aria-selected'), 'false');

    settingsTab!.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    assert.equal(playPanel!.hidden, false);
    assert.equal(settingsPanel!.hidden, true);

    handle.dispose();
    assert.equal(romCard.classList.contains('kn-rom-collapsed'), false);
  } finally {
    Reflect.set(globalThis, 'HTMLElement', prevElem);
  }

  const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
  assert.doesNotMatch(html, /<option value="\d+">\d+f<\/option>/);
});

test('enhanceCustomSelect enforces mutual exclusion, XSS literal text, empty-option safety, and resolution sync/dispose', () => {
  const prevDoc = globalThis.Document;
  const prevElem = globalThis.HTMLElement;
  const prevBtn = globalThis.HTMLButtonElement;
  const prevSel = globalThis.HTMLSelectElement;
  const prevNode = globalThis.Node;
  const prevEl = globalThis.Element;
  const MiniDoc = class {};
  Reflect.set(globalThis, 'Document', MiniDoc);
  Reflect.set(globalThis, 'HTMLElement', MiniNode);
  Reflect.set(globalThis, 'HTMLButtonElement', MiniButton);
  Reflect.set(globalThis, 'HTMLSelectElement', MiniSelect);
  Reflect.set(globalThis, 'Node', MiniNode);
  Reflect.set(globalThis, 'Element', MiniNode);

  try {
    const { doc, byId, root } = createMiniDoc();
    Object.setPrototypeOf(doc, MiniDoc.prototype);

    // 1. Multiple .kn-cselect mutual exclusion + XSS literal escaping in label, value, subtitle
    const rowA = new MiniNode('div');
    const selA = doc.createElement('select');
    selA.id = 'sel-a';
    const xssPayload = '<img src=x onerror=alert(1)>';
    const optA = doc.createElement('option');
    optA.value = xssPayload;
    optA.textContent = xssPayload;
    selA.append(optA);
    selA.value = xssPayload;
    rowA.append(selA instanceof MiniNode ? selA : new MiniNode('select'));

    const rowB = new MiniNode('div');
    const selB = doc.createElement('select');
    selB.id = 'sel-b';
    const optB = doc.createElement('option');
    optB.value = 'b1';
    optB.textContent = 'Option B1';
    selB.append(optB);
    selB.value = 'b1';
    rowB.append(selB instanceof MiniNode ? selB : new MiniNode('select'));

    // 2. 0-option select + dynamic clear
    const rowEmpty = new MiniNode('div');
    const selEmpty = doc.createElement('select');
    selEmpty.id = 'sel-empty';
    rowEmpty.append(selEmpty instanceof MiniNode ? selEmpty : new MiniNode('select'));

    root.append(rowA, rowB, rowEmpty);

    const hA = enhanceCustomSelect(doc, selA, { subtitles: { [xssPayload]: '<b>Sub</b>' } });
    const hB = enhanceCustomSelect(doc, selB);
    const hEmpty = enhanceCustomSelect(doc, selEmpty);

    const wrapA = rowA.querySelector('.kn-cselect')!;
    const trigA = wrapA.querySelector('.kn-cselect-trigger')!;
    const popA = wrapA.querySelector('.kn-cselect-popover')!;
    assert.equal(trigA.querySelector('.kn-cselect-label')?.textContent, xssPayload);
    assert.equal(popA.querySelector('.kn-cselect-option-title')?.textContent, xssPayload);
    assert.equal(popA.querySelector('.kn-cselect-sub')?.textContent, '<b>Sub</b>');
    assert.equal(popA.querySelector('img'), null);
    assert.equal(popA.querySelector('b'), null);

    const wrapB = rowB.querySelector('.kn-cselect')!;
    const trigB = wrapB.querySelector('.kn-cselect-trigger')!;
    const popB = wrapB.querySelector('.kn-cselect-popover')!;

    // Opening B closes A; Escape only closes B
    trigA.dispatchEvent({ type: 'click' });
    assert.equal(popA.hidden, false);
    trigB.dispatchEvent({ type: 'click' });
    assert.equal(popA.hidden, true);
    assert.equal(popB.hidden, false);
    root.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(popB.hidden, true);
    assert.equal(popA.hidden, true);

    // Empty select opens without throwing and keeps empty label
    const wrapEmpty = rowEmpty.querySelector('.kn-cselect')!;
    const trigEmpty = wrapEmpty.querySelector('.kn-cselect-trigger')!;
    assert.equal(trigEmpty.querySelector('.kn-cselect-label')?.textContent, '');
    trigEmpty.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    assert.equal(wrapEmpty.classList.contains('is-open'), true);
    root.dispatchEvent({ type: 'pointerdown', target: new MiniNode('div') });
    assert.equal(wrapEmpty.classList.contains('is-open'), false);

    // Dynamic clear of options on selA resets popover & label cleanly
    selA.replaceChildren();
    selA.dispatchEvent(new Event('kn-select-sync'));
    assert.equal(popA.querySelectorAll('.kn-cselect-option').length, 0);
    assert.equal(trigA.querySelector('.kn-cselect-label')?.textContent, '');

    // 3. mountDesktopResolutionControl restores factor into custom-select label and cleans up on dispose
    const anchor = new MiniNode('div');
    anchor.id = PLAY_IDS.inputPredictorSetting;
    byId.set(PLAY_IDS.inputPredictorSetting, anchor);
    root.append(anchor);
    const store = new Map<string, string>([[DESKTOP_RES_STORAGE_KEY, '3']]);
    const resDoc: ResDocLike<MiniNode> = Object.assign(Object.create(MiniDoc.prototype) satisfies object, {
      createElement: (tag: string) =>
        tag === 'button' ? new MiniButton(tag) : tag === 'select' ? new MiniSelect(tag) : new MiniNode(tag),
      createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
      querySelector: (sel: string) => root.querySelector(sel),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
      addEventListener: (t: string, fn: (ev: MiniEvent) => void) => root.addEventListener(t, fn),
      removeEventListener: (t: string, fn: (ev: MiniEvent) => void) => root.removeEventListener(t, fn),
      getElementById: (id: string) => byId.get(id) ?? null,
    });
    const resCtrl = mountDesktopResolutionControl({
      doc: resDoc,
      anchor,
      desktopSupported: true,
      storage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => void store.set(k, v),
      },
    });
    const resCard = root.querySelector('.kn-res-setting');
    assert.ok(resCard);
    const resWrap = resCard.querySelector('.kn-cselect')!;
    assert.equal(resWrap.querySelector('.kn-cselect-label')?.textContent, '3× (960×720)');
    resCtrl.dispose();
    assert.equal(root.querySelector('.kn-res-setting'), null);
    assert.equal(root.querySelector('.kn-cselect .kn-res-select'), null);

    hA.dispose();
    hB.dispose();
    hEmpty.dispose();
  } finally {
    Reflect.set(globalThis, 'Document', prevDoc);
    Reflect.set(globalThis, 'HTMLElement', prevElem);
    Reflect.set(globalThis, 'HTMLButtonElement', prevBtn);
    Reflect.set(globalThis, 'HTMLSelectElement', prevSel);
    Reflect.set(globalThis, 'Node', prevNode);
    Reflect.set(globalThis, 'Element', prevEl);
  }
});

test('enhanceCustomSelect closes when hidden and keeps popover open across internal pointerdown focusout', () => {
  const prevElem = globalThis.HTMLElement;
  const prevBtn = globalThis.HTMLButtonElement;
  const prevSel = globalThis.HTMLSelectElement;
  const prevNode = globalThis.Node;
  const prevEl = globalThis.Element;
  Reflect.set(globalThis, 'HTMLElement', MiniNode);
  Reflect.set(globalThis, 'HTMLButtonElement', MiniButton);
  Reflect.set(globalThis, 'HTMLSelectElement', MiniSelect);
  Reflect.set(globalThis, 'Node', MiniNode);
  Reflect.set(globalThis, 'Element', MiniNode);

  try {
    const { doc, root } = createMiniDoc();
    const row = new MiniNode('div');
    const sel = doc.createElement('select');
    for (const [val, txt] of [
      ['1', '1'],
      ['2', '2'],
    ] as const) {
      const opt = doc.createElement('option');
      opt.value = val;
      opt.textContent = txt;
      sel.append(opt);
    }
    sel.value = '1';
    assert.ok(sel instanceof MiniNode);
    row.append(sel);
    root.append(row);

    const handle = enhanceCustomSelect(doc, sel);
    const wrapper = row.querySelector('.kn-cselect')!;
    const trigger = wrapper.querySelector('.kn-cselect-trigger')!;
    const popover = wrapper.querySelector('.kn-cselect-popover')!;

    // Bug 1: hiding the native <select> while open must close the popover and stop swallowing Escape
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(wrapper.classList.contains('is-open'), true);
    sel.hidden = true;
    sel.dispatchEvent(new Event('kn-select-sync'));
    assert.equal(wrapper.hidden, true);
    assert.equal(wrapper.classList.contains('is-open'), false);
    assert.equal(popover.hidden, true);

    let escStopped = false;
    root.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      stopPropagation: () => {
        escStopped = true;
      },
    });
    assert.equal(escStopped, false);

    // Bug 2: pointerdown inside popover (e.g. scrollbar/padding) followed by focusout(relatedTarget=null) must keep popover open
    sel.hidden = false;
    sel.dispatchEvent(new Event('kn-select-sync'));
    trigger.dispatchEvent({ type: 'click' });
    assert.equal(popover.hidden, false);
    root.dispatchEvent({ type: 'pointerdown', target: popover });
    wrapper.dispatchEvent({ type: 'focusout', relatedTarget: null });
    assert.equal(popover.hidden, false);
    assert.equal(wrapper.classList.contains('is-open'), true);

    handle.dispose();
  } finally {
    Reflect.set(globalThis, 'HTMLElement', prevElem);
    Reflect.set(globalThis, 'HTMLButtonElement', prevBtn);
    Reflect.set(globalThis, 'HTMLSelectElement', prevSel);
    Reflect.set(globalThis, 'Node', prevNode);
    Reflect.set(globalThis, 'Element', prevEl);
  }
});
