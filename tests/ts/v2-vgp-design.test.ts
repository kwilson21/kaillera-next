import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { N64_BTN_A, type VgpRect } from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
import { mountVgpDesignMode } from '../../web/ui/virtual-gamepad/vgp-design.ts';
import {
  createDefaultVgpLayout,
  loadVgpLayout,
  VGP_GROUP_IDS,
  VgpModel,
  type StorageLike,
} from '../../web/ui/virtual-gamepad/vgp-model.ts';
import { createSabInputSink, mountVgpView } from '../../web/ui/virtual-gamepad/vgp-view.ts';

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
  id = '';
  hidden = false;
  tabIndex = 0;
  type = '';
  textContent: string | null = '';
  rect: VgpRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };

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
  setPointerCapture(_pointerId: number): void {}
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
  readonly clientX: number;
  readonly clientY: number;
  private readonly customTarget: EventTarget | null;

  constructor(type: string, pointerId: number, clientX: number, clientY: number, target: EventTarget | null = null) {
    super(type, { bubbles: true });
    this.pointerId = pointerId;
    this.clientX = clientX;
    this.clientY = clientY;
    this.customTarget = target;
  }
  override get target(): EventTarget | null {
    return this.customTarget;
  }
}

function makeRect(left: number, top: number, width: number, height: number): VgpRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function asFakeNode(node: EventTarget | null): FakeDomNode {
  assert.ok(node instanceof FakeDomNode, 'expected FakeDomNode');
  return node;
}

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

function createFakeDomEnv() {
  const docListeners = new Map<string, Set<(ev: Event) => void>>();
  const winListeners = new Map<string, Set<(ev: Event) => void>>();
  const body = new FakeDomNode('body');
  const documentElement = new FakeDomNode('html');
  documentElement.rect = makeRect(0, 0, 400, 800);
  const byId = new Map<string, FakeDomNode>();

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

  // SAFETY: test double providing exact Document members accessed by vgp-view and vgp-design.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      documentElement,
      hidden: false,
      getElementById: (id: string): FakeDomNode | null => byId.get(id) ?? null,
      createElement: (tag: string): FakeDomNode => new FakeDomNode(tag),
      createElementNS: (_ns: string, tag: string): FakeDomNode => new FakeDomNode(tag),
      createTextNode: (text: string): FakeDomNode => {
        const n = new FakeDomNode('TEXT_NODE');
        n.textContent = text;
        return n;
      },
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

  return {
    doc,
    byId,
    emitDocPointer(type: string, pointerId: number, x: number, y: number, target: EventTarget | null = null): void {
      const ev = new FakePointerEvent(type, pointerId, x, y, target);
      for (const fn of docListeners.get(type) ?? []) fn(ev);
    },
    emitWinEvent(type: string): void {
      const ev = new Event(type);
      for (const fn of winListeners.get(type) ?? []) fn(ev);
    },
    restore(): void {
      if (prevElement === undefined) Reflect.deleteProperty(globalThis, 'Element');
      else globalThis.Element = prevElement;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    },
  };
}

