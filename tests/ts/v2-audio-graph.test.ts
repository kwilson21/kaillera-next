import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAudioGraph } from '../../web/play/audio-graph.ts';
import { mountPlayAudioRuntime } from '../../web/play/play-audio-runtime.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

/**
 * `createAudioGraph` talks to the browser's AudioContext / AudioWorkletNode globals; these fakes record every
 * context it creates and whether it was closed, so a leaked (never closed) context is directly observable.
 */
interface Behavior {
  addModule: () => Promise<void>;
  nodeCtor: () => void;
  /** State a new context starts in ('suspended' = autoplay blocked until a user gesture). */
  initialState: string;
  resume: (ctx: FakeAudioContext) => Promise<void>;
}

const defaultResume = (ctx: FakeAudioContext): Promise<void> => {
  ctx.state = 'running';
  return Promise.resolve();
};
const behavior: Behavior = {
  addModule: () => Promise.resolve(),
  nodeCtor: () => {},
  initialState: 'running',
  resume: defaultResume,
};
const contexts: FakeAudioContext[] = [];

class FakeAudioContext {
  state = behavior.initialState;
  sampleRate = 44100;
  currentTime = 0;
  closed = false;
  resumeCalls = 0;
  suspendCalls = 0;
  readonly destination = {};
  readonly audioWorklet = { addModule: (_url: string): Promise<void> => behavior.addModule() };

  constructor() {
    contexts.push(this);
  }

  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    return behavior.resume(this);
  }

  suspend = (): Promise<void> => ((this.suspendCalls += 1), (this.state = 'suspended'), Promise.resolve());
  close = (): Promise<void> => ((this.closed = true), (this.state = 'closed'), Promise.resolve());
}

class FakeAudioWorkletNode {
  constructor() {
    behavior.nodeCtor();
  }

  connect(): void {}
}

