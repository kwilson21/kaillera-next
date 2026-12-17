import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createInputSab, InputSabReader } from '../../web/input/input-sab.ts';
import { bindLiveInputControls, N64_BTN_B } from '../../web/play/controls.ts';
import type { MountPlayV2Options, MountedPlayApp } from '../../web/play/index.ts';
import type { ShellEvent } from '../../web/play/shell-machine.ts';
import { idSelector, PLAY_IDS } from '../../web/play/play-ids.ts';
import { mountVgpRuntime } from '../../web/play/vgp-runtime.ts';
import { N64_BTN_A, VGP_C_AXIS_MAX, type VgpRect } from '../../web/ui/virtual-gamepad/vgp-buttons.ts';
import { VGP_VISIBILITY_STORAGE_KEY, type StorageLike } from '../../web/ui/virtual-gamepad/vgp-model.ts';
import { N64_STICK_MAX } from '../../web/ui/virtual-gamepad/vgp-stick.ts';
import { VGP_OVERLAY_ID } from '../../web/ui/virtual-gamepad/vgp-view.ts';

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
  value = '';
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
  replaceChildren(...nodes: FakeDomNode[]): void {
    this.children.length = 0;
    this.append(...nodes);
  }
  querySelector(): FakeDomNode | null {
    return null;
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
  const touchBar = new FakeDomNode('div');
  touchBar.id = PLAY_IDS.touchBar;
  const documentElement = new FakeDomNode('html');
  documentElement.rect = makeRect(0, 0, 390, 844);

  const prevElement = globalThis.Element;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const prevDispatch = globalThis.dispatchEvent;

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
  globalThis.dispatchEvent = (ev: Event): boolean => {
    for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
    return typeof prevDispatch === 'function' ? prevDispatch.call(globalThis, ev) : true;
  };

  // SAFETY: test double providing exact Document members accessed by vgp-runtime, vgp-view, and vgp-design.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.defineProperties(
    bareDoc,
    Object.getOwnPropertyDescriptors({
      body,
      documentElement,
      hidden: false,
      getElementById: (id: string): FakeDomNode | null => (id === PLAY_IDS.touchBar ? touchBar : null),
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
    body,
    touchBar,
    winListenerCount: (type: string): number => winListeners.get(type)?.size ?? 0,
    emitDocEvent(type: string, ev: Event): void {
      for (const fn of docListeners.get(type) ?? []) fn(ev);
    },
    restore(): void {
      if (prevElement === undefined) Reflect.deleteProperty(globalThis, 'Element');
      else globalThis.Element = prevElement;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
      if (prevDispatch === undefined) Reflect.deleteProperty(globalThis, 'dispatchEvent');
      else globalThis.dispatchEvent = prevDispatch;
    },
  };
}

test('mountVgpRuntime mounts VGP view + design, feeds inputSab during play, and tracks playing/spectator visibility', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const storage = new MemoryStorage();

  const runtime = mountVgpRuntime({
    doc: env.doc,
    inputSab: sab,
    storage,
    hasCoarsePointer: true,
    maxTouchPoints: 5,
    getOrientation: () => 'portrait',
  });

  try {
    const vgpRoot = env.body.children.find((n) => n.id === VGP_OVERLAY_ID);
    const designOverlay = env.body.findByClass('vgp-design-overlay')[0];
    assert.ok(vgpRoot && designOverlay);
    assert.equal(runtime.getSnapshot().mounted, true);

    // Hidden while in pre-game lobby (playing=false) and suppresses touch emission.
    assert.equal(vgpRoot.hidden, true);
    assert.deepEqual([env.body.classList.contains('vgp-visible'), env.winListenerCount('resize')], [false, 2]);
    assert.equal(runtime.getSnapshot().visible, false);

    for (const aBtn of vgpRoot.findByClass('vgp-a')) {
      aBtn.rect = makeRect(300, 540, 50, 50);
    }
    const stickZone = vgpRoot.findByClass('vgp-stick-zone')[0]!;
    stickZone.rect = makeRect(20, 500, 120, 120);

    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 1, 325, 565));
    assert.equal(reader.consumeForward().buttons, 0);

    // Transitioning to playing=true, spectator=false shows VGP, hides #v2-touch-bar, and forwards inputSab touches.
    runtime.syncScreen(true, false);
    assert.equal(vgpRoot.hidden, false);
    assert.equal(env.body.classList.contains('vgp-visible'), true);
    assert.equal(env.touchBar.hidden, true);
    assert.equal(runtime.getSnapshot().canEmitGameplayInput, true);

    // Repeated room-view ticks calling syncSpectator(false) must not churn DOM attributes or classes.
    const origSetAttr = vgpRoot.setAttribute.bind(vgpRoot);
    let rootAttrWrites = 0;
    vgpRoot.setAttribute = (k: string, v: string): void => {
      rootAttrWrites += 1;
      origSetAttr(k, v);
    };
    runtime.syncSpectator(false);
    runtime.syncSpectator(false);
    vgpRoot.setAttribute = origSetAttr;
    assert.equal(rootAttrWrites, 0, 'repeated syncSpectator(false) must not churn VGP root DOM');

    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 2, 325, 565));
    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 3, 80, 560, stickZone));
    env.emitDocEvent('pointermove', new FakePointerEvent('pointermove', 3, 130, 560));
    assert.deepEqual(reader.consumeForward(), { buttons: N64_BTN_A, lx: N64_STICK_MAX, ly: 0, cx: 0, cy: 0 });

    // Design Mode isolates gameplay input and shows the design overlay.
    runtime.openDesignMode('portrait');
    assert.equal(designOverlay.hidden, false);
    assert.deepEqual([vgpRoot.hidden, env.body.classList.contains('vgp-visible')], [false, true]);
    assert.deepEqual(reader.consumeForward(), { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });

    // Transitioning to spectator hides both VGP and design overlay.
    runtime.syncScreen(true, true);
    assert.equal(vgpRoot.hidden, true);
    assert.equal(env.body.classList.contains('vgp-visible'), false);
    assert.equal(designOverlay.hidden, true);
    assert.equal(runtime.getSnapshot().visible, false);

    // Ending the game while Design Mode is active closes Design Mode and hides both overlays.
    runtime.syncScreen(true, false);
    runtime.openDesignMode('portrait');
    assert.equal(designOverlay.hidden, false);
    assert.equal(env.body.classList.contains('vgp-design-open'), true);
    runtime.syncScreen(false, false);
    assert.equal(designOverlay.hidden, true);
    assert.equal(vgpRoot.hidden, true);
    assert.equal(env.body.classList.contains('vgp-design-open'), false);
    assert.equal(runtime.getSnapshot().design.active, false);
  } finally {
    runtime.dispose();
    assert.deepEqual([env.winListenerCount('resize'), env.body.classList.contains('vgp-visible')], [0, false]);
    assert.equal(env.body.children.length, 0);
    env.restore();
  }
});

