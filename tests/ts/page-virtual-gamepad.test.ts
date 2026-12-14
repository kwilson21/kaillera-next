import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { s, type Infer } from '../../web/src/wire.ts';
import type { PageState } from '../../web/src/kn-state.ts';
import {
  buttonIndex,
  buttonPlace,
  BUTTONS,
  cornerRadius,
  pointNearButton,
  pointOnButton,
  roundedRectDistance,
  slideChange,
  SLOP_PX,
} from '../../web/src/page/virtual-gamepad/buttons.ts';
import {
  type PadElement,
  type PadTouch,
  type PadTouchEvent,
  startVirtualGamepad,
  type VirtualGamepad,
} from '../../web/src/page/virtual-gamepad/gamepad.ts';
import { OVERLAY_BODY_HTML, OVERLAY_CSS, OVERLAY_ID, STYLE_ID } from '../../web/src/page/virtual-gamepad/markup.ts';
import {
  type Box,
  DEADZONE,
  KNOB_AT_REST,
  knobTransform,
  MAX_AXIS,
  originOffset,
  stickOrigin,
  STICK_RADIUS,
  stickReading,
} from '../../web/src/page/virtual-gamepad/stick.ts';

type TouchValues = PageState['touchInput'];
type ScreenPoint = { readonly clientX: number; readonly clientY: number };

// ── where a browser puts the controls ────────────────────────────────────────
// The layout is all CSS, so a fake page cannot work it out. These are the
// boxes Chromium gave tests/vgp-test.html at each screen size: the sixteen
// buttons in document order (Z and Start twice; the hidden copy has no size)
// with their computed corner radius, and the stick zone.
const BoxSchema = s.struct({
  left: s.number(),
  top: s.number(),
  width: s.number(),
  height: s.number(),
});
const LayoutSchema = s.struct({
  name: s.string(),
  width: s.number(),
  height: s.number(),
  buttons: s.array(s.struct({ ...BoxSchema.fields, radius: s.string() })),
  stick: BoxSchema,
});
type Layout = Infer<typeof LayoutSchema>;
const parsedLayouts = s
  .array(LayoutSchema)
  .parse(JSON.parse(readFileSync(new URL('./fixtures/virtual-gamepad.layouts.json', import.meta.url), 'utf8')), '');
if (!parsedLayouts.ok) throw new Error(parsedLayouts.issue);
const LAYOUTS = parsedLayouts.value;

const NO_BOX: Box = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
const boxFrom = (measured: Infer<typeof BoxSchema>): Box => ({
  left: measured.left,
  top: measured.top,
  right: measured.left + measured.width,
  bottom: measured.top + measured.height,
  width: measured.width,
  height: measured.height,
});
const inBox = (box: Box, x: number, y: number): boolean =>
  box.width > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

// ── a fake page ──────────────────────────────────────────────────────────────

type Listener = (event: PadTouchEvent) => void;
type TouchType = 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel';

/** `data-idx`, kept as text whatever is assigned: the old script assigns a number. */
class FakeDataset {
  #idx: string | undefined = undefined;
  get idx(): string | undefined {
    return this.#idx;
  }
  set idx(value: string | undefined) {
    this.#idx = value === undefined ? undefined : String(value);
  }
}

class FakeStyle {
  display = '';
  margin = '';
  transform = '';
  flex = '';
}

/** One element as a snapshot shows it. */
interface ElementView {
  readonly tag: string;
  readonly id: string;
  readonly className: string;
  readonly text: string;
  readonly idx: string | undefined;
  readonly style: FakeStyle;
  readonly listeners: readonly string[];
  readonly box: Box;
  readonly radius: string;
  readonly children: readonly ElementView[];
}

class FakeElement implements PadElement {
  readonly page: FakePage;
  readonly tag: string;
  id = '';
  className = '';
  text = '';
  /** What was last assigned to innerHTML, compared as a whole. */
  markup = '';
  readonly dataset = new FakeDataset();
  readonly style = new FakeStyle();
  readonly listeners: { type: TouchType; listener: Listener; passive: boolean }[] = [];
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;

  constructor(page: FakePage, tag: string) {
    this.page = page;
    this.tag = tag;
  }

  readonly classList = {
    toggle: (name: string, force: boolean): boolean => {
      const names = this.className.split(' ').filter((n) => n !== '' && n !== name);
      if (force) names.push(name);
      this.className = names.join(' ');
      return force;
    },
  };

  get textContent(): string | null {
    return this.text;
  }

