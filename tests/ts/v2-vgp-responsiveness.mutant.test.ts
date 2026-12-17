import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { bindLiveInputControls } from '../../web/play/controls.ts';
import type { VgpRect } from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
import { VgpModel } from '../../web/ui/virtual-gamepad/vgp-model.ts';
import * as StickMod from '../../web/ui/virtual-gamepad/vgp-stick.ts';
import * as ViewMod from '../../web/ui/virtual-gamepad/vgp-view.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'kn-vgp-resp-'));
let seq = 0;
test.after(() => rmSync(tmp, { recursive: true, force: true }));

async function compileMutant<T>(relPath: string, find: string, replace: string): Promise<T> {
  const abs = join(ROOT, relPath);
  const src = readFileSync(abs, 'utf8');
  assert.ok(src.includes(find), `mutant target not found in ${relPath}: ${find}`);
  const contents = src.replace(find, replace);
  const outfile = join(tmp, `${++seq}.mjs`);
  await build({
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    stdin: { contents, resolveDir: dirname(abs), loader: 'ts' },
    outfile,
  });
  // SAFETY: esbuild compiled our isolated in-memory TypeScript mutant to an ESM module matching T's exports.
  return import(pathToFileURL(outfile).href) as Promise<T>;
}

class FakeNode extends EventTarget {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  readonly children: FakeNode[] = [];
  id = '';
  hidden = false;
  textContent: string | null = '';
  rect: VgpRect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  readonly classList = {
    toggle: (n: string, f?: boolean): boolean => {
      const next = f ?? !this.classes.has(n);
      if (next) this.classes.add(n);
      else this.classes.delete(n);
      return next;
    },
    contains: (n: string): boolean => this.classes.has(n),
    remove: (...ns: string[]): void => void ns.forEach((n) => this.classes.delete(n)),
  };
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  get className(): string {
    return [...this.classes].join(' ');
  }
  set className(v: string) {
    this.classes.clear();
    for (const part of v.split(/\s+/)) if (part) this.classes.add(part);
    this.attrs.set('class', v);
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
    if (k === 'class') this.className = v;
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }
  appendChild<C extends FakeNode>(c: C): C {
    this.children.push(c);
    return c;
  }
  append(...cs: FakeNode[]): void {
    this.children.push(...cs);
  }
  remove(): void {}
  getBoundingClientRect(): VgpRect {
    return this.rect;
  }
  findByClass(cls: string): FakeNode[] {
    const out: FakeNode[] = [];
    for (const c of this.children) {
      if (c.classes.has(cls)) out.push(c);
      out.push(...c.findByClass(cls));
    }
    return out;
  }
}

function asFakeNode(node: EventTarget): FakeNode {
  assert.ok(node instanceof FakeNode, 'expected FakeNode');
  return node;
}

function makeFakeViewEnv() {
  const prevElement = globalThis.Element;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const noop = () => {};
  const makeNode = (tag: string) => new FakeNode(tag);
  const body = makeNode('body');
  const docEl = makeNode('html');
  docEl.rect = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
  const et = new EventTarget();
  // SAFETY: bare object provides the exact Document members invoked by mountVgpView.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      documentElement: docEl,
      hidden: false,
      createElement: makeNode,
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      addEventListener: et.addEventListener.bind(et),
      removeEventListener: et.removeEventListener.bind(et),
      dispatchEvent: et.dispatchEvent.bind(et),
    }),
  );
  Reflect.set(globalThis, 'Element', FakeNode);
  globalThis.addEventListener = noop;
  globalThis.removeEventListener = noop;
  return {
    doc,
    restore() {
      if (prevElement === undefined) Reflect.deleteProperty(globalThis, 'Element');
      else globalThis.Element = prevElement;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    },
  };
}