test('mountVgpRuntime handles minimal headless DOM stubs safely without throwing', () => {
  const sab = createInputSab();
  const storage = new MemoryStorage();
  // SAFETY: minimal headless Document stub matching v2-play-leave.test.ts (lacks body, createElementNS, createTextNode).
  const minimalDoc = Object.assign(Object.create(null), {
    getElementById: () => null,
    createElement: () => ({}),
  }) satisfies object as Document;

  const runtime = mountVgpRuntime({
    doc: minimalDoc,
    inputSab: sab,
    storage,
    hasCoarsePointer: true,
    maxTouchPoints: 5,
  });
  assert.equal(runtime.getSnapshot().mounted, false);
  runtime.syncScreen(true, false);
  assert.equal(runtime.getSnapshot().visible, true);
  runtime.setVisibilityMode('hide');
  assert.equal(runtime.getSnapshot().visible, false);
  runtime.openDesignMode();
  runtime.dispose();
});

test('build-web.mjs stages all Play UI stylesheets and play-v2.html references them after site-v2.css', () => {
  const html = readFileSync(resolve(ROOT, 'web/play/play-v2.html'), 'utf8');
  const buildScript = readFileSync(resolve(ROOT, 'scripts/build-web.mjs'), 'utf8');
  const siteIdx = html.indexOf('/site/site-v2.css');
  assert.ok(siteIdx >= 0);

  const expectedLinks = [
    '/ui/controller-settings/controller-settings.css',
    '/ui/virtual-gamepad/vgp.css',
    '/ui/virtual-gamepad/vgp-landscape.css',
    '/ui/virtual-gamepad/vgp-portrait-media.css',
    '/ui/virtual-gamepad/vgp-landscape-media.css',
    '/ui/virtual-gamepad/vgp-design.css',
    '/streaming/stream-viewer.css',
  ];
  for (const href of expectedLinks) {
    const idx = html.indexOf(`href="${href}"`);
    assert.ok(idx > siteIdx, `play-v2.html must link ${href} after /site/site-v2.css`);
  }

  for (const [srcRel, dstRel] of [
    ['web/ui/controller-settings/controller-settings.css', 'ui/controller-settings/controller-settings.css'],
    ['web/ui/virtual-gamepad/vgp.css', 'ui/virtual-gamepad/vgp.css'],
    ['web/ui/virtual-gamepad/vgp-landscape.css', 'ui/virtual-gamepad/vgp-landscape.css'],
    ['web/ui/virtual-gamepad/vgp-portrait-media.css', 'ui/virtual-gamepad/vgp-portrait-media.css'],
    ['web/ui/virtual-gamepad/vgp-landscape-media.css', 'ui/virtual-gamepad/vgp-landscape-media.css'],
    ['web/ui/virtual-gamepad/vgp-design.css', 'ui/virtual-gamepad/vgp-design.css'],
    ['web/streaming/stream-viewer.css', 'streaming/stream-viewer.css'],
  ] as const) {
    const srcAbs = resolve(ROOT, srcRel);
    assert.equal(existsSync(srcAbs), true, `${srcRel} must exist`);
    assert.ok(readFileSync(srcAbs, 'utf8').trim().length > 0, `${srcRel} must be non-empty`);
    assert.ok(buildScript.includes(`['${srcRel}', '${dstRel}']`), `build-web.mjs must stage ${srcRel} -> ${dstRel}`);
  }
});