  set textContent(value: string | null) {
    this.text = value ?? '';
    this.children = [];
  }

  get innerHTML(): string {
    return this.markup;
  }

  /** The controls' frame is `<style>` and `<div class>` only; anything else is refused. */
  set innerHTML(markup: string) {
    this.markup = markup;
    this.children = [];
    /** The elements still open, innermost last. */
    const open: FakeElement[] = [];
    const innermost = (): FakeElement => open.at(-1) ?? this;
    let rest = markup;
    while (rest.trim() !== '') {
      const style = /^\s*<style>([\s\S]*?)<\/style>/.exec(rest);
      const div = /^\s*<div class="([^"]*)">/.exec(rest);
      const close = /^\s*<\/div>/.exec(rest);
      if (style) {
        const element = new FakeElement(this.page, 'style');
        element.text = style[1] ?? '';
        innermost().appendChild(element);
        rest = rest.slice(style[0].length);
      } else if (div) {
        const element = new FakeElement(this.page, 'div');
        element.className = div[1] ?? '';
        innermost().appendChild(element);
        open.push(element);
        rest = rest.slice(div[0].length);
      } else if (close && open.length > 0) {
        open.pop();
        rest = rest.slice(close[0].length);
      } else {
        throw new Error(`fake page: markup it cannot read: ${rest.slice(0, 40)}`);
      }
    }
  }

  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  /** `.class` and `.class[data-idx="n"]` are the only selectors the controls use. */
  querySelectorAll(selector: string): FakeElement[] {
    const parts = /^\.([\w-]+)(?:\[data-idx="([^"]*)"\])?$/.exec(selector);
    if (!parts) throw new Error(`fake page: selector it cannot read: ${selector}`);
    const [, className, idx] = parts;
    return this.descendants().filter(
      (el) => el.className.split(' ').includes(className ?? '') && (idx === undefined || el.dataset.idx === idx),
    );
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  appendChild(child: FakeElement): void {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    this.page.treeChanged();
  }

  insertBefore(child: FakeElement, before: FakeElement): void {
    child.parentNode?.removeChild(child);
    const at = this.children.indexOf(before);
    assert.ok(at >= 0, 'insertBefore: the reference element is not a child');
    child.parentNode = this;
    this.children.splice(at, 0, child);
    this.page.treeChanged();
  }

  removeChild(child: FakeElement): void {
    assert.ok(this.children.includes(child), 'removeChild: not a child');
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    this.page.treeChanged();
  }

  cloneNode(deep: boolean): FakeElement {
    const copy = new FakeElement(this.page, this.tag);
    copy.id = this.id;
    copy.className = this.className;
    copy.text = this.text;
    copy.dataset.idx = this.dataset.idx;
    Object.assign(copy.style, this.style);
    if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true));
    return copy;
  }

  getBoundingClientRect(): Box {
    this.page.reads.push('box');
    return this.page.boxOf(this);
  }

  addEventListener(type: TouchType, listener: Listener, options: { passive: boolean }): void {
    this.listeners.push({ type, listener, passive: options.passive });
  }

  removeEventListener(type: TouchType, listener: Listener): void {
    const at = this.listeners.findIndex((l) => l.type === type && l.listener === listener);
    if (at >= 0) this.listeners.splice(at, 1);
  }

  view(): ElementView {
    return {
      tag: this.tag,
      id: this.id,
      className: this.className,
      text: this.tag === 'style' ? `${this.text.length} characters` : this.text,
      idx: this.dataset.idx,
      style: { ...this.style },
      listeners: this.listeners.map((l) => `${l.type} passive=${l.passive}`),
      box: this.page.boxOf(this),
      radius: this.page.radiusOf(this),
      children: this.children.map((child) => child.view()),
    };
  }
}

/** Everything a touch can change: the values the engines read, and the page. */
interface PageView {
  readonly values: readonly (readonly [string, number])[] | string;
  readonly body: ElementView;
  readonly markup: string | undefined;
  readonly logs: readonly string[];
  readonly prevented: number;
  readonly reads: readonly string[];
}

/** A page with a body, a #game element, a screen size, and `KNState.touchInput`. */
class FakePage {
  layout: Layout;
  readonly head: FakeElement | null;
  readonly body: FakeElement;
  readonly game: FakeElement;
  readonly logs: string[] = [];
  /** Every box and style read, in order: a touch must cost the same reads. */
  reads: string[] = [];
  prevented = 0;
  KNState: { touchInput?: TouchValues } | undefined = { touchInput: {} };
  VirtualGamepad?: VirtualGamepad;

