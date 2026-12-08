import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindViewportDom } from '../../web/play/viewport-binder.ts';

class FakeClassList {
  private readonly tokens = new Set<string>();

  toggle(token: string, force?: boolean): boolean {
    const next = force ?? !this.tokens.has(token);
    if (next) this.tokens.add(token);
    else this.tokens.delete(token);
    return next;
  }

  has(token: string): boolean {
    return this.tokens.has(token);
  }

  values(): string[] {
    return [...this.tokens].sort();
  }
}

class FakeCanvas {
  readonly width = 640;
  readonly height = 480;
  readonly classList = new FakeClassList();
}

function createFakeViewportEnv(useResizeObserver: boolean) {
  const gameEl = { classList: new FakeClassList() };
  let activeCanvas = new FakeCanvas();
  let stageWidth = 1280;
  let stageHeight = 720;
  const winListeners = new Map<string, Set<() => void>>();
  let observerCallback: (() => void) | null = null;
  let disconnectedCount = 0;

  // SAFETY: bare object populated with the exact HTMLElement members read by bindViewportDom.
  const bareStage = Object.create(null) satisfies object as HTMLElement;
  const stage = Object.defineProperties(
    bareStage,
    Object.getOwnPropertyDescriptors({
      get clientWidth(): number {
        return stageWidth;
      },
      get clientHeight(): number {
        return stageHeight;
      },
      querySelector(selector: string): FakeCanvas | null {
        return selector === 'canvas' ? activeCanvas : null;
      },
    }),
  );

  // SAFETY: bare object populated with the exact Document members read by bindViewportDom.
  const bareDoc = Object.create(null) satisfies object as Document;
  const doc = Object.assign(bareDoc, {
    getElementById(id: string) {
      return id === PLAY_IDS.game ? gameEl : null;
    },
  });

  const prevRo = globalThis.ResizeObserver;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;

  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      // SAFETY: ResizeObserverCallback receives this observer instance inside the test double.
      const observer = this as ResizeObserver;
      observerCallback = () => cb([], observer);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      disconnectedCount += 1;
      observerCallback = null;
    }
  }

  if (useResizeObserver) {
    // SAFETY: FakeResizeObserver implements ResizeObserver's observe/unobserve/disconnect surface for tests.
    globalThis.ResizeObserver = FakeResizeObserver as typeof ResizeObserver;
  } else {
    Reflect.deleteProperty(globalThis, 'ResizeObserver');
  }

  // SAFETY: captures resize and gamepad listeners registered by bindViewportDom for deterministic dispatch.
  globalThis.addEventListener = ((type: string, fn: () => void) => {
    let set = winListeners.get(type);
    if (!set) {
      set = new Set();
      winListeners.set(type, set);
    }
    set.add(fn);
  }) as typeof globalThis.addEventListener;
  // SAFETY: removes listeners captured by the test double above.
  globalThis.removeEventListener = ((type: string, fn: () => void) => {
    winListeners.get(type)?.delete(fn);
  }) as typeof globalThis.removeEventListener;

  return {
    doc,
    stage,
    gameEl,
    getCanvas: () => activeCanvas,
    replaceCanvas(): FakeCanvas {
      activeCanvas = new FakeCanvas();
      return activeCanvas;
    },
    setStageSize(w: number, h: number): void {
      stageWidth = w;
      stageHeight = h;
    },
    triggerResizeObserver(): void {
      observerCallback?.();
    },
    emitWin(type: string): void {
      for (const fn of winListeners.get(type) ?? []) fn();
    },
    listenerCount(type: string): number {
      return winListeners.get(type)?.size ?? 0;
    },
    getDisconnectedCount: () => disconnectedCount,
    restore(): void {
      if (prevRo === undefined) Reflect.deleteProperty(globalThis, 'ResizeObserver');
      else globalThis.ResizeObserver = prevRo;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRemove;
    },
  };
}

test('bindViewportDom toggles #game.gamepad-connected, integer-scale, pixelation, stretch classes, and preserves canvas dims/styles', () => {
  const env = createFakeViewportEnv(true);
  let connected = false;
  const binder = bindViewportDom({
    doc: env.doc,
    stage: env.stage,
    aspectMode: '4:3',
    integerScale: false,
    isTouch: true,
    getGamepads: () => [{ connected }],
  });

  try {
    // Initial: continuous 4:3, no gamepad.
    assert.equal(env.gameEl.classList.has('gamepad-connected'), false);
    assert.deepEqual(env.getCanvas().classList.values(), []);
    assert.equal(env.getCanvas().width, 640);
    assert.equal(env.getCanvas().height, 480);
    assert.equal('style' in env.getCanvas(), false);

    // Enable integer scaling at 1000x800 -> 3x (960x720) + pixelated.
    env.setStageSize(1000, 800);
    binder.setOptions({ integerScale: true });
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-int-3x', 'v2-canvas-pixelated']);

    // ResizeObserver updates integer scale class to 4x on 1280x960.
    env.setStageSize(1280, 960);
    env.triggerResizeObserver();
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-int-4x', 'v2-canvas-pixelated']);

    // Sub-1x stage (<320x240) drops integer scale + pixelated classes cleanly.
    env.setStageSize(240, 180);
    env.triggerResizeObserver();
    assert.deepEqual(env.getCanvas().classList.values(), []);

    // Switch to stretch mode -> only .v2-canvas-stretch is active.
    env.setStageSize(1000, 800);
    binder.setOptions({ aspectMode: 'stretch' });
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-stretch']);

    // Switch back to 4:3 + integerScale, connect gamepad -> #game.gamepad-connected & refresh on canvas swap.
    binder.setOptions({ aspectMode: '4:3', integerScale: true });
    connected = true;
    env.emitWin('gamepadconnected');
    assert.equal(env.gameEl.classList.has('gamepad-connected'), true);

    const nextCanvas = env.replaceCanvas();
    assert.deepEqual(nextCanvas.classList.values(), []);
    binder.refresh();
    assert.deepEqual(nextCanvas.classList.values(), ['v2-canvas-int-3x', 'v2-canvas-pixelated']);
    assert.equal(nextCanvas.width, 640);
    assert.equal(nextCanvas.height, 480);
    assert.equal('style' in nextCanvas, false);

    connected = false;
    env.emitWin('gamepaddisconnected');
    assert.equal(env.gameEl.classList.has('gamepad-connected'), false);
  } finally {
    binder.dispose();
    assert.equal(env.getDisconnectedCount(), 1);
    assert.equal(env.listenerCount('gamepadconnected'), 0);
    assert.equal(env.listenerCount('gamepaddisconnected'), 0);
    env.restore();
  }
});

test('bindViewportDom falls back to window resize when ResizeObserver is unavailable and ignores updates after dispose', () => {
  const env = createFakeViewportEnv(false);
  const binder = bindViewportDom({
    doc: env.doc,
    stage: env.stage,
    aspectMode: '4:3',
    integerScale: true,
    isTouch: false,
    getGamepads: () => [],
  });

  try {
    assert.equal(env.listenerCount('resize'), 1);
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-int-3x', 'v2-canvas-pixelated']);

    env.setStageSize(640, 480);
    env.emitWin('resize');
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-int-2x', 'v2-canvas-pixelated']);
  } finally {
    binder.dispose();
    assert.equal(env.listenerCount('resize'), 0);
    env.setStageSize(320, 240);
    binder.refresh();
    assert.deepEqual(env.getCanvas().classList.values(), ['v2-canvas-int-2x', 'v2-canvas-pixelated']);
    env.restore();
  }
});