test('mountPlayV2Dom wires vgpRuntime across lobby preview + room-view updates and disposes cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'kn-vgp-play-'));
  const stubPath = join(tmp, 'stub-live-emulator.mjs');
  writeFileSync(
    stubPath,
    'export function mountLiveEmulator(o){globalThis.knVgpProbe.onShellEvent=o.onShellEvent;globalThis.knVgpProbe.onOwnRomHashed=o.onOwnRomHashed;return{applyRoomView(){},setAudioMuted(){},hasRom:()=>globalThis.knVgpProbe.hasRom,dispose(){}};}\n',
  );
  const outfile = join(tmp, 'play-index.mjs');
  await build({
    entryPoints: [resolve(ROOT, 'web/play/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
    external: ['livekit-client'],
    plugins: [
      { name: 'stub-le', setup: (b) => b.onResolve({ filter: /live-emulator\.ts$/ }, () => ({ path: stubPath })) },
    ],
  });
  const mod: { readonly mountPlayV2Dom: (doc: Document, opts: MountPlayV2Options) => Promise<MountedPlayApp | null> } =
    await import(pathToFileURL(outfile).href);

  const env = createFakeDomEnv();
  const stage = new FakeDomNode('div');
  const uiMap: ReadonlyMap<string, FakeDomNode> = new Map(
    Object.values(PLAY_IDS).map((id) => [idSelector(id), new FakeDomNode('div')]),
  );
  Object.assign(env.doc, {
    querySelector: (sel: string) => uiMap.get(sel) ?? null,
    getElementById: (id: string) =>
      id === PLAY_IDS.touchBar ? env.touchBar : id === PLAY_IDS.stage ? stage : (uiMap.get(`#${id}`) ?? null),
  });
  const sockets: FakeWs[] = [];
  class FakeWs extends EventTarget {
    readyState = 1;
    send() {}
    close() {}
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  const probe = {
    hasRom: false,
    onShellEvent: (_ev: ShellEvent): void => undefined,
    onOwnRomHashed: (_hashed: boolean): void => undefined,
  };
  const stubGlobals = {
    knVgpProbe: probe,
    location: {
      search: '?room=VGP01&pid=p1&name=Alice',
      protocol: 'https:',
      host: 'example.test',
      origin: 'https://example.test',
    },
    HTMLElement: FakeDomNode,
    HTMLDialogElement: FakeDomNode,
    WebSocket: FakeWs,
    RTCPeerConnection: () => undefined,
    crossOriginIsolated: true,
    OffscreenCanvas: class {
      getContext = () => ({});
    },
  };
  for (const [k, v] of Object.entries(stubGlobals)) Reflect.set(globalThis, k, v);
  const storage = new MemoryStorage();
  storage.setItem(VGP_VISIBILITY_STORAGE_KEY, 'show');
  let app: MountedPlayApp | null = null;
  try {
    app = await mod.mountPlayV2Dom(env.doc, { fetchImpl: () => Promise.reject(new Error('no net')), storage });
    assert.ok(app);
    const vgpRoot = env.body.children.find((n) => n.id === VGP_OVERLAY_ID);
    assert.ok(vgpRoot);
    assert.equal(vgpRoot.hidden, true);
    const sock = sockets[0]!;
    sock.dispatchEvent(new Event('open'));
    const lobbyView = {
      roomId: 'VGP01',
      roomVersion: 1,
      engineVersion: 'v2',
      mode: 'rollback',
      listed: true,
      hasPassword: false,
      captureAllowed: false,
      roomOwnerId: 'p1',
      matchHostSlot: null,
      attemptId: 0,
      delay: 2,
      gameId: 'ssb64',
      romSha256: null,
      sessionSaveHash: null,
      spectatorCount: 0,
      state: 'lobby',
      seats: [0, 1, 2, 3].map((slot) => ({
        slot,
        pid: slot === 0 ? 'p1' : null,
        name: slot === 0 ? 'Alice' : null,
        seatGeneration: slot === 0 ? 1 : 0,
        connected: slot === 0,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      })),
    };
    const msg = (data: string) => Object.assign(new Event('message'), { data });
    sock.dispatchEvent(
      msg(
        JSON.stringify({
          type: 'joined',
          role: 'player',
          slot: 0,
          seatGeneration: 1,
          reconnectToken: 'tok',
          view: lobbyView,
        }),
      ),
    );
    assert.equal(vgpRoot.hidden, true);

    probe.hasRom = true;
    probe.onOwnRomHashed(true);
    assert.equal(vgpRoot.hidden, true, 'selecting a ROM in lobby keeps overlay visible and VGP hidden until playing');

    sock.dispatchEvent(
      msg(
        JSON.stringify({ type: 'room-view', view: { ...lobbyView, roomVersion: 2, attemptId: 1, state: 'playing' } }),
      ),
    );
    probe.onShellEvent({ type: 'CORE_READY' });
    assert.equal(vgpRoot.hidden, false);
    assert.equal(env.touchBar.hidden, true);

    sock.dispatchEvent(
      msg(
        JSON.stringify({ type: 'room-view', view: { ...lobbyView, roomVersion: 3, attemptId: 1, state: 'playing' } }),
      ),
    );
    assert.equal(vgpRoot.hidden, false, 'room-view update must preserve playing VGP visibility');

    const vis = uiMap.get(idSelector(PLAY_IDS.vgpVisibilitySelect))!;
    for (const v of ['hide', 'show'] as const) {
      vis.value = v;
      vis.dispatchEvent(new Event('change'));
      assert.equal(vgpRoot.hidden, v === 'hide');
    }
    uiMap.get(idSelector(PLAY_IDS.toolbarCustomizeTouch))!.dispatchEvent(new Event('click'));
    assert.equal(env.body.findByClass('vgp-design-overlay')[0]?.hidden, false);
    const done = env.body.findByClass('vgp-design-btn').find((b) => b.getAttribute('data-vgp-action') === 'done')!;
    done.dispatchEvent(new Event('click'));
    probe.onShellEvent({ type: 'RETURN_TO_LOBBY' });
    assert.equal(vgpRoot.hidden, true);
    const seats = lobbyView.seats.map((s) => ({ ...s, pid: s.slot === 0 ? 'other' : null }));
    const spec = { ...lobbyView, roomVersion: 4, roomOwnerId: 'other', seats };
    sock.dispatchEvent(msg(JSON.stringify({ type: 'room-view', view: spec })));
    assert.equal(uiMap.get(idSelector(PLAY_IDS.toolbarCustomizeTouch))!.hidden && vis.hidden, true);
    app.dispose();
    app = null;
    assert.equal(env.body.children.length, 0);
  } finally {
    app?.dispose();
    for (const key of Object.keys(stubGlobals)) Reflect.deleteProperty(globalThis, key);
    env.restore();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mountVgpRuntime + bindLiveInputControls preserve VGP holds across rAF ticks, kb merges, and lobby resize', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const reader = new InputSabReader(sab);
  const storage = new MemoryStorage();
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number): void => {
    rafQueue.delete(id);
  };

  const controls = bindLiveInputControls(sab, env.doc);
  const runtime = mountVgpRuntime({
    doc: env.doc,
    inputSab: sab,
    storage,
    hasCoarsePointer: true,
    maxTouchPoints: 5,
    getOrientation: () => 'portrait',
    getTouchSink: () => ({
      setTouchButton: controls.setTouchButton,
      setTouchStick: controls.setTouchStick,
      setTouchCStick: controls.setTouchCStick,
      clearLatches: controls.clearTouchLatches,
    }),
  });

  try {
    const vgpRoot = env.body.children.find((n) => n.id === VGP_OVERLAY_ID)!;
    assert.equal(vgpRoot.hidden, true);
    globalThis.dispatchEvent(new Event('resize'));
    assert.equal(vgpRoot.hidden, true);

    runtime.syncScreen(true, false);
    assert.equal(vgpRoot.hidden, false);
    for (const n of vgpRoot.findByClass('vgp-a')) n.rect = makeRect(300, 540, 50, 50);
    for (const n of vgpRoot.findByClass('vgp-cu')) n.rect = makeRect(270, 380, 30, 30);
    const stickZone = vgpRoot.findByClass('vgp-stick-zone')[0]!;
    stickZone.rect = makeRect(20, 500, 120, 120);

    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 1, 325, 565));
    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 2, 285, 395));
    vgpRoot.dispatchEvent(new FakePointerEvent('pointerdown', 3, 80, 560, stickZone));
    env.emitDocEvent('pointermove', new FakePointerEvent('pointermove', 3, 130, 560));

    const flushRaf = (ticks: number): void => {
      for (let i = 0; i < ticks; i++) {
        const entry = rafQueue.entries().next().value;
        if (!entry) break;
        rafQueue.delete(entry[0]);
        entry[1](i * 16);
      }
    };
    flushRaf(3);
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: 0,
      cy: -VGP_C_AXIS_MAX,
    });

    env.emitDocEvent('keydown', Object.assign(new Event('keydown'), { code: 'KeyX' }));
    flushRaf(2);
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A | N64_BTN_B,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: 0,
      cy: -VGP_C_AXIS_MAX,
    });

    env.emitDocEvent('keyup', Object.assign(new Event('keyup'), { code: 'KeyX' }));
    flushRaf(1);
    assert.deepEqual(reader.consumeForward(), {
      buttons: N64_BTN_A,
      lx: N64_STICK_MAX,
      ly: 0,
      cx: 0,
      cy: -VGP_C_AXIS_MAX,
    });
  } finally {
    runtime.dispose();
    controls.dispose();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
    env.restore();
  }
});