  constructor(layout: Layout, options?: { readonly withHead?: boolean }) {
    this.layout = layout;
    this.head = options?.withHead ? new FakeElement(this, 'head') : null;
    this.body = new FakeElement(this, 'body');
    this.game = new FakeElement(this, 'div');
    this.game.id = 'game';
    this.body.appendChild(this.game);
    this.document = {
      ...(this.head ? { head: this.head } : {}),
      body: this.body,
      createElement: (tag) => new FakeElement(this, tag),
      getElementById: (id) =>
        this.head?.descendants().find((el) => el.id === id) ??
        this.body.descendants().find((el) => el.id === id) ??
        null,
      elementFromPoint: (x, y) => this.elementAt(x, y),
    };
  }

  readonly document: {
    readonly head?: FakeElement;
    readonly body: FakeElement;
    readonly createElement: (tag: string) => FakeElement;
    readonly getElementById: (id: string) => FakeElement | null;
    readonly elementFromPoint: (x: number, y: number) => FakeElement | null;
  };

  readonly console = { log: (message: string): void => void this.logs.push(message) };

  readonly getComputedStyle = (element: FakeElement) => {
    this.reads.push('style');
    return { borderTopLeftRadius: this.radiusOf(element) };
  };

  overlay(): FakeElement | null {
    return this.body.children.find((el) => el.id === OVERLAY_ID) ?? null;
  }

  /** The controls' buttons in document order, looked up once per change to the page. */
  private buttonOrder: Map<FakeElement, number> | null = null;

  treeChanged(): void {
    this.buttonOrder = null;
  }

  /** The element's place among the controls' buttons, as the browser measured them. */
  private measured(element: FakeElement): Layout['buttons'][number] | undefined {
    const overlay = this.overlay();
    if (!overlay || overlay.style.display === 'none') return undefined;
    this.buttonOrder ??= new Map(overlay.querySelectorAll('.vgp-btn').map((el, at) => [el, at]));
    const at = this.buttonOrder.get(element);
    return at === undefined ? undefined : this.layout.buttons[at];
  }

  boxOf(element: FakeElement): Box {
    const overlay = this.overlay();
    if (!overlay || overlay.style.display === 'none') return NO_BOX;
    if (element.className === 'vgp-stick-zone' && element.parentNode?.parentNode === overlay) {
      return boxFrom(this.layout.stick);
    }
    const measured = this.measured(element);
    return measured ? boxFrom(measured) : NO_BOX;
  }

  radiusOf(element: FakeElement): string {
    return this.measured(element)?.radius ?? '';
  }

  /** The topmost element at a point: the knob in the middle of its zone, the zone, a button, or what is behind. */
  private elementAt(x: number, y: number): FakeElement | null {
    if (!(x >= 0 && y >= 0 && x < this.layout.width && y < this.layout.height)) return null;
    const overlay = this.overlay();
    if (!overlay || overlay.style.display === 'none') return this.body;
    const zone = overlay.querySelector('.vgp-stick-zone');
    if (zone) {
      const box = this.boxOf(zone);
      if (inBox(box, x, y)) {
        const fromMiddle = Math.hypot(x - (box.left + box.width / 2), y - (box.top + box.height / 2));
        return fromMiddle < box.width * 0.21 ? (zone.children[0] ?? zone) : zone;
      }
    }
    const button = overlay.querySelectorAll('.vgp-btn').find((el) => inBox(this.boxOf(el), x, y));
    if (button) return button;
    return y > this.layout.height / 2 ? overlay : this.body;
  }

  touch(type: TouchType, touches: readonly PadTouch[]): void {
    const overlay = this.overlay();
    if (!overlay) return;
    const event: PadTouchEvent = { preventDefault: () => void this.prevented++, changedTouches: touches };
    for (const { listener } of overlay.listeners.filter((l) => l.type === type)) listener(event);
  }

  /** Everything a touch can change: the values the engines read, and the page. */
  view(): PageView {
    const values = this.KNState?.touchInput;
    const reads = this.reads;
    this.reads = [];
    return {
      values: values ? Object.entries(values) : this.KNState ? 'no touchInput' : 'no KNState',
      body: this.body.view(),
      markup: this.overlay()?.markup,
      logs: [...this.logs],
      prevented: this.prevented,
      reads,
    };
  }
}

const newPage = (layout: Layout, options?: { readonly withHead?: boolean }): FakePage => new FakePage(layout, options);