test('vgp-design isolates gameplay input, handles drag + resizeHandle + resize + Reset All + spectator rollback', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const writer = new InputSabWriter(sab);
  const storage = new MemoryStorage();
  const model = new VgpModel({ storage, hasCoarsePointer: true, maxTouchPoints: 5 });
  const view = mountVgpView({
    doc: env.doc,
    model,
    sink: createSabInputSink(writer),
    getOrientation: () => 'portrait',
  });
  const design = mountVgpDesignMode({ doc: env.doc, model, view });

  try {
    const rootNode = asFakeNode(view.root);
    const overlayNode = asFakeNode(design.overlay);
    overlayNode.rect = makeRect(0, 0, 400, 800);

    const abEl = asFakeNode(view.getVisibleGroupElement('ab'));
    abEl.rect = makeRect(240, 500, 100, 90);
    const aBtn = rootNode.findByClass('vgp-a')[0]!;
    aBtn.rect = makeRect(290, 540, 50, 50);

    // Input isolation: holding A clears (including latches) on entering Design Mode; taps inside Design Mode emit 0.
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 1, 315, 565));
    env.emitDocPointer('pointerup', 1, 315, 565);
    model.enterDesignMode('portrait');
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    assert.equal(design.overlay.hidden, false);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 2, 315, 565, aBtn));
    assert.equal(reader.consumeForward().buttons, 0);

    // Drag AB group (+50px, -25px) with 1px binary bit encoding and drag resizeHandle (+48px, +48px -> +0.4 scale).
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 10, 260, 520, abEl));
    env.emitDocPointer('pointermove', 10, 310, 495);
    env.emitDocPointer('pointerup', 10, 310, 495);
    assert.equal(abEl.getAttribute('data-vgp-dx'), '50');
    assert.equal(abEl.getAttribute('data-vgp-xs'), null);
    assert.equal(abEl.getAttribute('data-vgp-x1'), '1');
    assert.equal(abEl.getAttribute('data-vgp-x4'), '1');
    assert.equal(abEl.getAttribute('data-vgp-x5'), '1');
    assert.equal(abEl.getAttribute('data-vgp-dy'), '-25');
    assert.equal(abEl.getAttribute('data-vgp-ys'), '-1');
    assert.equal(abEl.getAttribute('data-vgp-y0'), '1');
    assert.equal(abEl.getAttribute('data-vgp-y3'), '1');
    assert.equal(abEl.getAttribute('data-vgp-y4'), '1');

    design.resizeHandle.dispatchEvent(new FakePointerEvent('pointerdown', 11, 360, 590, design.resizeHandle));
    env.emitDocPointer('pointermove', 11, 360 + 48, 590 + 48);
    env.emitDocPointer('pointerup', 11, 408, 638);
    assert.equal(abEl.getAttribute('data-vgp-scale'), '1.35');

    // Window resize updates SVG selection box/handle coordinates via refreshSelection().
    abEl.rect = makeRect(100, 400, 120, 90);
    aBtn.rect = makeRect(100, 400, 120, 90);
    env.emitWinEvent('resize');
    assert.equal(design.selectionRect.getAttribute('x'), '250');
    assert.equal(design.resizeHandle.getAttribute('cx'), '550');

    // Done persists; gameplay input resumes; landscape edit + Reset All clears both orientations.
    const findAction = (action: string): FakeDomNode =>
      overlayNode.findByClass('vgp-design-btn').find((b) => b.getAttribute('data-vgp-action') === action)!;
    findAction('done').dispatchEvent(new Event('click'));
    assert.equal(loadVgpLayout(storage).portrait.ab.x, 0.1);

    aBtn.rect = makeRect(290, 540, 50, 50);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 12, 315, 565));
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
    env.emitDocPointer('pointerup', 12, 315, 565);

    model.enterDesignMode('landscape');
    model.updateGroupLayout('landscape', 'dpad', { x: -0.5, scale: 0.85 });
    findAction('reset-all').dispatchEvent(new Event('click'));
    findAction('done').dispatchEvent(new Event('click'));
    assert.deepEqual(loadVgpLayout(storage), createDefaultVgpLayout());

    // Next button cycles sequentially through all 8 VGP_GROUP_IDS and wraps around.
    model.enterDesignMode('portrait');
    const selectedLabel = overlayNode.findByClass('vgp-design-selected-label')[0]!;
    assert.equal(model.getSnapshot().design.selectedGroup, 'ab');
    const abIdx = VGP_GROUP_IDS.indexOf('ab');
    for (let step = 1; step <= VGP_GROUP_IDS.length; step += 1) {
      findAction('next-group').dispatchEvent(new Event('click'));
      const expected = VGP_GROUP_IDS[(abIdx + step) % VGP_GROUP_IDS.length];
      assert.equal(model.getSnapshot().design.selectedGroup, expected);
      assert.ok((selectedLabel.textContent ?? '').length > 0);
    }

    // Tight selection box ignores wide wrapper padding on Z and uses .vgp-stick-ring for Stick.
    const zPortrait = rootNode.findByClass('vgp-z-portrait')[0]!;
    zPortrait.rect = makeRect(0, 600, 400, 40);
    zPortrait.findByClass('vgp-z')[0]!.rect = makeRect(260, 604, 48, 32);
    model.selectGroup('z');
    assert.equal(design.selectionRect.getAttribute('x'), '650');
    assert.equal(design.selectionRect.getAttribute('width'), '120');

    const stickZone = rootNode.findByClass('vgp-stick-zone')[0]!;
    stickZone.rect = makeRect(20, 500, 120, 120);
    stickZone.findByClass('vgp-stick-ring')[0]!.rect = makeRect(24, 504, 112, 112);
    model.selectGroup('stick');
    assert.equal(design.selectionRect.getAttribute('x'), '60');
    assert.equal(design.selectionRect.getAttribute('width'), '280');

    // Dragging >100px with non-25px deltas clamps cleanly against #game, .vgp-design-bar, and #toolbar.
    const gameNode = new FakeDomNode('div');
    gameNode.rect = makeRect(0, 0, 400, 290);
    env.byId.set(PLAY_IDS.game, gameNode);
    const toolbarNode = new FakeDomNode('div');
    toolbarNode.rect = makeRect(0, 744, 400, 56);
    env.byId.set(PLAY_IDS.toolbar, toolbarNode);
    overlayNode.findByClass('vgp-design-bar')[0]!.rect = makeRect(0, 290, 400, 40);

    abEl.rect = makeRect(240, 500, 120, 90);
    aBtn.rect = makeRect(300, 540, 50, 50);
    const bBtn = rootNode.findByClass('vgp-b')[0]!;
    bBtn.rect = makeRect(250, 510, 50, 50);
    rootNode.dispatchEvent(new FakePointerEvent('pointerdown', 20, 320, 560, aBtn));
    env.emitDocPointer('pointermove', 20, 320 - 137, 560 - 400);
    env.emitDocPointer('pointerup', 20, 320 - 137, 560 - 400);
    assert.equal(abEl.getAttribute('data-vgp-dx'), '-137');
    assert.equal(abEl.getAttribute('data-vgp-dy'), '-176');

    // Scaling up ("Larger") or dragging resizeHandle near .vgp-design-bar / #game / #toolbar re-clamps (x, y) away from the boundary.
    aBtn.rect = makeRect(163, 364, 50, 50);
    bBtn.rect = makeRect(113, 334, 50, 50);
    abEl.rect = makeRect(103, 324, 120, 90);
    findAction('scale-up').dispatchEvent(new Event('click'));
    assert.equal(abEl.getAttribute('data-vgp-scale'), '1.1');
    assert.equal(abEl.getAttribute('data-vgp-dy'), '-172');

    // Dragging resizeHandle upward-right near #toolbar (top=744, clearance=4 -> maxBottom=740) re-clamps upward.
    aBtn.rect = makeRect(300, 690, 50, 50);
    bBtn.rect = makeRect(250, 660, 50, 50);
    abEl.rect = makeRect(240, 650, 120, 90);
    model.updateGroupLayout('portrait', 'ab', { x: 0, y: 0, scale: 1 });
    design.resizeHandle.dispatchEvent(new FakePointerEvent('pointerdown', 21, 350, 740, design.resizeHandle));
    env.emitDocPointer('pointermove', 21, 350 + 24, 740 + 24);
    env.emitDocPointer('pointerup', 21, 374, 764);
    assert.equal(abEl.getAttribute('data-vgp-scale'), '1.2');
    assert.equal(abEl.getAttribute('data-vgp-dy'), '-8');

    // Entering Design Mode, making unsaved edits, then becoming spectator rolls back & hides overlay.
    model.enterDesignMode('portrait');
    model.updateGroupLayout('portrait', 'ab', { x: 0.8, scale: 1.2 });
    model.setSpectator(true);
    assert.equal(design.overlay.hidden, true);
    assert.deepEqual(model.getSnapshot().layout, createDefaultVgpLayout());
  } finally {
    design.dispose();
    view.dispose();
    env.restore();
  }
});