test('mountVgpRuntime syncs physical gamepad state on mount and gamepadconnected/disconnected events', () => {
  const env = createFakeDomEnv();
  const sab = createInputSab();
  const storage = new MemoryStorage();
  let pads: Array<{ connected: boolean } | null> = [{ connected: true }];
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { getGamepads: () => pads }, configurable: true });

  const runtime = mountVgpRuntime({
    doc: env.doc,
    inputSab: sab,
    storage,
    hasCoarsePointer: true,
    maxTouchPoints: 5,
    getOrientation: () => 'portrait',
  });

  try {
    const vgpRoot = env.body.children.find((n) => n.id === VGP_OVERLAY_ID)!;
    runtime.syncScreen(true, false);
    assert.equal(runtime.getSnapshot().physicalGamepadConnected, true);
    assert.equal(vgpRoot.hidden, true);

    pads = [];
    globalThis.dispatchEvent(new Event('gamepaddisconnected'));
    assert.equal(runtime.getSnapshot().physicalGamepadConnected, false);
    assert.equal(vgpRoot.hidden, false);

    pads = [{ connected: true }];
    globalThis.dispatchEvent(new Event('gamepadconnected'));
    assert.equal(runtime.getSnapshot().physicalGamepadConnected, true);
    assert.equal(vgpRoot.hidden, true);
  } finally {
    runtime.dispose();
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    env.restore();
  }
});