test('the stick: dead zone, curve, clamp and rounding', () => {
  const origin = { x: 200, y: 300 };
  const at = (dx: number, dy: number): readonly number[] => {
    const r = stickReading(origin, origin.x + dx, origin.y + dy);
    return [r.right, r.left, r.down, r.up];
  };
  assert.deepEqual(at(0, 0), [0, 0, 0, 0]);
  // 12% of 50px is 6px: nothing at or inside it.
  assert.deepEqual(at(6, 0), [0, 0, 0, 0]);
  assert.deepEqual(at(0, -STICK_RADIUS * DEADZONE), [0, 0, 0, 0]);
  assert.deepEqual(at(7, 0), [239, 0, 0, 0]);
  assert.deepEqual(at(-7, 0), [0, 239, 0, 0]);
  assert.deepEqual(at(0, 7), [0, 0, 239, 0]);
  assert.deepEqual(at(0, -7), [0, 0, 0, 239]);
  assert.deepEqual(at(25, 0), [10998, 0, 0, 0]);
  assert.deepEqual(at(30, -30), [18125, 0, 0, 18125]);
  // Full deflection at the radius, and no more beyond it.
  assert.deepEqual(at(STICK_RADIUS, 0), [MAX_AXIS, 0, 0, 0]);
  assert.deepEqual(at(5000, 0), [MAX_AXIS, 0, 0, 0]);
  assert.deepEqual(at(-200, 150), [0, 26214, 19660, 0]);

  const far = stickReading(origin, origin.x - 200, origin.y + 150);
  assert.deepEqual([far.knobX, far.knobY], [-40, 30], 'the knob stops at the radius, in the same direction');
  assert.equal(knobTransform(far.knobX, far.knobY), 'translate(calc(-50% + -40px), calc(-50% + 30px))');
  assert.equal(KNOB_AT_REST, 'translate(-50%, -50%)');
});

test('the stick’s origin is where the thumb lands, kept a margin away from the zone’s edge', () => {
  const zone = boxFrom({ left: 20, top: 500, width: 128, height: 128 });
  assert.deepEqual(stickOrigin(zone, 84, 564), { x: 84, y: 564 });
  assert.deepEqual(stickOrigin(zone, 90, 570), { x: 90, y: 570 });
  // The margin is half the zone less the radius: 14px here, measured in from each edge.
  assert.deepEqual(stickOrigin(zone, 21, 501), { x: 34, y: 514 });
  assert.deepEqual(stickOrigin(zone, 147, 627), { x: 134, y: 614 });
  assert.deepEqual(originOffset(zone, { x: 34, y: 614 }), { x: -50, y: 50 });
  // A zone narrower than the stick's travel (94px on the smallest phone) has a margin below zero:
  // the origin may then sit up to 3px outside the zone. The old arithmetic, as it was.
  const small = boxFrom({ left: 10, top: 10, width: 94, height: 94 });
  assert.deepEqual(stickOrigin(small, 57, 57), { x: 57, y: 57 });
  assert.deepEqual(stickOrigin(small, 0, 200), { x: 7, y: 107 });
});

