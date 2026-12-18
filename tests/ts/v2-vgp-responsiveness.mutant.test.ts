import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createInputSab, InputSabReader, InputSabWriter } from '../../web/input/input-sab.ts';
import { bindLiveInputControls } from '../../web/play/controls.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { mountStreamingRuntime } from '../../web/play/streaming-runtime.ts';
import { mountVgpRuntime } from '../../web/play/vgp-runtime.ts';
import { N64_BTN_A, N64_BTN_B, VGP_C_AXIS_MAX, type VgpRect } from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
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
      createTextNode: (s: string) => ({ textContent: s }),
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
    body,
    restore() {
      if (prevElement === undefined) Reflect.deleteProperty(globalThis, 'Element');
      else globalThis.Element = prevElement;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    },
  };
}

test('K4 VGP responsiveness mutants fail RED: upper-zone jump, walk-lock curve, touchstart reflow, C-latch lag, dialog scan', async () => {
  // 1. Floating-origin upper-zone jump mutant (fixed center emits negative -ly jump on upper-half touch)
  const mFixedOrigin = await compileMutant<typeof StickMod>(
    'web/ui/virtual-gamepad/vgp-stick.ts',
    'x: Math.max(zone.left + marginX, Math.min(zone.right - marginX, touchX)),',
    'x: zone.left + zone.width / 2,',
  );
  const mFixedOriginBoth = await compileMutant<typeof StickMod>(
    'web/ui/virtual-gamepad/vgp-stick.ts',
    'y: Math.max(zone.top + marginY, Math.min(zone.bottom - marginY, touchY)),',
    'y: zone.top + zone.height / 2,',
  );
  const portraitZone = { left: 10, top: 400, right: 96, bottom: 486, width: 86, height: 86 };
  const touchX = 53;
  const touchY = 410; // Upper half of stick zone before pulling down
  const realOrigin = StickMod.stickOrigin(portraitZone, touchX, touchY);
  const mutOrigin = mFixedOriginBoth.stickOrigin(portraitZone, touchX, touchY);
  assert.equal(StickMod.stickReading(realOrigin, touchX, touchY).ly, 0);
  assert.ok(StickMod.stickReading(realOrigin, touchX, 455).ly > 0);
  assert.ok(mFixedOriginBoth.stickReading(mutOrigin, touchX, touchY).ly < -35);
  assert.equal(mFixedOrigin.stickOrigin(portraitZone, 20, 443).x, 53);

  // 2. Linear response curve mutant (0.28 initial flick crosses into walk range vs EDGE_EXPONENT = 1.3 staying < 12)
  const mLinearCurve = await compileMutant<typeof StickMod>(
    'web/ui/virtual-gamepad/vgp-stick.ts',
    'output = Math.min(1, Math.pow(remapped, EDGE_EXPONENT) * sensitivity);',
    'output = Math.min(1, remapped * sensitivity);',
  );
  const origin = { x: 200, y: 300 };
  assert.ok(StickMod.stickReading(origin, 214, 300).lx < 12);
  assert.ok(mLinearCurve.stickReading(origin, 214, 300).lx >= 12);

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
    view.root.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 80, clientY: 560, target: view.stickZone }],
      }),
    );
    events.length = 0;
    view.root.dispatchEvent(
      Object.assign(new Event('touchmove', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 120, clientY: 560 }],
      }),
    );
    assert.deepEqual(events, ['sink-stick', 'dom-knob']);
  } finally {
    view.dispose();
    env.restore();
  }
});