test('mountVgpRuntime accepts null inputSab and emits onChange/onSnapshot on state transitions', () => {
  const env = createFakeDomEnv();
  const snaps: Array<{ visible: boolean; mode: string; pad: boolean; playing: boolean }> = [];
  const changes: boolean[] = [];
  const runtime = mountVgpRuntime({
    doc: env.doc,
    inputSab: null,
    storage: new MemoryStorage(),
    hasCoarsePointer: true,
    maxTouchPoints: 5,
    physicalGamepadConnected: false,
    onSnapshot: (s) =>
      snaps.push({ visible: s.visible, mode: s.visibilityMode, pad: s.physicalGamepadConnected, playing: s.playing }),
  });
  const unsub = runtime.onChange((s) => changes.push(s.visible));
  try {
    runtime.syncScreen(true, false);
    runtime.setPhysicalGamepadConnected(true);
    runtime.setVisibilityMode('show');
    runtime.openDesignMode('portrait');
    unsub();
    runtime.setVisibilityMode('hide');
    assert.deepEqual(changes, [true, false, true, true]);
    assert.deepEqual(snaps[0], { visible: true, mode: 'auto', pad: false, playing: true });
    assert.equal(snaps.at(-1)?.mode, 'hide');
  } finally {
    runtime.dispose();
    env.restore();
  }
});