test('the buttons: indices, places and the outline a touch is tested against', () => {
  assert.deepEqual(
    BUTTONS.map(([index, , className]) => `${className}=${index}`),
    [
      'vgp-a=0',
      'vgp-b=1',
      'vgp-start=3',
      'vgp-l=10',
      'vgp-r=11',
      'vgp-z=12',
      'vgp-du=4',
      'vgp-dd=5',
      'vgp-dl=6',
      'vgp-dr=7',
      'vgp-cu=23',
      'vgp-cd=22',
      'vgp-cl=21',
      'vgp-cr=20',
    ],
  );
  assert.deepEqual(
    BUTTONS.map(([, , className]) => buttonPlace(className)),
    [
      'ab',
      'ab',
      'start',
      'shoulders',
      'shoulders',
      'z',
      'dpad',
      'dpad',
      'dpad',
      'dpad',
      'cbuttons',
      'cbuttons',
      'cbuttons',
      'cbuttons',
    ],
  );
  assert.equal(buttonPlace('vgp-stick-knob'), 'none');

  assert.equal(cornerRadius('50%'), 50);
  assert.equal(cornerRadius('8px'), 8);
  assert.equal(cornerRadius(''), 0);
  assert.equal(buttonIndex('12'), 12);
  assert.equal(buttonIndex(undefined), undefined);

  const round = boxFrom({ left: 100, top: 100, width: 60, height: 60 });
  assert.equal(pointOnButton(round, 50, 130, 130), true);
  assert.equal(pointOnButton(round, 50, 102, 102), false, 'the corner of a round button is not on it');
  assert.equal(pointNearButton(round, 50, 102, 102, SLOP_PX), false);
  assert.equal(pointOnButton(round, 50, 160, 130), true, 'the outline itself is on the button');
  assert.equal(pointOnButton(round, 50, 165, 130), false);
  assert.equal(pointNearButton(round, 50, 165, 130, SLOP_PX), true, 'within the slop of its edge');
  const square = boxFrom({ left: 100, top: 100, width: 60, height: 30 });
  assert.equal(pointOnButton(square, 0, 102, 102), true, 'the corner of a sharp square button is on it');
  assert.equal(pointOnButton(square, 8, 102, 102), false, 'rounded 8px corner excludes (102, 102)');
  assert.equal(pointOnButton(square, 8, 103, 103), true, 'point inside 8px rounded corner is on it');
  assert.equal(pointOnButton(square, 8, 99, 102), false);
  assert.equal(pointNearButton(square, 8, 95, 131, SLOP_PX), true);
  assert.equal(pointNearButton(square, 8, 94, 134, SLOP_PX), false);
  // Clamped radii: negative and huge radii behave safely; wide pills (Start) keep full width.
  assert.equal(pointOnButton(square, -4, 100, 100), true);
  assert.equal(pointOnButton(square, 100, 115, 100), true, 'pill flat top edge is hit');
  assert.equal(pointOnButton(square, 100, 102, 102), false, 'pill rounded cap excludes corner');
  const pill = boxFrom({ left: 100, top: 100, width: 80, height: 28 });
  assert.equal(pointOnButton(pill, 14, 116, 102), true, 'Start pill top-left interior is hit (not clipped to ellipse)');
  assert.equal(roundedRectDistance(pill, 14, 140, 100 - 4), 4);
  assert.equal(pointOnButton(NO_BOX, 50, 0, 0), false, 'the hidden copy is never hit');
  assert.equal(pointNearButton(NO_BOX, 50, 0, 0, SLOP_PX), false);
});

test('a sliding finger lets go of what it left and presses what it reached', () => {
  assert.deepEqual(slideChange(new Set([0]), new Set([0, 12])), { released: [], pressed: [12] });
  assert.deepEqual(slideChange(new Set([0, 12]), new Set([12])), { released: [0], pressed: [] });
  assert.deepEqual(slideChange(new Set([4, 6]), new Set([7, 5])), { released: [4, 6], pressed: [7, 5] });
  assert.deepEqual(slideChange(new Set(), new Set()), { released: [], pressed: [] });
});

