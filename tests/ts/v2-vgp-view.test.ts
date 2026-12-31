import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import {
  N64_BTN_A,
  N64_BTN_B,
  N64_BTN_START,
  N64_BTN_Z,
  VGP_C_AXIS_MAX,
  type VgpRect,
} from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
import { VgpModel } from '../../web/ui/virtual-gamepad/vgp-model.ts';
import { N64_STICK_MAX, SVG_STICK_CENTER } from '../../web/ui/virtual-gamepad/vgp-stick.ts';
import { createSabInputSink, mountVgpView, VGP_OVERLAY_ID } from '../../web/ui/virtual-gamepad/vgp-view.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

class FakeClassList {
  private readonly tokens = new Set<string>();
  setFromString(className: string): void {
    this.tokens.clear();
    for (const part of className.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
  toString(): string {
    return [...this.tokens].join(' ');
  }
}

class FakeDomNode extends EventTarget {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly classList = new FakeClassList();
  readonly children: FakeDomNode[] = [];
  parentElement: FakeDomNode | null = null;
  onBubbleToDoc: ((ev: Event) => void) | null = null;
  readonly capturedPointers: number[] = [];
  id = '';
  hidden = false;
  tabIndex = 0;
  type = '';
  textContent: string | null = '';
  rect: VgpRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  borderRadius = '0px';

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
  }
  get className(): string {
    return this.classList.toString();
  }
  set className(value: string) {
    this.classList.setFromString(value);
    this.attrs.set('class', value);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'id') this.id = value;
    if (name === 'class') this.classList.setFromString(value);
  }
  getAttribute(name: string): string | null {
    return name === 'class' ? this.className || null : name === 'id' ? this.id || null : (this.attrs.get(name) ?? null);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.classList.setFromString('');
  }
  appendChild<T extends FakeDomNode>(child: T): T {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeDomNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  getBoundingClientRect(): VgpRect {
    return this.rect;
  }
  setPointerCapture(pointerId: number): void {
    this.capturedPointers.push(pointerId);
  }
  override dispatchEvent(ev: Event): boolean {
    const res = super.dispatchEvent(ev);
    if (ev.bubbles) {
      if (this.parentElement) this.parentElement.dispatchEvent(ev);
      else this.onBubbleToDoc?.(ev);
    }
    return res;
  }
  findByClass(className: string): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    for (const child of this.children) {
      if (child.classList.contains(className)) out.push(child);
      out.push(...child.findByClass(className));
    }
    return out;
  }
}

class FakePointerEvent extends Event {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly clientX: number;
  readonly clientY: number;
  private readonly customTarget: EventTarget | null;

  constructor(
    type: string,
    pointerId: number,
    clientX: number,
    clientY: number,
    target: EventTarget | null = null,
    pointerType = 'mouse',
  ) {
    super(type, { bubbles: true, cancelable: true });
    this.pointerId = pointerId;
    this.pointerType = pointerType;
    this.clientX = clientX;
    this.clientY = clientY;
    this.customTarget = target;
  }
  override get target(): EventTarget | null {
    return this.customTarget;
  }
}

class FakeTouchEvent extends Event {
  readonly changedTouches: ReadonlyArray<{
    readonly identifier: number;
    readonly clientX: number;
    readonly clientY: number;
    readonly target?: EventTarget | null;
  }>;

  constructor(
    type: string,
    changedTouches: ReadonlyArray<{
      readonly identifier: number;
      readonly clientX: number;
      readonly clientY: number;
      readonly target?: EventTarget | null;
    }>,
  ) {
    super(type, { bubbles: true, cancelable: true });
    this.changedTouches = changedTouches;
  }
}

function makeRect(left: number, top: number, width: number, height: number): VgpRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function asFakeNode(node: EventTarget | null): FakeDomNode {
  assert.ok(node instanceof FakeDomNode, 'expected FakeDomNode');
  return node;
}