test('K4 VGP responsiveness mutants fail RED: cardinal cliff, unscaled portrait radius, touchstart reflow, C-latch lag, dialog scan', async () => {
  // 1. Cardinal 0.4 dead-cone cliff mutant
  const mCliff = await compileMutant<typeof StickMod>(
    'web/ui/virtual-gamepad/vgp-stick.ts',
    'const ny = dy / clampedDist;',
    'const ny = Math.abs(dy) < Math.abs(dx) * 0.4 ? 0 : dy / clampedDist;',
  );
  const origin = { x: 200, y: 300 };
  assert.ok(StickMod.stickReading(origin, 250, 315).ly > 0);
  assert.equal(mCliff.stickReading(origin, 250, 315).ly, 0);

  // 2. Portrait unscaled travel radius mutant
  const mRadius = await compileMutant<typeof StickMod>(
    'web/ui/virtual-gamepad/vgp-stick.ts',
    'return Math.max(MIN_STICK_RADIUS, Math.min(STICK_RADIUS, minDim * STICK_TRAVEL_RATIO));',
    'return STICK_RADIUS;',
  );
  const portraitZone = { left: 10, top: 400, right: 96, bottom: 486, width: 86, height: 86 };
  const pCenter = StickMod.stickOrigin(portraitZone);
  const pRimX = pCenter.x + 34;
  assert.equal(
    StickMod.stickReading(pCenter, pRimX, pCenter.y, { radius: StickMod.stickTravelRadius(portraitZone) }).lx,
    StickMod.N64_STICK_MAX,
  );
  assert.ok(
    mRadius.stickReading(pCenter, pRimX, pCenter.y, { radius: mRadius.stickTravelRadius(portraitZone) }).lx <
      StickMod.N64_STICK_MAX,
  );

  // 3. touchstart geometry cache invalidation mutant
  const checkTouchCache = (viewApi: typeof ViewMod): number => {
    const env = makeFakeViewEnv();
    const sab = createInputSab();
    const model = new VgpModel({ hasCoarsePointer: true, maxTouchPoints: 5 });
    const view = viewApi.mountVgpView({
      doc: env.doc,
      model,
      sink: viewApi.createSabInputSink(new InputSabWriter(sab)),
      getComputedStyle: () => ({ borderTopLeftRadius: '25px' }),
    });
    try {
      const root = asFakeNode(view.root);
      const aBtn = root.findByClass('vgp-a')[0]!;
      aBtn.rect = { left: 300, top: 540, right: 350, bottom: 590, width: 50, height: 50 };
      let reads = 0;
      const origRect = aBtn.rect;
      aBtn.getBoundingClientRect = () => ((reads += 1), origRect);
      const touchEv = (type: string, id: number) =>
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          changedTouches: [{ identifier: id, clientX: 325, clientY: 565, target: aBtn }],
        });
      root.dispatchEvent(touchEv('touchstart', 1));
      root.dispatchEvent(touchEv('touchend', 1));
      root.dispatchEvent(touchEv('touchstart', 2));
      root.dispatchEvent(touchEv('touchend', 2));
      return reads;
    } finally {
      view.dispose();
      env.restore();
    }
  };
  assert.equal(checkTouchCache(ViewMod), 1);
  const mCache = await compileMutant<typeof ViewMod>(
    'web/ui/virtual-gamepad/vgp-view.ts',
    'onContactStart: handleContactStart,',
    'onBeginBatch: (k) => { if (k === "touch") buttonGeomCache = null; }, onContactStart: handleContactStart,',
  );
  assert.equal(checkTouchCache(mCache), 2);

  // 4. Held C-button 1-frame release lag mutant in input-sab.ts
  const checkCRelease = (sabApi: {
    createInputSab: typeof createInputSab;
    InputSabWriter: typeof InputSabWriter;
    InputSabReader: typeof InputSabReader;
  }): number => {
    const sab = sabApi.createInputSab();
    const w = new sabApi.InputSabWriter(sab);
    const r = new sabApi.InputSabReader(sab);
    w.publish({ buttons: 0, lx: 0, ly: 0, cx: 83, cy: 0 });
    r.consumeForward();
    w.publish({ buttons: 0, lx: 0, ly: 0, cx: 83, cy: 0 });
    w.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    return r.consumeForward().cx;
  };
  assert.equal(checkCRelease({ createInputSab, InputSabWriter, InputSabReader }), 0);
  const mSab = await compileMutant<{
    createInputSab: typeof createInputSab;
    InputSabWriter: typeof InputSabWriter;
    InputSabReader: typeof InputSabReader;
  }>('web/input/input-sab.ts', 'const latchCx = cx !== 0 && cx !== prevCx;', 'const latchCx = cx !== 0;');
  assert.equal(checkCRelease(mSab), 83);

  // 5. controls.ts querySelectorAll dialog scan during touchmove with no keyboard input
  const checkControlsQsa = (ctrlApi: { bindLiveInputControls: typeof bindLiveInputControls }): number => {
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancel = globalThis.cancelAnimationFrame;
    const prevAdd = globalThis.addEventListener;
    const prevRemove = globalThis.removeEventListener;
    let qsa = 0;
    const et = new EventTarget();
    // SAFETY: minimal Document stub tracking querySelectorAll invocations during touch updates.
    const bareDoc = Object.create(null) satisfies object as Document;
    const doc = Object.defineProperties(
      bareDoc,
      Object.getOwnPropertyDescriptors({
        hidden: false,
        activeElement: null,
        hasFocus: () => true,
        querySelectorAll: () => ((qsa += 1), []),
        addEventListener: et.addEventListener.bind(et),
        removeEventListener: et.removeEventListener.bind(et),
        dispatchEvent: et.dispatchEvent.bind(et),
      }),
    );
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.addEventListener = () => {};
    globalThis.removeEventListener = () => {};
    const binding = ctrlApi.bindLiveInputControls(createInputSab(), doc, { getGamepads: () => [] });
    try {
      binding.setTouchStick(40, -20);
      return qsa;
    } finally {
      binding.dispose();
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancel;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    }
  };
  assert.equal(checkControlsQsa({ bindLiveInputControls }), 0);
  const mCtrl = await compileMutant<{ bindLiveInputControls: typeof bindLiveInputControls }>(
    'web/play/controls.ts',
    'const suppressed = tracker.hasPendingInput() ? isSuppressed(target.activeElement ?? null, dialogOpen) : false;',
    'const suppressed = isSuppressed(target.activeElement ?? null, dialogOpen);',
  );
  assert.equal(checkControlsQsa(mCtrl), 1);
});