test('on a page: a tap, a drag, two fingers, hiding and taking the controls away', () => {
  const layout = LAYOUTS[0] ?? assert.fail('no layouts');
  const host = newPage(layout);
  const pad = startVirtualGamepad(host);
  assert.equal(host.overlay(), null, 'nothing is built before init');
  pad.init();
  pad.init();
  assert.equal(host.body.children.filter((el) => el.id === OVERLAY_ID).length, 1, 'init twice builds once');
  assert.equal(host.game.style.margin, '0');
  assert.deepEqual(host.logs, ['[virtual-gamepad] initialized']);
  const values: TouchValues = host.KNState?.touchInput ?? assert.fail('no touchInput');

  const middle = (className: string): ScreenPoint => {
    const button = host
      .overlay()
      ?.querySelectorAll(className)
      .find((el) => host.boxOf(el).width > 0);
    const box = host.boxOf(button ?? assert.fail(`${className} is not shown`));
    return { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  };
  const active = (): string[] =>
    (host.overlay()?.querySelectorAll('.active') ?? []).map((el) => el.className.replace('vgp-btn ', ''));

  host.touch('touchstart', [{ identifier: 1, ...middle('.vgp-a') }]);
  assert.deepEqual({ ...values }, { 0: 1 });
  assert.deepEqual(active(), ['vgp-a active']);

  const stick = middle('.vgp-stick-zone');
  host.touch('touchstart', [{ identifier: 2, ...stick }]);
  host.touch('touchmove', [{ identifier: 2, clientX: stick.clientX + 25, clientY: stick.clientY }]);
  assert.deepEqual({ ...values }, { 0: 1, 16: 10998, 17: 0, 18: 0, 19: 0 });
  host.touch('touchmove', [{ identifier: 2, clientX: stick.clientX - 200, clientY: stick.clientY + 150 }]);
  assert.deepEqual({ ...values }, { 0: 1, 16: 0, 17: 26214, 18: 19660, 19: 0 });

  // Z is on the page twice; both copies light.
  host.touch('touchmove', [{ identifier: 1, ...middle('.vgp-z') }]);
  assert.deepEqual({ ...values }, { 0: 0, 12: 1, 16: 0, 17: 26214, 18: 19660, 19: 0 });
  assert.deepEqual(active(), ['vgp-z active', 'vgp-z active']);

  host.touch('touchcancel', [{ identifier: 2, clientX: 0, clientY: 0 }]);
  assert.deepEqual({ ...values }, { 0: 0, 12: 1, 16: 0, 17: 0, 18: 0, 19: 0 });
  host.touch('touchend', [{ identifier: 1, clientX: 0, clientY: 0 }]);
  assert.deepEqual({ ...values }, { 0: 0, 12: 0, 16: 0, 17: 0, 18: 0, 19: 0 });
  assert.deepEqual(active(), []);
  assert.equal(host.prevented, 7, 'every touch on the controls is kept from the page');

  host.touch('touchstart', [{ identifier: 3, ...middle('.vgp-b') }]);
  pad.setVisible(false);
  assert.equal(values[1], 0, 'hiding lets go of everything');
  assert.equal(host.overlay()?.style.display, 'none');
  assert.equal(host.game.style.margin, 'auto 0');
  pad.setVisible(true);
  assert.equal(host.game.style.margin, '0');

  host.touch('touchstart', [{ identifier: 4, ...middle('.vgp-cu') }]);
  assert.equal(values[23], 1);
  pad.destroy();
  assert.equal(values[23], 0, 'taking the controls away lets go of everything');
  assert.equal(host.overlay(), null);
  assert.equal(host.game.style.margin, '');
  assert.deepEqual(host.logs, ['[virtual-gamepad] initialized', '[virtual-gamepad] destroyed']);
});

test('Rollback retains a virtual tap for one input frame and discards cancelled and cleared presses', () => {
  let accepting = true;
  const host = Object.assign(newPage(LAYOUTS[0] ?? assert.fail('no layouts')), {
    KNShared: { canBufferTouchButtons: () => accepting },
  });
  const pad = startVirtualGamepad(host);
  pad.init();
  const values = host.KNState?.touchInput ?? assert.fail('no touchInput');
  const contact = (selector: string): PadTouch => {
    const button = host
      .overlay()
      ?.querySelectorAll(selector)
      .find((el) => host.boxOf(el).width > 0);
    const box = host.boxOf(button ?? assert.fail(`no button for ${selector}`));
    return { identifier: 1, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  };
  const touch = contact('.vgp-z');
  const attack = contact('.vgp-a');

  assert.equal(pad.takeBufferedButtons(), undefined);
  host.touch('touchstart', [touch]);
  host.touch('touchend', [touch]);
  assert.equal(values[12], 0);
  host.touch('touchstart', [touch]);
  host.touch('touchcancel', [touch]);
  assert.deepEqual(pad.takeBufferedButtons(), new Set([12]));
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [touch]);
  assert.equal(values[12], 1);
  assert.equal(pad.takeBufferedButtons(), undefined);
  host.touch('touchend', [touch]);
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [touch]);
  host.touch('touchend', [touch]);
  pad.setVisible(false);
  pad.setVisible(true);
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [touch]);
  host.touch('touchcancel', [touch]);
  assert.equal(pad.takeBufferedButtons(), undefined);

  accepting = false;
  host.touch('touchstart', [touch]);
  host.touch('touchend', [touch]);
  accepting = true;
  assert.equal(pad.takeBufferedButtons(), undefined);
  pad.clearBufferedButtons();
  host.touch('touchstart', [touch]);
  host.touch('touchend', [touch]);
  assert.deepEqual(pad.takeBufferedButtons(), new Set([12]));
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [attack]);
  host.touch('touchmove', [touch]);
  host.touch('touchend', [touch]);
  assert.deepEqual(pad.takeBufferedButtons(), new Set([12]));
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [{ identifier: 1, clientX: -5, clientY: -5 }]);
  host.touch('touchmove', [touch]);
  host.touch('touchend', [touch]);
  assert.deepEqual(pad.takeBufferedButtons(), new Set([12]));
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [touch]);
  assert.equal(pad.takeBufferedButtons(), undefined);
  host.touch('touchend', [touch]);
  host.touch('touchstart', [touch]);
  host.touch('touchend', [touch]);
  assert.equal(values[12], 0);
  assert.equal(pad.takeBufferedButtons(), undefined, 'the game gets a released frame first');
  assert.deepEqual(pad.takeBufferedButtons(), new Set([12]));
  assert.equal(pad.takeBufferedButtons(), undefined);
});