interface ListenerCounts {
  readonly doc: number;
  readonly win: number;
}

function createFakeDomEnv() {
  const docListeners = new Map<string, Set<(ev: Event) => void>>();
  const winListeners = new Map<string, Set<(ev: Event) => void>>();
  const body = new FakeDomNode('body');
  const documentElement = new FakeDomNode('html');
  documentElement.rect = makeRect(0, 0, 390, 844);
  let hidden = false;

  const prevElement = globalThis.Element;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;

  Reflect.set(globalThis, 'Element', FakeDomNode);
  // SAFETY: captures global blur/resize listeners for deterministic test dispatch and cleanup.
  globalThis.addEventListener = ((type: string, fn: (ev: Event) => void) => {
    const set = winListeners.get(type) ?? new Set<(ev: Event) => void>();
    set.add(fn);
    winListeners.set(type, set);
  }) as typeof globalThis.addEventListener;
  // SAFETY: removes global listeners captured by the test double above.
  globalThis.removeEventListener = ((type: string, fn: (ev: Event) => void) => {
    winListeners.get(type)?.delete(fn);
  }) as typeof globalThis.removeEventListener;

  // SAFETY: test double providing exact Document members accessed by vgp-view.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      documentElement,
      get hidden(): boolean {
        return hidden;
      },
      set hidden(val: boolean) {
        hidden = val;
      },
      createElement: (tag: string): FakeDomNode => new FakeDomNode(tag),
      createElementNS: (_ns: string, tag: string): FakeDomNode => new FakeDomNode(tag),
      addEventListener(type: string, fn: (ev: Event) => void): void {
        const set = docListeners.get(type) ?? new Set<(ev: Event) => void>();
        set.add(fn);
        docListeners.set(type, set);
      },
      removeEventListener(type: string, fn: (ev: Event) => void): void {
        docListeners.get(type)?.delete(fn);
      },
    }),
  );

  body.onBubbleToDoc = (ev: Event): void => docListeners.get(ev.type)?.forEach((fn) => fn(ev));
  return {
    doc,
    setHidden: (val: boolean): void => void (hidden = val),
    emitDocEvent: (type: string, ev: Event = new Event(type)): void => {
      for (const fn of docListeners.get(type) ?? []) fn(ev);
    },
    emitWinEvent: (type: string): void => {
      const ev = new Event(type);
      for (const fn of winListeners.get(type) ?? []) fn(ev);
    },
    listenerCounts: (): ListenerCounts => {
      let docCount = 0;
      for (const s of docListeners.values()) docCount += s.size;
      let winCount = 0;
      for (const s of winListeners.values()) winCount += s.size;
      return { doc: docCount, win: winCount };
    },
    restore(): void {
      if (prevElement === undefined) Reflect.deleteProperty(globalThis, 'Element');
      else globalThis.Element = prevElement;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    },
  };
}

