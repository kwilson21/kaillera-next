import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createAudioGraph } from '../../web/play/audio-graph.ts';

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
  closed = false;
  resumeCalls = 0;
  readonly destination = {};
  readonly audioWorklet = { addModule: (_url: string): Promise<void> => behavior.addModule() };

  constructor() {
    contexts.push(this);
  }

  createGain() {
    return { gain: { value: 1 }, connect() {} };
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    return behavior.resume(this);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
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