test('a button remains held until every finger on it releases', () => {
  const host = newPage(LAYOUTS[0] ?? assert.fail('no layouts'));
  const pad = startVirtualGamepad(host);
  pad.init();
  const button = host
    .overlay()
    ?.querySelectorAll('.vgp-a')
    .find((el) => host.boxOf(el).width > 0);
  const box = host.boxOf(button ?? assert.fail('no A button'));
  const point = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  const first = { identifier: 1, ...point };
  const second = { identifier: 2, ...point };
  const values = host.KNState?.touchInput ?? assert.fail('no touchInput');
  host.touch('touchstart', [first]);
  host.touch('touchstart', [second]);
  host.touch('touchend', [first]);
  assert.equal(values[0], 1);
  host.touch('touchend', [second]);
  assert.equal(values[0], 0);

  host.touch('touchstart', [first, second]);
  host.touch('touchmove', [{ ...first, clientX: -100, clientY: -100 }]);
  assert.equal(values[0], 1, 'sliding one finger away keeps the other finger held');
  host.touch('touchcancel', [second]);
  assert.equal(values[0], 0);
});

test('a short overlapping tap survives cancellation of the first contact', () => {
  const host = Object.assign(newPage(LAYOUTS[0] ?? assert.fail('no layouts')), {
    KNShared: { canBufferTouchButtons: () => true },
  });
  const pad = startVirtualGamepad(host);
  pad.init();
  const button = host
    .overlay()
    ?.querySelectorAll('.vgp-a')
    .find((el) => host.boxOf(el).width > 0);
  const box = host.boxOf(button ?? assert.fail('no A button'));
  const point = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  const first = { identifier: 1, ...point };
  const second = { identifier: 2, ...point };
  host.touch('touchstart', [first, second]);
  host.touch('touchcancel', [first]);
  host.touch('touchend', [second]);
  assert.deepEqual(pad.takeBufferedButtons(), new Set([0]));
  assert.equal(pad.takeBufferedButtons(), undefined);

  host.touch('touchstart', [first, second]);
  host.touch('touchcancel', [first, second]);
  assert.equal(pad.takeBufferedButtons(), undefined, 'cancelled contacts do not create a tap');
});