test('vgp-view handles multi-touch stick + buttons + opposing C-buttons + slide-off + cancel/visibility/hide', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const writer = new InputSabWriter(sab);
  const model = new VgpModel({ hasCoarsePointer: true, maxTouchPoints: 5 });
  const view = mountVgpView({
    doc: env.doc,
    model,
    sink: createSabInputSink(writer),
    getComputedStyle: (el) => ({ borderTopLeftRadius: asFakeNode(el).borderRadius }),
  });

  try {
    const rootNode = asFakeNode(view.root);
    assert.equal(rootNode.id, VGP_OVERLAY_ID);
    const vgpButtons = rootNode.findByClass('vgp-btn');
    assert.ok(vgpButtons.length > 0);
    assert.equal(
      vgpButtons.every((b) => b.tagName === 'DIV' && b.getAttribute('role') === 'button'),
      true,
      'all VGP buttons must be <div role="button"> matching v1 (no <button>)',
    );
    assert.equal(rootNode.findByClass('vgp-stick-gate').length, 0, 'no extra stick-gate SVG circle');
    const sh = rootNode.findByClass('vgp-shoulders')[0]!.children.map((c) => c.getAttribute('data-vgp-group'));
    assert.deepEqual([rootNode.findByClass('vgp-shoulder-slot').length, sh], [0, ['l', null, 'r']]);
    assert.ok(!vgpButtons.some((b) => b.tabIndex === -1));
    const stickNode = asFakeNode(view.stickZone);
    stickNode.rect = makeRect(20, 500, 120, 120);

    const btnSpecs: readonly (readonly [string, VgpRect, string])[] = [
      ['vgp-a', makeRect(300, 540, 50, 50), '25px'],
      ['vgp-b', makeRect(240, 500, 50, 50), '25px'],
      ['vgp-cu', makeRect(270, 380, 30, 30), '15px'],
      ['vgp-cd', makeRect(270, 440, 30, 30), '15px'],
      ['vgp-cl', makeRect(240, 410, 30, 30), '15px'],
      ['vgp-cr', makeRect(305, 410, 30, 30), '15px'],
    ];
    for (const node of rootNode.findByClass('vgp-btn')) {
      for (const [cls, rect, radius] of btnSpecs) {
        if (node.classList.contains(cls)) {
          node.rect = rect;
          node.borderRadius = radius;
        }
      }
    }
    const zCopies = rootNode.findByClass('vgp-z');
    zCopies[0]!.rect = makeRect(260, 620, 48, 32);
    zCopies[0]!.borderRadius = '8px';
    const startCopies = rootNode.findByClass('vgp-start');
    startCopies[0]!.rect = makeRect(170, 740, 48, 28);
    startCopies[0]!.borderRadius = '14px';

    // Simultaneous multi-touch: A + Stick + Z + C-Up; then slide off all buttons releases A.
    const aBtn0 = rootNode.findByClass('vgp-a')[0]!;
    let aReads = 0;
    aBtn0.getBoundingClientRect = () => ((aReads += 1), aBtn0.rect);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 2, 80, 560, stickNode));
    assert.equal(aReads, 0);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 1, 325, 565));
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 1, 325, 565));
    assert.deepEqual([stickNode.capturedPointers, aReads], [[2], 1]);
    env.emitDocEvent('pointermove', new FakePointerEvent('pointermove', 2, 130, 560));
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 3, 284, 636));
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 4, 285, 395));
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A | N64_BTN_Z,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: 0,
      cy: -VGP_C_AXIS_MAX,
    });
    assert.equal(view.stickKnob.getAttribute('cx'), String(SVG_STICK_CENTER));
    assert.equal(view.stickKnob.getAttribute('transform'), 'translate(34 0)');
    assert.equal(zCopies[0]!.classList.contains('active'), true);
    assert.equal(zCopies[1]!.classList.contains('active'), true);

    // Opposing C-buttons (CL + CR and CU + CD): CU was already consumed above and is not re-latched; CL latches then cancels cleanly.
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 5, 255, 425));
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 6, 320, 425));
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 7, 285, 455));
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A | N64_BTN_Z,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: VGP_C_AXIS_MAX,
      cy: 0,
    });
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A | N64_BTN_Z,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: 0,
      cy: 0,
    });

    // Slide Finger 1 off all buttons -> releases A; pointercancel on Stick & Z releases them.
    rootNode.dispatchEvent(new FakePointerEvent('pointermove', 1, 0, 0));
    assert.equal(reader.consumeForward().buttons, N64_BTN_Z);
    rootNode.dispatchEvent(new FakePointerEvent('pointercancel', 2, 0, 0));
    rootNode.dispatchEvent(new FakePointerEvent('pointercancel', 3, 0, 0));
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 4, 0, 0));
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 5, 0, 0));
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 6, 0, 0));
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 7, 0, 0));
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: -VGP_C_AXIS_MAX, cy: VGP_C_AXIS_MAX });
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(view.stickKnob.getAttribute('transform'), 'translate(0 0)');

    // Same pointerId taking over stick reconciles previously held button cleanly, and vice versa.
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 8, 265, 525));
    assert.equal(reader.consumeForward().buttons, N64_BTN_B);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 8, 80, 560, stickNode));
    assert.equal(reader.consumeForward().buttons, 0);
    env.emitDocEvent('pointermove', new FakePointerEvent('pointermove', 8, 130, 560));
    assert.equal(reader.consumeForward().lx, N64_STICK_MAX);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 8, 265, 525, aBtn0));
    assert.deepEqual(reader.consumeForward(), { buttons: N64_BTN_B, lx: 0, ly: 0, cx: 0, cy: 0 });
    env.emitDocEvent('pointerup', new FakePointerEvent('pointerup', 8, 265, 525));
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

    // Edge tap 5px outside Start registers via SLOP_PX nearest-button fallback; 12px outside misses.
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 90, 223, 754));
    assert.equal(reader.consumeForward().buttons, N64_BTN_START);
    assert.equal(startCopies[0]!.classList.contains('active'), true);
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 90, 223, 754));
    assert.equal(reader.consumeForward().buttons, 0);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 91, 230, 754));
    assert.equal(reader.consumeForward().buttons, 0);
    rootNode.dispatchEvent(new FakePointerEvent('pointerup', 91, 230, 754));

    // Hidden visibilitychange, visibilityMode='hide', physical gamepad, and spectator all clear held touches.
    for (const triggerClear of [
      () => {
        env.setHidden(true);
        env.emitDocEvent('visibilitychange');
        env.setHidden(false);
      },
      () => {
        model.setVisibilityMode('hide');
        model.setVisibilityMode('auto');
      },
      () => {
        model.setPhysicalGamepadConnected(true);
        model.setPhysicalGamepadConnected(false);
      },
      () => {
        model.setSpectator(true);
        model.setSpectator(false);
      },
    ]) {
      rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 9, 325, 565));
      assert.equal(reader.consumeForward().buttons, N64_BTN_A);
      triggerClear();
      assert.equal(reader.consumeForward().buttons, 0);
    }

    // ADR D12: an unconsumed button press followed by blur must clear the SAB press latch too.
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 10, 325, 565));
    env.emitWinEvent('blur');
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    env.emitDocEvent('pointerup', new FakePointerEvent('pointerup', 10, 0, 0));

    // Landscape getVisibleGroupElement switches to the visible landscape copy of Z/Start.
    zCopies[0]!.rect = makeRect(0, 0, 0, 0);
    zCopies[1]!.rect = makeRect(700, 220, 48, 32);
    const visibleZGroup = asFakeNode(view.getVisibleGroupElement('z'));
    assert.equal(visibleZGroup.classList.contains('vgp-z-landscape'), true);

    // Floating-center knob sits visually under off-center touchstart while emitting clean neutral (0, 0)
    // so upper-zone touches followed by a downward pull never trigger an accidental jump (-ly).
    const aBtnNode = rootNode.findByClass('vgp-a')[0]!;
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 99, 325, 565, aBtnNode, 'touch'));
    assert.equal(reader.consumeForward().buttons, 0, 'touch PointerEvent ignored to prevent double-firing');

    let touchAReads = 0;
    const prevARectFn = aBtn0.getBoundingClientRect;
    aBtn0.getBoundingClientRect = () => ((touchAReads += 1), prevARectFn());
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchstart', [
        { identifier: 101, clientX: 80, clientY: 535, target: stickNode },
        { identifier: 102, clientX: 325, clientY: 565, target: aBtnNode },
      ]),
    );
    const knob = () => (view.stickKnob.getAttribute('transform') ?? '').slice(10, -1).split(' ').map(Number);
    const [downDx, downDy] = knob();
    assert.equal(downDx, 0);
    assert.ok(downDy! < 0, 'knob tracks floating contact origin visually');
    const touchDownFrame = reader.consumeForward();
    assert.equal(touchDownFrame.buttons, N64_BTN_A);
    assert.equal(touchDownFrame.lx, 0);
    assert.equal(touchDownFrame.ly, 0, 'touchstart stays at neutral to avoid jump/walk misfire');
    rootNode.dispatchEvent(new FakeTouchEvent('touchmove', [{ identifier: 101, clientX: 80, clientY: 575 }]));
    const pullDownFrame = reader.consumeForward();
    assert.ok(pullDownFrame.ly > 0, 'pulling down from upper touch emits +ly (down), never -ly jump');
    assert.ok(knob()[1]! > downDy!);
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchend', [
        { identifier: 101, clientX: 80, clientY: 575 },
        { identifier: 102, clientX: 325, clientY: 565 },
      ]),
    );
    // Second native touch tap reuses cached button geometry without forcing reflow; scroll invalidates cache.
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchstart', [{ identifier: 103, clientX: 325, clientY: 565, target: aBtnNode }]),
    );
    assert.equal(touchAReads, 0, 'touchstart must reuse button geometry cache');
    rootNode.dispatchEvent(new FakeTouchEvent('touchend', [{ identifier: 103, clientX: 325, clientY: 565 }]));
    env.emitWinEvent('scroll');
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchstart', [{ identifier: 104, clientX: 325, clientY: 565, target: aBtnNode }]),
    );
    assert.equal(touchAReads, 1, 'scroll invalidates button geometry cache');
    rootNode.dispatchEvent(new FakeTouchEvent('touchend', [{ identifier: 104, clientX: 325, clientY: 565 }]));
    reader.consumeForward();
    aBtn0.getBoundingClientRect = prevARectFn;

    // Taps outside the stick ring (e.g. toward D-pad above it) must NOT engage stick or emit accidental input.
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchstart', [{ identifier: 105, clientX: 80, clientY: 490, target: rootNode }]),
    );
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    rootNode.dispatchEvent(new FakeTouchEvent('touchend', [{ identifier: 105, clientX: 80, clientY: 490 }]));

    // Stick reads live bounding rect on touchstart so portrait flex shifts above VGP never stale stick center.
    stickNode.rect = makeRect(20, 580, 120, 120);
    rootNode.dispatchEvent(
      new FakeTouchEvent('touchstart', [{ identifier: 106, clientX: 80, clientY: 620, target: stickNode }]),
    );
    rootNode.dispatchEvent(new FakeTouchEvent('touchmove', [{ identifier: 106, clientX: 80, clientY: 650 }]));
    assert.ok(reader.consumeForward().ly > 0);
    rootNode.dispatchEvent(new FakeTouchEvent('touchend', [{ identifier: 106, clientX: 80, clientY: 650 }]));
    stickNode.rect = makeRect(20, 500, 120, 120);

    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(view.stickKnob.getAttribute('transform'), 'translate(0 0)');

    const t = (ty: string, id: number, x: number, tg: EventTarget | null = null) =>
      rootNode.dispatchEvent(new FakeTouchEvent(ty, [{ identifier: id, clientX: x, clientY: 560, target: tg }]));
    t('touchstart', 1, 80, stickNode);
    t('touchmove', 1, 130);
    t('touchstart', 2, 60, rootNode);
    assert.equal(reader.consumeForward().lx, N64_STICK_MAX);
    t('touchend', 2, 60);
    t('touchstart', 3, 80, view.stickKnob);
    t('touchmove', 3, 30);
    t('touchend', 1, 130);
    assert.equal(reader.consumeForward().lx, -N64_STICK_MAX);
    t('touchend', 3, 30);
    // 1px binary bit attributes + vgp-design-open body class sync and cleanup.
    model.enterDesignMode('portrait');
    assert.equal(asFakeNode(env.doc.body).classList.contains('vgp-design-open'), true);
    model.updateGroupLayout('portrait', 'ab', { x: 0.274, y: -0.05 });
    const abGroup = asFakeNode(view.getVisibleGroupElement('ab'));
    assert.equal(abGroup.getAttribute('data-vgp-dx'), '137');
    assert.equal(abGroup.getAttribute('data-vgp-xs'), null);
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 7, 8].map((b) => abGroup.getAttribute(`data-vgp-x${b}`)),
      ['1', null, null, '1', null, null, null, '1', null],
    );
    assert.equal(abGroup.getAttribute('data-vgp-dy'), '-25');
    assert.equal(abGroup.getAttribute('data-vgp-ys'), '-1');
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 7, 8].map((b) => abGroup.getAttribute(`data-vgp-y${b}`)),
      ['1', null, null, '1', '1', null, null, null, null],
    );
    model.exitDesignMode(false);
    assert.equal(asFakeNode(env.doc.body).classList.contains('vgp-design-open'), false);
    assert.equal(abGroup.getAttribute('data-vgp-dx'), null);
    assert.equal(abGroup.getAttribute('data-vgp-y0'), null);

    // Rotating viewport (resize / orientationchange) while Design Mode is active syncs data-vgp-orientation & model orientation.
    model.enterDesignMode('portrait');
    model.updateGroupLayout('landscape', 'ab', { x: -0.2, y: 0.1 });
    assert.equal(rootNode.getAttribute('data-vgp-orientation'), 'portrait');
    asFakeNode(env.doc.documentElement).rect = makeRect(0, 0, 844, 390);
    Object.defineProperty(env.doc.documentElement, 'clientWidth', { value: 844, configurable: true });
    Object.defineProperty(env.doc.documentElement, 'clientHeight', { value: 390, configurable: true });
    env.emitWinEvent('resize');
    assert.equal(rootNode.getAttribute('data-vgp-orientation'), 'landscape');
    assert.equal(model.getSnapshot().design.orientation, 'landscape');
    assert.equal(abGroup.getAttribute('data-vgp-dx'), '-100');

    asFakeNode(env.doc.documentElement).rect = makeRect(0, 0, 390, 844);
    Object.defineProperty(env.doc.documentElement, 'clientWidth', { value: 390, configurable: true });
    Object.defineProperty(env.doc.documentElement, 'clientHeight', { value: 844, configurable: true });
    env.emitWinEvent('orientationchange');
    assert.equal(rootNode.getAttribute('data-vgp-orientation'), 'portrait');
    assert.equal(model.getSnapshot().design.orientation, 'portrait');
    assert.equal(abGroup.getAttribute('data-vgp-dx'), null);
    model.exitDesignMode(false);
  } finally {
    view.dispose();
    assert.equal(asFakeNode(env.doc.body).classList.contains('vgp-design-open'), false);
    assert.deepEqual(env.listenerCounts(), { doc: 0, win: 0 });
    env.restore();
  }
});

test('vgp-view and vgp-touch satisfy CSP, hygiene, and 500-LOC invariants', () => {
  for (const relPath of ['web/ui/virtual-gamepad/vgp-view.ts', 'web/ui/virtual-gamepad/vgp-touch.ts']) {
    const content = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.ok(content.split('\n').length <= 500, `${relPath} must be <= 500 LOC`);
    assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false, `${relPath} window.*`);
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false, `${relPath} innerHTML`);
    assert.equal(/\.style\b|style\s*=/.test(content), false, `${relPath} inline style`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false, `${relPath} explicit any`);
    assert.equal(/\bsetTimeout\s*\(/.test(content), false, `${relPath} setTimeout`);
  }
});

test('vgp-view and vgp-bounds import shared DOM tokens from web/site (no web/play cycle)', () => {
  for (const rel of ['web/ui/virtual-gamepad/vgp-view.ts', 'web/ui/virtual-gamepad/vgp-bounds.ts']) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.match(src, /from '\.\.\/\.\.\/site\/dom-tokens\.ts'/);
    assert.doesNotMatch(src, /from '\.\.\/\.\.\/play\//);
  }
});
