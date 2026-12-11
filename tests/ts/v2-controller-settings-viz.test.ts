import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGamepadManager, type PadReading } from '../../web/input/gamepad-manager.ts';
import { settingScope } from '../../web/ui/controller-settings/logic.ts';
import { RANGE_KEY, SENSITIVITY_KEY } from '../../web/ui/controller-settings/model.ts';
import {
  buildAnalogTuningSection,
  buildDeadzonesSection,
  createDomEl,
  createStickPreview,
} from '../../web/ui/controller-settings/viz.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SVG_NS = 'http://www.w3.org/2000/svg';

class FakeText {
  textContent: string;
  constructor(text: string) {
    this.textContent = text;
  }
}

class FakeNode {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  id = '';
  className = '';
  value = '';
  hidden = false;
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, ((ev: Event) => void)[]>();
  readonly childNodes: (FakeNode | FakeText)[] = [];
  private textValue: string | null = null;

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (name: string) => {
        const set = new Set(tokens());
        set.add(name);
        this.className = [...set].join(' ');
      },
      remove: (name: string) => {
        this.className = tokens()
          .filter((t) => t !== name)
          .join(' ');
      },
      contains: (name: string) => tokens().includes(name),
    };
  }

  get textContent(): string | null {
    if (this.childNodes.length === 0) return this.textValue;
    return this.childNodes.map((c) => (c instanceof FakeText ? c.textContent : (c.textContent ?? ''))).join('');
  }

  set textContent(val: string | null) {
    this.childNodes.length = 0;
    this.textValue = val;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'id') this.id = value;
    else if (name === 'class') this.className = value;
    else if (name === 'value') this.value = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  appendChild(child: FakeNode | FakeText): FakeNode | FakeText {
    this.childNodes.push(child);
    return child;
  }

  append(...children: (FakeNode | FakeText)[]): void {
    for (const c of children) this.appendChild(c);
  }

  fire(type: string): void {
    for (const fn of (this.listeners.get(type) ?? []).slice()) fn(new Event(type));
  }

  descendants(): FakeNode[] {
    const out: FakeNode[] = [];
    for (const c of this.childNodes) {
      if (c instanceof FakeNode) {
        out.push(c);
        out.push(...c.descendants());
      }
    }
    return out;
  }
}

function createFakeDoc() {
  const created = new WeakMap<FakeNode | Node, FakeNode>();
  // SAFETY: bare test-double populated with DOM factory methods consumed by viz.ts.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      createElement: (tag: string) => {
        const node = new FakeNode(tag.toUpperCase());
        created.set(node, node);
        return node;
      },
      createElementNS: (ns: string, tag: string) => new FakeNode(tag, ns),
      createTextNode: (text: string) => new FakeText(text),
    }),
  );
  const toFake = (node: Node): FakeNode => {
    const found = created.get(node);
    assert.ok(found, 'expected FakeNode created by createFakeDoc');
    return found;
  };
  return { doc, toFake };
}