test('M16: releasing one finger does not clear a button still held by another finger, and touchmove reuses cached rects', () => {
  const layout = LAYOUTS[0] ?? assert.fail('missing layout fixture');
  const host = new FakePage(layout);
  const values = host.KNState?.touchInput ?? assert.fail('missing touchInput');
  const pad = startVirtualGamepad(host);
  pad.init();
  const middle = (className: string): ScreenPoint => {
    const button = host
      .overlay()
      ?.querySelectorAll(className)
      .find((el) => host.boxOf(el).width > 0);
    const box = host.boxOf(button ?? assert.fail(`${className} is not shown`));
    return { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  };

  const a = middle('.vgp-a');
  const b = middle('.vgp-b');
  // Two fingers press A simultaneously; lifting finger 1 must keep A held until finger 2 lifts.
  host.touch('touchstart', [{ identifier: 10, ...a }]);
  host.touch('touchstart', [{ identifier: 11, ...a }]);
  assert.equal(values[0], 1);
  host.touch('touchend', [{ identifier: 10, ...a }]);
  assert.equal(values[0], 1, 'A must remain pressed while finger 11 still holds it');
  host.touch('touchmove', [{ identifier: 11, ...b }]);
  assert.equal(values[0], 0, 'A releases once finger 11 slides off it');
  assert.equal(values[1], 1, 'B engages when finger 11 slides onto it');
  host.touch('touchend', [{ identifier: 11, ...b }]);
  assert.equal(values[1], 0);
  pad.destroy();
});

test('document.head mounts <style id="vgp-styles"> once; taps use cached buttons and skip redundant setVisible', () => {
  const layout = LAYOUTS[0] ?? assert.fail('no layouts');
  const host = newPage(layout, { withHead: true });
  const pad = startVirtualGamepad(host);
  pad.init();

  const overlay = host.overlay() ?? assert.fail('overlay missing');
  assert.equal(overlay.markup, OVERLAY_BODY_HTML, 'no <style> inside #virtual-gamepad when head exists');
  const styleEl = host.document.getElementById(STYLE_ID);
  assert.ok(styleEl, '<style id="vgp-styles"> mounted in document.head');
  assert.equal(styleEl.textContent, OVERLAY_CSS);
  assert.equal(host.head?.children.filter((el) => el.id === STYLE_ID).length, 1);

  // Destroy + re-init must not duplicate <style id="vgp-styles">.
  pad.destroy();
  pad.init();
  assert.equal(host.head?.children.filter((el) => el.id === STYLE_ID).length, 1);

  // Spy on querySelectorAll and classList.toggle during taps: zero active-button DOM queries, toggle only on transition.
  const overlay2 = host.overlay() ?? assert.fail('overlay missing after re-init');
  let activeQueryCalls = 0;
  const origQueryAll = overlay2.querySelectorAll.bind(overlay2);
  overlay2.querySelectorAll = (sel: string) => {
    if (sel.includes('data-idx')) activeQueryCalls++;
    return origQueryAll(sel);
  };
  const aBtn = origQueryAll('.vgp-a').find((el) => host.boxOf(el).width > 0) ?? assert.fail('missing A');
  const aBox = host.boxOf(aBtn);
  let toggleCalls = 0;
  const origToggle = aBtn.classList.toggle.bind(aBtn.classList);
  aBtn.classList.toggle = (name: string, force: boolean) => {
    toggleCalls++;
    return origToggle(name, force);
  };

  host.touch('touchstart', [
    { identifier: 1, clientX: aBox.left + aBox.width / 2, clientY: aBox.top + aBox.height / 2 },
  ]);
  host.touch('touchstart', [
    { identifier: 2, clientX: aBox.left + aBox.width / 2, clientY: aBox.top + aBox.height / 2 },
  ]);
  assert.equal(activeQueryCalls, 0, 'button taps never run querySelectorAll for data-idx');
  assert.equal(toggleCalls, 1, 'second finger on active button does not re-toggle classList');
  host.touch('touchend', [{ identifier: 1, clientX: 0, clientY: 0 }]);
  assert.equal(toggleCalls, 1, 'A stays active while second finger holds it');
  host.touch('touchend', [{ identifier: 2, clientX: 0, clientY: 0 }]);
  assert.equal(toggleCalls, 2, 'A dims once last finger lifts');

  // setVisible skips redundant DOM writes when unchanged or destroyed.
  let marginWrites = 0;
  let curMargin = host.game.style.margin;
  Object.defineProperty(host.game.style, 'margin', {
    get: () => curMargin,
    set: (v: string) => {
      marginWrites++;
      curMargin = v;
    },
    configurable: true,
  });
  pad.setVisible(true);
  assert.equal(marginWrites, 0);
  pad.setVisible(false);
  assert.equal(marginWrites, 1);
  pad.setVisible(false);
  assert.equal(marginWrites, 1);
  pad.destroy();
  const writesBefore = marginWrites;
  pad.setVisible(false);
  pad.setVisible(true);
  assert.equal(marginWrites, writesBefore, 'setVisible is a no-op when destroyed');
});

test('touchstart falls back to single nearest button within slop without double-pressing neighbors', () => {
  const layout = LAYOUTS[0] ?? assert.fail('no layouts');
  const host = newPage(layout, { withHead: true });
  const pad = startVirtualGamepad(host);
  pad.init();
  const values = host.KNState?.touchInput ?? assert.fail('no touchInput');

  const shownStart = host
    .overlay()
    ?.querySelectorAll('.vgp-start')
    .find((el) => host.boxOf(el).width > 0);
  const startBox = host.boxOf(shownStart ?? assert.fail('Start not shown'));
  // 4px above Start's top edge: outside exact rect, inside SLOP_PX (8px).
  host.touch('touchstart', [
    { identifier: 10, clientX: startBox.left + startBox.width / 2, clientY: startBox.top - 4 },
  ]);
  assert.equal(values[3], 1, 'near-edge tap on Start registers on touchstart');
  const pressedIndices = Object.entries(values).filter(([, v]) => v === 1);
  assert.equal(pressedIndices.length, 1, 'single-nearest slop never presses two buttons');
  host.touch('touchend', [{ identifier: 10, clientX: 0, clientY: 0 }]);
  assert.equal(values[3], 0);
});