test('vgp-view publishes SAB inputs before DOM mutations and streaming-runtime includes touchmove fast-send', () => {
  const env = makeFakeViewEnv();
  const sab = createInputSab();
  const model = new VgpModel({ hasCoarsePointer: true, maxTouchPoints: 5 });
  const events: string[] = [];
  const baseSink = ViewMod.createSabInputSink(new InputSabWriter(sab));
  const spySink: ViewMod.VgpInputSink = {
    setTouchButton: (m, p) => {
      events.push('sink-btn');
      baseSink.setTouchButton(m, p);
    },
    setTouchStick: (lx, ly) => {
      events.push('sink-stick');
      baseSink.setTouchStick(lx, ly);
    },
    setTouchCStick: (cx, cy) => {
      events.push('sink-cstick');
      baseSink.setTouchCStick?.(cx, cy);
    },
    setTouchButtons: (b, cx, cy) => {
      events.push('sink-batch');
      baseSink.setTouchButtons?.(b, cx, cy);
    },
    clearLatches: () => baseSink.clearLatches?.(),
  };
  const view = ViewMod.mountVgpView({
    doc: env.doc,
    model,
    sink: spySink,
    getComputedStyle: () => ({ borderTopLeftRadius: '25px' }),
  });
  try {
    const origSetAttr = view.stickKnob.setAttribute.bind(view.stickKnob);
    view.stickKnob.setAttribute = (k: string, v: string) => {
      if (k === 'transform') events.push('dom-knob');
      origSetAttr(k, v);
    };
    const stickZone = asFakeNode(view.stickZone);
    stickZone.rect = { left: 20, top: 500, right: 140, bottom: 620, width: 120, height: 120 };
    events.length = 0;
    view.root.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 120, clientY: 560, target: view.stickZone }],
      }),
    );
    assert.deepEqual(events, ['sink-stick', 'dom-knob']);

    const streamSrc = readFileSync(join(ROOT, 'web/play/streaming-runtime.ts'), 'utf8');
    assert.match(streamSrc, /'touchstart',\s*'touchmove',\s*'touchend'/);
  } finally {
    view.dispose();
    env.restore();
  }
});