test('createDomEl and createStickPreview build SVG_NS stick drawings, update coords/trails, and clamp non-finite axes', () => {
  const { doc, toFake } = createFakeDoc();
  let clicked = 0;
  const btn = createDomEl(
    doc,
    'button',
    { id: 'b1', className: 'cls', type: 'button', onClick: () => (clicked += 1) },
    'Go',
  );
  const btnFake = toFake(btn);
  btnFake.fire('click');
  assert.equal(clicked, 1);
  assert.equal(btnFake.id, 'b1');

  const padAxes = [0.5, -0.5, 1, -1];
  const pads: (PadReading | null)[] = [
    { id: 'Xbox', mapping: 'standard', buttons: [{ pressed: false }], axes: padAxes },
  ];
  const gm = createGamepadManager({
    getGamepads: () => pads,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    getRomHash: () => null,
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });
  gm.start({ playerSlot: 0 });

  const preview = createStickPreview(doc, gm);
  preview.update(0); // safe no-op before build()

  const hostEl = doc.createElement('div');
  const host = toFake(hostEl);
  preview.build(hostEl);

  const svgs = host.descendants().filter((n) => n.tagName === 'svg');
  assert.equal(svgs.length, 2);
  assert.equal(svgs[0]?.namespaceURI, SVG_NS);
  assert.equal(svgs[0]?.getAttribute('width'), '120');
  assert.equal(svgs[1]?.getAttribute('width'), '80');

  const noPadEl = host.descendants().find((n) => n.className.includes('cs-no-gamepad'))!;
  assert.equal(noPadEl.hidden, true);

  // Active pad update: sets dot cx/cy, trail cx/cy, and coords text
  preview.update(0);
  const leftDot = svgs[0]!.descendants().find((n) => n.className === 'cs-dot')!;
  const leftTrail1 = svgs[0]!.descendants().find((n) => n.className === 'cs-trail-1')!;
  const leftTrail2 = svgs[0]!.descendants().find((n) => n.className === 'cs-trail-2')!;
  assert.equal(leftDot.getAttribute('cx'), String(60 + 0.5 * 52));
  assert.equal(leftDot.getAttribute('cy'), String(60 - 0.5 * 52));
  assert.equal(leftTrail1.getAttribute('cx'), '60');
  assert.equal(leftTrail2.getAttribute('cx'), '60');

  // Second update moves trail1 to previous dot position
  padAxes[0] = -1;
  padAxes[1] = 1;
  preview.update(0);
  assert.equal(leftTrail1.getAttribute('cx'), String(60 + 0.5 * 52));
  assert.equal(leftDot.getAttribute('cx'), String(60 - 52));

  // Non-finite axes are sanitized to 0 (never 'NaN' in SVG attributes or trail)
  padAxes[0] = Number.NaN;
  padAxes[1] = Number.POSITIVE_INFINITY;
  padAxes[2] = Number.NEGATIVE_INFINITY;
  preview.update(0);
  assert.equal(leftDot.getAttribute('cx'), '60');
  assert.equal(leftDot.getAttribute('cy'), '60');
  const coords = host.descendants().filter((n) => n.className.includes('cs-viz-coords'));
  assert.equal(coords[0]?.textContent, 'X:   0%  Y:   0%');

  // Slot without gamepad toggles no-gamepad notice visible
  preview.update(2);
  assert.equal(noPadEl.hidden, false);
  assert.equal(noPadEl.classList.contains('hidden'), false);

  preview.reset();
  preview.update(0); // safe no-op after reset()
  gm.stop();
});

test('buildAnalogTuningSection and buildDeadzonesSection clamp values and update settings on input', () => {
  const { doc, toFake } = createFakeDoc();
  const saved = new Map<string, string>();
  const gm = createGamepadManager({
    getGamepads: () => [],
    storage: {
      getItem: (k) => saved.get(k) ?? null,
      setItem: (k, v) => void saved.set(k, v),
      removeItem: (k) => void saved.delete(k),
    },
    getRomHash: () => 'ROM99',
    now: () => 0,
    listen: () => {},
    unlisten: () => {},
    every: () => () => {},
    warn: () => {},
  });

  const parentEl = doc.createElement('div');
  const parent = toFake(parentEl);
  let perGame = false;
  const scope = () => settingScope(perGame);
  buildAnalogTuningSection(doc, parentEl, gm, scope);
  buildDeadzonesSection(doc, parentEl, gm, scope);

  const inputs = parent.descendants().filter((n) => n.tagName === 'INPUT');
  assert.equal(inputs.length, 6);

  // Range slider -> global
  inputs[0]!.value = '80';
  inputs[0]!.fire('input');
  assert.equal(saved.get(RANGE_KEY), '80');

  // Sensitivity slider -> clamped [0.5, 2.0] and saved per-game when scope switches
  perGame = true;
  inputs[1]!.value = '10'; // below min 50 -> clamped to 0.5
  inputs[1]!.fire('input');
  assert.equal(saved.get(`kn-gamepad:ROM99:${SENSITIVITY_KEY}`), '0.5');

  inputs[1]!.value = '175';
  inputs[1]!.fire('input');
  assert.equal(saved.get(`kn-gamepad:ROM99:${SENSITIVITY_KEY}`), '1.75');

  // Deadzone sliders -> clamped [0, 0.5]
  inputs[2]!.value = '99'; // above max 50 -> clamped to 0.5
  inputs[2]!.fire('input');
  assert.equal(saved.get('kn-gamepad:ROM99:kn-deadzone-lx'), '0.5');

  inputs[5]!.value = '20';
  inputs[5]!.fire('input');
  assert.equal(saved.get('kn-gamepad:ROM99:kn-deadzone-cy'), '0.2');
});

test('web/ui/controller-settings/viz.ts satisfies <= 500 LOC, CSP, zero window.*, zero any', () => {
  const src = readFileSync(join(ROOT, 'web/ui/controller-settings/viz.ts'), 'utf8');
  const lines = src.split('\n').length;
  assert.ok(lines <= 500, `viz.ts exceeds 500 LOC (${lines})`);
  assert.equal(/\bwindow\./.test(src), false);
  assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(src), false);
  assert.equal(/\.style\./.test(src), false);
  assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(src), false);
  assert.ok(src.includes('http://www.w3.org/2000/svg'));
});