test('vgp-design and VGP stylesheets satisfy CSP, cascade overrides, landscape guard, and 500-LOC invariants', () => {
  for (const relPath of [
    'web/ui/virtual-gamepad/vgp-design.ts',
    'web/ui/virtual-gamepad/vgp-bounds.ts',
    'web/ui/virtual-gamepad/vgp-layout-codec.ts',
    'web/ui/virtual-gamepad/vgp.css',
    'web/ui/virtual-gamepad/vgp-design.css',
    'web/ui/virtual-gamepad/vgp-landscape.css',
    'web/ui/virtual-gamepad/vgp-portrait-media.css',
    'web/ui/virtual-gamepad/vgp-landscape-media.css',
  ]) {
    const content = readFileSync(resolve(ROOT, relPath), 'utf8');
    assert.ok(content.split('\n').length <= 500, `${relPath} must be <= 500 LOC`);
    assert.equal(/\bwindow\.[A-Za-z_$]/.test(content), false, `${relPath} window.*`);
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(content), false, `${relPath} innerHTML`);
    assert.equal(/\.style\b|style\s*=/.test(content), false, `${relPath} inline style`);
    assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(content), false, `${relPath} explicit any`);
    assert.equal(/\bsetTimeout\s*\(/.test(content), false, `${relPath} setTimeout`);
  }

  const css = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp.css'), 'utf8');
  assert.match(css, /#virtual-gamepad\s+\.vgp-btn\s*\{[^}]*min-height:\s*0;/s);
  assert.equal(
    /#virtual-gamepad\s+\.vgp-btn,\s*#virtual-gamepad\s+\.vgp-btn:hover\s*\{/.test(css),
    false,
    'hover must not share layout properties with .vgp-btn',
  );
  const hoverRule = css.match(/#virtual-gamepad\s+\.vgp-btn:hover\s*\{([^}]*)\}/s);
  assert.ok(hoverRule, '#virtual-gamepad .vgp-btn:hover rule must exist to suppress generic button:hover');
  assert.equal(
    /\b(position|padding|border-radius|width|height|margin|transform)\b/.test(hoverRule[1]!),
    false,
    '.vgp-btn:hover must stay paint-only so sticky mobile hover cannot collapse Start/L/R/Z',
  );
  assert.match(css, /\.vgp-z-portrait\s*\{[^}]*width:\s*fit-content;/s);
  assert.match(css, /\.vgp-start-portrait\s*\{[^}]*width:\s*fit-content;/s);
  assert.match(css, /\[data-vgp-xs='-1'\]\s*\{\s*--vx-s:\s*-1;/);
  assert.match(css, /\[data-vgp-x8='1'\]\s*\{\s*--vx-8:\s*256px;/);
  assert.match(css, /\[data-vgp-ys='-1'\]\s*\{\s*--vy-s:\s*-1;/);
  assert.match(css, /\[data-vgp-y8='1'\]\s*\{\s*--vy-8:\s*256px;/);
  assert.match(css, /\.vgp-stick-knob\s*\{[^}]*will-change:\s*transform;/s);
  assert.match(css, /body\.vgp-visible\s+#game,\s*body\.vgp-visible\s+#stream-overlay/s);
  assert.equal(css.includes('.vgp-hidden'), false);

  const designCss = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp-design.css'), 'utf8');
  assert.match(designCss, /\.vgp-design-bar\s+\.vgp-design-btn\s*\{[^}]*min-height:\s*0;/s);
  assert.match(designCss, /\.vgp-design-bar\s+\.vgp-design-btn:hover/);
  assert.match(designCss, /#virtual-gamepad\.vgp-design-active\s*\{[^}]*z-index:\s*124;/s);
  assert.match(designCss, /#virtual-gamepad\.vgp-design-active\s+\.vgp-group\s*\{[^}]*outline:\s*none;/s);
  assert.match(
    designCss,
    /@media\s*\(orientation:\s*portrait\)\s*\{[^}]*#virtual-gamepad\.vgp-design-active\s*\{[^}]*position:\s*relative;[^}]*order:\s*5;/s,
  );
  assert.match(
    designCss,
    /@media\s*\(orientation:\s*portrait\)\s*\{[\s\S]*\.vgp-design-overlay\.vgp-design-visible\s*\{[^}]*order:\s*4;/s,
  );
  assert.match(designCss, /@media\s*\(orientation:\s*landscape\)[\s\S]*body\.vgp-design-open\s+#game/s);
  assert.equal(
    /\.vgp-shoulders\s*\{[^}]*height:\s*0/s.test(designCss),
    false,
    'never collapse portrait .vgp-shoulders',
  );
  assert.equal(
    /#virtual-gamepad\.vgp-design-active\s+\.vgp-left,\s*#virtual-gamepad\.vgp-design-active\s+\.vgp-right\s*\{[^}]*padding:\s*0/s.test(
      designCss,
    ),
    false,
    'never collapse portrait .vgp-left/.vgp-right padding',
  );
  assert.match(
    designCss,
    /@media\s*\(orientation:\s*landscape\)[\s\S]*body\.vgp-design-open\s+#game[\s\S]*max-width:\s*calc\(/s,
  );

  const playCss = readFileSync(resolve(ROOT, 'web/play/play-v2.css'), 'utf8');
  assert.match(playCss, /#more-dropdown\s*\{[^}]*100vh - 70px[^}]*100dvh - 70px[^}]*overflow-y:\s*auto;/s);
  const landscapeCss = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp-landscape.css'), 'utf8');
  assert.match(landscapeCss, /--l-position:\s*static;/);
  assert.match(landscapeCss, /\.vgp-start-landscape\s*\{[^}]*width:\s*fit-content;/s);
  assert.match(landscapeCss, /\.vgp-z-landscape\s*\{[^}]*width:\s*fit-content;/s);
  const portraitMedia = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp-portrait-media.css'), 'utf8');
  assert.match(portraitMedia, /max-width:\s*430px\) and \(min-height:\s*651px\)/);
  assert.match(portraitMedia, /--p-z-nudge-x:\s*92px;/);
  const landscapeMedia = readFileSync(resolve(ROOT, 'web/ui/virtual-gamepad/vgp-landscape-media.css'), 'utf8');
  assert.match(landscapeMedia, /max-height:\s*300px/);
  assert.match(landscapeMedia, /\.vgp-shoulder-spacer\s*\{/);
  assert.equal(/\.vgp-shoulders\s*>\s*div:not/.test(landscapeMedia), false, 'never hide shoulder-slot wrappers');
});