const GLOBALS = { AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode };
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  contexts.length = 0;
  behavior.addModule = () => Promise.resolve();
  behavior.nodeCtor = () => {};
  behavior.initialState = 'running';
  behavior.resume = defaultResume;
  for (const [key, value] of Object.entries(GLOBALS)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterEach(() => {
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedGlobals.clear();
});

const openContexts = (): number => contexts.filter((c) => !c.closed).length;

describe('createAudioGraph (no AudioContext may outlive a failed or abandoned creation)', () => {
  it('creates one context for concurrent boots, reports its rate, and closes it on dispose', async () => {
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    const rates = await Promise.all([graph.ensureStarted(), graph.ensureStarted()]);
    assert.deepEqual(rates, [44100, 44100]);
    assert.equal(contexts.length, 1, 'concurrent boots share one creation');
    assert.equal(await graph.ensureStarted(), 44100);
    assert.equal(contexts.length, 1);
    graph.dispose();
    assert.equal(openContexts(), 0);
  });

  it('closes the half-built context when the worklet module fails to load, on every retry (no leak per boot)', async () => {
    behavior.addModule = () => Promise.reject(new Error('worklet fetch failed'));
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    for (let boot = 0; boot < 12; boot += 1) {
      await assert.rejects(graph.ensureStarted(), /worklet fetch failed/);
    }
    assert.equal(contexts.length, 12, 'every boot retried the creation');
    assert.equal(openContexts(), 0, 'every failed attempt closed its context');
    graph.dispose();
    assert.equal(openContexts(), 0);
  });

  it('closes the context when the AudioWorkletNode cannot be constructed', async () => {
    behavior.nodeCtor = () => {
      throw new Error('processor not registered');
    };
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    await assert.rejects(graph.ensureStarted(), /processor not registered/);
    assert.equal(openContexts(), 0);
  });

  it('dispose() during an in-flight creation closes that context instead of resurrecting it afterwards', async () => {
    let finishModule: () => void = () => {};
    behavior.addModule = () =>
      new Promise<void>((resolve) => {
        finishModule = resolve;
      });
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    const starting = graph.ensureStarted();
    assert.equal(contexts.length, 1);
    graph.dispose(); // the user left the room while the worklet module was still loading
    finishModule();
    await assert.rejects(starting, /disposed/);
    assert.equal(openContexts(), 0, 'the abandoned context was closed');
    assert.equal(await graph.ensureStarted(), 48000, 'a disposed graph never creates another context');
    assert.equal(contexts.length, 1);
  });
});

/** Settles with `promise`, or rejects with a bounded-wait error: a regression fails fast instead of hanging the suite. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

describe('createAudioGraph (autoplay-blocked AudioContext must not hold the boot hostage)', () => {
  it('does not wait for a resume() that only a user gesture can settle: boots with the context rate, then a gesture resumes it', async () => {
    behavior.initialState = 'suspended';
    behavior.resume = () => new Promise<void>(() => {}); // Chromium: pending until user activation
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    const rate = await withDeadline(graph.ensureStarted(), 2000, 'ensureStarted with a gesture-blocked AudioContext');
    assert.equal(rate, 44100, 'the Worker drain rate equals the context rate, never a 48 kHz fallback');
    const ctx = contexts[0];
    assert.equal(ctx?.resumeCalls, 1, 'resume() was requested once, without awaiting it');
    graph.resumeOnGesture(); // the first pointerdown / keydown
    assert.equal(ctx?.resumeCalls, 2, 'a user gesture retries the resume');
    graph.dispose();
    assert.equal(openContexts(), 0);
  });

  it('a rejected resume() neither fails the boot nor leaves an unhandled rejection, and the context stays usable', async () => {
    behavior.initialState = 'suspended';
    behavior.resume = () => Promise.reject(new Error('NotAllowedError'));
    const graph = createAudioGraph(new SharedArrayBuffer(16));
    assert.equal(await withDeadline(graph.ensureStarted(), 2000, 'ensureStarted'), 44100);
    await new Promise<void>((resolve) => setImmediate(resolve)); // let a stray rejection surface (node:test fails on it)
    assert.equal(openContexts(), 1, 'the context was not closed by the refusal');
    graph.dispose();
    assert.equal(openContexts(), 0);
  });
});

it('PR 4A: mountPlayAudioRuntime player gating, preload keep-alive cleanup, suspended toast & zombie recovery', async () => {
  let [sab, docT, gestEl, active] = [new SharedArrayBuffer(16), new EventTarget(), new EventTarget(), false];
  const getEl = (i: string) => (i === PLAY_IDS.gesturePrompt ? gestEl : null);
  const doc0 = Object.assign(docT, { hidden: false, getElementById: getEl });
  const rtCfg = { doc: doc0, audioSab: sab, volSlider: null, isPlayerActive: () => active };
  const rt = mountPlayAudioRuntime({ ...rtCfg, healthIntervalMs: 60_000 });
  const ev = (t: string, el: EventTarget = docT) => el.dispatchEvent(new Event(t));
  void [ev('pointerdown'), ev('touchstart'), ev('click', gestEl)];
  assert.deepEqual([contexts.length, rt.getAudioState()], [0, 'none']);
  void [(active = true), ev('touchstart')];
  assert.deepEqual([contexts.length, rt.getAudioState(), rt.dispose(), openContexts()], [1, 'running', void 0, 0]);
  const [k, z] = [{ oscS: 0, oscE: 0, trkE: 0, p: (contexts.length = 0) }, () => {}];
  const gains = new Array<ReturnType<FakeAudioContext['createGain']>>();
  const el = { playsInline: false, srcObject: null, setAttribute: z, play: () => (++k.p, Promise.resolve()), pause: z };
  const osc = { connect: z, disconnect: z, start: () => void (k.oscS += 1), stop: () => void (k.oscE += 1) };
  const mDest = { stream: { getAudioTracks: () => [{ stop: () => void (k.trkE += 1) }] }, disconnect: z };
  class KaCtx extends FakeAudioContext {
    override createGain = () => (gains.push({ gain: { value: 1 }, connect: z, disconnect: z }), gains.at(-1)!);
    createOscillator = () => osc;
    createMediaStreamDestination = () => mDest;
  }
  Object.defineProperty(globalThis, 'AudioContext', { value: KaCtx, configurable: true, writable: true });
  behavior.addModule = () => Promise.reject(new Error('worklet 404'));
  const g = createAudioGraph(sab, { doc: { hidden: false, createElement: () => el } });
  assert.deepEqual([g.getState(), (g.preloadOnGesture(), g.getState()), contexts.length], ['none', 'running', 1]);
  assert.deepEqual([k.oscS, gains[0]?.gain.value, el.playsInline, k.p, el.srcObject !== null], [1, 0, true, 1, true]);
  await assert.rejects(g.ensureStarted(), /worklet 404/);
  assert.deepEqual([openContexts(), k.oscE, k.trkE, el.srcObject, g.getState()], [0, 1, 1, null, 'none']);
  await [(behavior.addModule = () => Promise.resolve()), g.preloadOnGesture(), g.ensureStarted()][2];
  assert.deepEqual([contexts.length, (g.dispose(), openContexts()), k.oscE, g.getState()], [2, 0, 2, 'none']);
  [behavior.initialState, behavior.resume, contexts.length] = ['suspended', () => Promise.resolve(), 0];
  const [toasts, doc] = [new Array<readonly [string, string]>(), { hidden: true }];
  let [now, tick, rel] = [0, () => new Promise<void>((r) => setImmediate(r)), () => {}];
  const g2 = createAudioGraph(sab, { doc, nowMs: () => now, onToast: (m, t) => void toasts.push([m, t]) });
  assert.equal((await g2.ensureStarted(), toasts.length), 0);
  void [(doc.hidden = false), g2.checkHealth(now), g2.checkHealth((now = 100))];
  assert.deepEqual(toasts, [['Audio blocked — tap anywhere to enable sound', 'warn']]);
  const cx = ((behavior.resume = (c) => ((c.state = 'running'), Promise.resolve())), contexts[0]!);
  await [g2.resumeOnGesture(), tick()][1];
  const origS = cx.suspend;
  cx.suspend = () => ((cx.suspendCalls += 1), new Promise<void>((r) => (rel = r)));
  void [g2.checkHealth((now = 0)), g2.checkHealth((now = 1_100)), g2.checkHealth((now = 3_600))];
  assert.equal((await [(cx.suspend = origS), rel(), tick()][2], cx.suspendCalls), 1);
  void [(doc.hidden = true), g2.checkHealth((now += 10_000)), (doc.hidden = false), g2.checkHealth((now += 500))];
  assert.equal((void [(cx.currentTime += 1.2), g2.checkHealth((now += 1_200))], cx.suspendCalls), 1);
  for (let a = 1; a <= 4; a += 1)
    assert.equal((g2.checkHealth((now += 2_000)), await tick(), cx.suspendCalls), 1 + Math.min(a, 3));
  assert.deepEqual(toasts.at(-1), ['Audio interrupted — tap anywhere to restart sound', 'warn']);
  await [g2.resumeOnGesture(), tick()][1];
  assert.equal((g2.checkHealth((now += 2_000)), await tick(), g2.dispose(), cx.suspendCalls), 5);
});

it('createAudioGraph: 30ms half-cosine fadeOut/fadeIn respects mute and volume without clicks', async () => {
  const curves: Array<{ readonly values: number[]; readonly start: number; readonly dur: number }> = [];
  let cancels = 0;
  const gainParams: Array<{
    value: number;
    cancelScheduledValues(t: number): void;
    setValueCurveAtTime(c: Float32Array, t: number, d: number): void;
  }> = [];
  class CurveCtx extends FakeAudioContext {
    override createGain() {
      const param = {
        value: 1,
        cancelScheduledValues: () => void (cancels += 1),
        setValueCurveAtTime: (c: Float32Array, t: number, d: number) => {
          curves.push({ values: Array.from(c), start: t, dur: d });
          param.value = c[c.length - 1] ?? param.value;
        },
      };
      gainParams.push(param);
      return { gain: param, connect() {}, disconnect() {} };
    }
  }
  Object.defineProperty(globalThis, 'AudioContext', { value: CurveCtx, configurable: true, writable: true });
  const graph = createAudioGraph(new SharedArrayBuffer(16));
  await graph.ensureStarted();
  const lastGainParam = gainParams.at(-1);
  assert.ok(lastGainParam);
  assert.equal(lastGainParam.value, 0.8);

  graph.fadeOut(30);
  assert.equal(curves.length, 1);
  assert.equal(curves[0]!.dur, 0.03);
  assert.ok(Math.abs(curves[0]!.values[0]! - 0.8) < 1e-6);
  assert.ok(Math.abs(curves[0]!.values.at(-1)! - 0) < 1e-6);

  // Volume change during fade-out keeps gain at 0 until fadeIn restores new volume
  graph.setVolume(0.5);
  assert.equal(lastGainParam.value, 0);
  graph.fadeIn(30);
  assert.equal(curves.length, 2);
  assert.ok(Math.abs(curves[1]!.values[0]! - 0) < 1e-6);
  assert.ok(Math.abs(curves[1]!.values.at(-1)! - 0.5) < 1e-6);

  // Muted graph stays silent on fadeIn
  graph.setMuted(true);
  assert.equal(lastGainParam.value, 0);
  graph.fadeOut(30);
  graph.fadeIn(30);
  assert.equal(lastGainParam.value, 0);

  // Failed resync leaving fadedOut=true is cleared both by ensureStarted() on next attempt and by fadeIn(0)
  graph.setMuted(false);
  graph.fadeOut(30);
  assert.equal(lastGainParam.value, 0);
  await graph.ensureStarted();
  assert.equal(lastGainParam.value, 0.5);

  graph.fadeOut(30);
  assert.equal(lastGainParam.value, 0);
  graph.fadeIn(0);
  assert.equal(lastGainParam.value, 0.5);
  assert.ok(cancels >= 6);
  graph.dispose();
});