test('streaming-runtime flushes touchmove and touchcancel immediately via microtask without waiting for rAF', async () => {
  const noop = () => {};
  const et = new EventTarget();
  type StreamOpts = Parameters<typeof mountStreamingRuntime>[0];
  type ViewerEl = ReturnType<StreamOpts['doc']['createElement']>;
  const mkNode = (id: string): ViewerEl => ({
    id,
    hidden: false,
    parentNode: null,
    classList: { add: noop, remove: noop, toggle: () => false },
    appendChild: (n) => ((n.parentNode = stage), n),
    removeChild: (n) => ((n.parentNode = null), n),
    remove: noop,
    setAttribute: noop,
    addEventListener: noop,
    removeEventListener: noop,
  });
  const stage = mkNode(PLAY_IDS.stage);
  const els = new Map<string, ViewerEl>([
    [PLAY_IDS.overlay, mkNode(PLAY_IDS.overlay)],
    [PLAY_IDS.game, mkNode(PLAY_IDS.game)],
    [PLAY_IDS.toolbar, mkNode(PLAY_IDS.toolbar)],
  ]);
  const counts = new Map<string, number>();
  const doc: StreamOpts['doc'] = {
    getElementById: (id) => els.get(id) ?? null,
    createElement: mkNode,
    addEventListener: (t, fn, opts) => {
      counts.set(t, (counts.get(t) ?? 0) + 1);
      et.addEventListener(t, fn, opts);
    },
    removeEventListener: (t, fn) => {
      counts.set(t, Math.max(0, (counts.get(t) ?? 0) - 1));
      et.removeEventListener(t, fn);
    },
  };
  const inputSab = createInputSab();
  const writer = new InputSabWriter(inputSab);
  const sent: Uint8Array[] = [];
  const rt = mountStreamingRuntime({
    doc,
    stage,
    inputSab,
    sfu: { sendInputs: (p) => void sent.push(p), isConnected: () => true },
    getLocalSlot: () => 1,
    getSourceCanvas: () => null,
    getAudioTrack: () => null,
    onStatus: noop,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
  });
  try {
    rt.syncRoomView({
      roomId: 'RM1',
      roomVersion: 1,
      engineVersion: 'v2',
      mode: 'streaming',
      listed: false,
      hasPassword: false,
      captureAllowed: false,
      roomOwnerId: 'p0',
      matchHostSlot: 0,
      delay: 0,
      gameId: 'smash64',
      romSha256: '0'.repeat(64),
      sessionSaveHash: null,
      attemptSlots: [0, 1],
      sfuProvider: 'cloudflare-realtime',
      sfuPeers: [{ slot: 0, sessionId: 'sfu-host-1' }],
      attemptId: 5,
      spectatorCount: 0,
      state: 'playing',
      seats: [
        {
          slot: 0,
          pid: 'p0',
          name: 'Host',
          seatGeneration: 1,
          connected: true,
          disconnectedAtMs: null,
          sfuOnlyPreferred: true,
          romReady: true,
          sealedAtFrame: null,
        },
        {
          slot: 1,
          pid: 'p1',
          name: 'Guest',
          seatGeneration: 1,
          connected: true,
          disconnectedAtMs: null,
          sfuOnlyPreferred: true,
          romReady: true,
          sealedAtFrame: null,
        },
        {
          slot: 2,
          pid: null,
          name: null,
          seatGeneration: 0,
          connected: false,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: false,
          sealedAtFrame: null,
        },
        {
          slot: 3,
          pid: null,
          name: null,
          seatGeneration: 0,
          connected: false,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: false,
          sealedAtFrame: null,
        },
      ],
    });
    rt.onStreamingGuest(5, 1, 0);
    // Microtask flush for touchmove and touchcancel without firing rAF
    writer.publish({ buttons: 0, lx: 45, ly: -10, cx: 0, cy: 0 });
    et.dispatchEvent(new Event('touchmove'));
    await new Promise<void>((r) => queueMicrotask(r));
    assert.equal(sent.length, 1);

    writer.publish({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
    et.dispatchEvent(new Event('touchcancel'));
    await new Promise<void>((r) => queueMicrotask(r));
    assert.equal(sent.length, 2);
  } finally {
    rt.dispose();
    assert.equal(counts.get('touchmove'), 0);
    assert.equal(counts.get('touchcancel'), 0);
    assert.equal(counts.get('pointercancel'), 0);
  }
});

test('vgp-view avoids empty-cache lock-in, invalidates on fullscreenchange, and vgp-runtime falls back cleanly for partial sinks', () => {
  const env = makeFakeViewEnv();
  const model = new VgpModel({ hasCoarsePointer: true, maxTouchPoints: 5 });
  const sab = createInputSab();
  const view = ViewMod.mountVgpView({
    doc: env.doc,
    model,
    sink: ViewMod.createSabInputSink(new InputSabWriter(sab)),
    getComputedStyle: () => ({ borderTopLeftRadius: '25px' }),
  });
  try {
    const root = asFakeNode(view.root);
    const aBtn = root.findByClass('vgp-a')[0]!;
    // Initial tap while buttons are 0x0 must NOT lock in an empty cache.
    root.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 325, clientY: 565, target: aBtn }],
      }),
    );
    root.dispatchEvent(
      Object.assign(new Event('touchend', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 325, clientY: 565 }],
      }),
    );
    aBtn.rect = { left: 300, top: 540, right: 350, bottom: 590, width: 50, height: 50 };
    const reader = new InputSabReader(sab);
    root.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 2, clientX: 325, clientY: 565, target: aBtn }],
      }),
    );
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
    root.dispatchEvent(
      Object.assign(new Event('touchend', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 2, clientX: 325, clientY: 565 }],
      }),
    );
    reader.consumeForward();

    // fullscreenchange invalidates buttonGeomCache & stickZoneRect so moved coords take effect immediately.
    aBtn.rect = { left: 100, top: 200, right: 150, bottom: 250, width: 50, height: 50 };
    env.doc.dispatchEvent(new Event('fullscreenchange'));
    root.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 3, clientX: 125, clientY: 225, target: aBtn }],
      }),
    );
    assert.equal(reader.consumeForward().buttons, N64_BTN_A);
  } finally {
    view.dispose();
    env.restore();
  }

  // mountVgpRuntime gatedSink fallback when custom getTouchSink omits setTouchButtons
  const env2 = makeFakeViewEnv();
  let customButtons = 0;
  let customCx = 0;
  let customCy = 0;
  const customSink: ViewMod.VgpInputSink = {
    setTouchButton: (mask, pressed) => {
      customButtons = pressed ? customButtons | mask : customButtons & ~mask;
    },
    setTouchStick: () => {},
    setTouchCStick: (cx, cy) => {
      customCx = cx;
      customCy = cy;
    },
    clearLatches: () => {
      customButtons = customCx = customCy = 0;
    },
  };
  const rt = mountVgpRuntime({
    doc: env2.doc,
    inputSab: null,
    hasCoarsePointer: true,
    maxTouchPoints: 5,
    physicalGamepadConnected: false,
    getTouchSink: () => customSink,
  });
  try {
    rt.syncScreen(true, false);
    const vgpRoot = asFakeNode(env2.body.children.find((c) => c.id === ViewMod.VGP_OVERLAY_ID)!);
    const aBtn = vgpRoot.findByClass('vgp-a')[0]!;
    const bBtn = vgpRoot.findByClass('vgp-b')[0]!;
    const cuBtn = vgpRoot.findByClass('vgp-cu')[0]!;
    aBtn.rect = { left: 300, top: 540, right: 350, bottom: 590, width: 50, height: 50 };
    bBtn.rect = { left: 240, top: 540, right: 290, bottom: 590, width: 50, height: 50 };
    cuBtn.rect = { left: 270, top: 380, right: 300, bottom: 410, width: 30, height: 30 };

    vgpRoot.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true, cancelable: true }), {
        changedTouches: [
          { identifier: 1, clientX: 325, clientY: 565, target: aBtn },
          { identifier: 2, clientX: 285, clientY: 395, target: cuBtn },
        ],
      }),
    );
    assert.deepEqual([customButtons, customCx, customCy], [N64_BTN_A, 0, -VGP_C_AXIS_MAX]);
    // Slide finger 1 from A onto B -> fallback diff releases A and presses B cleanly.
    vgpRoot.dispatchEvent(
      Object.assign(new Event('touchmove', { bubbles: true, cancelable: true }), {
        changedTouches: [{ identifier: 1, clientX: 265, clientY: 565 }],
      }),
    );
    assert.deepEqual([customButtons, customCx, customCy], [N64_BTN_B, 0, -VGP_C_AXIS_MAX]);
    // Suppressing input clears gated state so re-enabling does not stick stale buttons.
    rt.setPhysicalGamepadConnected(true);
    assert.deepEqual([customButtons, customCx, customCy], [0, 0, 0]);
  } finally {
    rt.dispose();
    env2.restore();
  }
});
