import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { afterEach } from 'node:test';
import {
  CoreHost,
  DEFAULT_BOOT_READY_TIMEOUT_MS,
  type CoreBootParams,
  type CoreCanvas,
  type CoreDocument,
  type CoreStage,
  type CoreWorkerLike,
} from '../../web/play/core-host.ts';
import { recoverShellWait } from '../../web/play/index.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { LoadedRomRecord } from '../../web/play/rom-library.ts';
import { bindRomLoader, DEFAULT_ROM_LOAD_TIMEOUT_MS } from '../../web/play/rom-loader.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import { getShellWait, SHELL_WAITS } from '../../web/play/shell-waits.ts';
import type { WasmWorkerInMessage, WasmWorkerOutMessage } from '../../web/workers/worker-protocol.ts';

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeStubBinderDom(): Document {
  const els = new Map<string, { hidden: boolean; classList: { toggle(c: string, f?: boolean): boolean } }>();
  for (const id of Object.values(PLAY_IDS)) {
    const classes = new Set<string>();
    els.set(id, {
      hidden: false,
      classList: {
        toggle: (c: string, f?: boolean) =>
          (f ?? !classes.has(c)) ? (classes.add(c), true) : (classes.delete(c), false),
      },
    });
  }
  // SAFETY: minimal Document stub providing getElementById for createShellBinder tests.
  return Object.assign(Object.create(null), {
    getElementById: (id: string) => els.get(id) ?? null,
  }) satisfies object as Document;
}

class FakeOption {
  value = '';
  textContent = '';
}

class FakeDomElement {
  disabled = false;
  hidden = false;
  textContent = '';
  innerHTML = '';
  value = '';
  files: FileList | null = null;
  readonly children: FakeOption[] = [];
  readonly classes = new Set<string>();
  private readonly listeners = new Map<string, Array<(ev: Event) => void>>();

  readonly classList = {
    add: (...names: string[]): void => {
      for (const n of names) this.classes.add(n);
    },
    remove: (...names: string[]): void => {
      for (const n of names) this.classes.delete(n);
    },
  };

  addEventListener(type: string, fn: (ev: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((entry) => entry !== fn),
    );
  }

  emit(type: string): void {
    const ev = new Event(type);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  appendChild(node: FakeOption): FakeOption {
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: FakeOption[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }
}

class FakeInputElement extends FakeDomElement {}
class FakeSelectElement extends FakeDomElement {}
class FakeButtonElement extends FakeDomElement {}

interface SavedDomCtors {
  readonly inputDesc: PropertyDescriptor | undefined;
  readonly selectDesc: PropertyDescriptor | undefined;
  readonly buttonDesc: PropertyDescriptor | undefined;
}

let savedCtors: SavedDomCtors | null = null;

function installFakeDomGlobals(): void {
  if (!savedCtors) {
    savedCtors = {
      inputDesc: Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement'),
      selectDesc: Object.getOwnPropertyDescriptor(globalThis, 'HTMLSelectElement'),
      buttonDesc: Object.getOwnPropertyDescriptor(globalThis, 'HTMLButtonElement'),
    };
  }
  Object.defineProperty(globalThis, 'HTMLInputElement', {
    value: FakeInputElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'HTMLSelectElement', {
    value: FakeSelectElement,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'HTMLButtonElement', {
    value: FakeButtonElement,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (!savedCtors) return;
  const entries: ReadonlyArray<readonly [string, PropertyDescriptor | undefined]> = [
    ['HTMLInputElement', savedCtors.inputDesc],
    ['HTMLSelectElement', savedCtors.selectDesc],
    ['HTMLButtonElement', savedCtors.buttonDesc],
  ];
  for (const [key, desc] of entries) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  savedCtors = null;
});

interface FakeRomLoaderDom {
  readonly doc: Document;
  readonly romInput: FakeInputElement;
  readonly dropZone: FakeDomElement;
  readonly cachedSelect: FakeSelectElement;
  readonly cachedLoadBtn: FakeButtonElement;
}

function makeFakeRomLoaderDoc(): FakeRomLoaderDom {
  installFakeDomGlobals();
  const romInput = new FakeInputElement();
  const dropZone = new FakeDomElement();
  const cachedSelect = new FakeSelectElement();
  const cachedLoadBtn = new FakeButtonElement();
  const map = new Map<string, FakeDomElement>([
    [PLAY_IDS.romFileInput, romInput],
    [PLAY_IDS.romDrop, dropZone],
    [PLAY_IDS.cachedRomSelect, cachedSelect],
    [PLAY_IDS.cachedRomLoadBtn, cachedLoadBtn],
  ]);
  // SAFETY: fake Document implements getElementById + createElement('option') needed by bindRomLoader.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => map.get(id) ?? null,
    createElement: () => new FakeOption(),
  }) satisfies object as Document;
  return { doc, romInput, dropZone, cachedSelect, cachedLoadBtn };
}

function makeSingleFileList(file: File): FileList {
  // SAFETY: minimal FileList stub implementing length, indexed lookup, and item() read by bindRomLoader.
  return Object.assign(Object.create(null), {
    0: file,
    length: 1,
    item: (index: number) => (index === 0 ? file : null),
  }) satisfies object as FileList;
}

test('boot-ready and rom-load deadlines match v1 twins and pinned SHELL_WAITS', () => {
  assert.equal(DEFAULT_BOOT_READY_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_ROM_LOAD_TIMEOUT_MS, 15_000);
  assert.equal(getShellWait('core-worker-boot-ready').deadlineMs, DEFAULT_BOOT_READY_TIMEOUT_MS);
  assert.equal(getShellWait('rom-hash-load').deadlineMs, DEFAULT_ROM_LOAD_TIMEOUT_MS);
  assert.ok(SHELL_WAITS.some((w) => w.id === 'core-worker-boot-ready'));
  assert.ok(SHELL_WAITS.some((w) => w.id === 'rom-hash-load'));
});

test('recoverShellWait dispatches recovery events to return ShellBinder from loading to lobby', () => {
  const doc = makeStubBinderDom();
  const binder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: true,
    debugUi: false,
  });

  binder.noteOwnRom(true, null);
  assert.equal(binder.getState().screen, 'loading');
  recoverShellWait(binder, 'core-worker-boot-ready');
  assert.equal(binder.getState().screen, 'lobby', 'boot timeout recovery returns shell to lobby');

  binder.noteOwnRom(true, null);
  assert.equal(binder.getState().screen, 'loading');
  recoverShellWait(binder, 'rom-hash-load');
  assert.equal(binder.getState().screen, 'lobby', 'rom load timeout recovery returns shell to lobby');

  assert.doesNotThrow(() => recoverShellWait(null, 'core-worker-boot-ready'));
});

test('live-emulator and index wire both boot and ROM load deadline recoveries end-to-end', () => {
  const root = new URL('../../', import.meta.url);
  const liveEmulatorSrc = readFileSync(new URL('web/play/live-emulator.ts', root), 'utf8');
  const indexSrc = readFileSync(new URL('web/play/index.ts', root), 'utf8');

  assert.match(liveEmulatorSrc, /onLoadTimeout:\s*\(\)\s*=>\s*\{\s*opts\.onRomLoadTimeout\?\.\(\);/s);
  assert.match(
    indexSrc,
    /onBootRejected:\s*\([^)]*\)\s*=>\s*\{[\s\S]*recoverShellWait\(shellBinder,\s*'core-worker-boot-ready'\)/,
  );
  assert.match(indexSrc, /onRomLoadTimeout:\s*\(\)\s*=>\s*\{\s*recoverShellWait\(shellBinder,\s*'rom-hash-load'\);/s);
});

test('CoreHost bootReadyTimeoutMs fires recovery hooks cleanly on hung worker boot', async () => {
  const timeouts: number[] = [];
  const errors: string[] = [];
  const canvas: CoreCanvas = {
    id: '',
    className: '',
    width: 320,
    height: 240,
    tabIndex: 0,
    getAttributeNames: () => [],
    getAttribute: () => null,
    setAttribute: () => {},
    transferControlToOffscreen: () => {
      // SAFETY: opaque OffscreenCanvas token transferred into CoreWorkerLike mock.
      return Object.create(null) satisfies object as OffscreenCanvas;
    },
  };
  const children: CoreCanvas[] = [canvas];
  const stage: CoreStage<CoreCanvas> = {
    querySelector: () => children[0] ?? null,
    contains: (node) => children.includes(node),
    appendChild: (node) => (children.push(node), node),
    replaceChild: (next, prev) => {
      children[children.indexOf(prev)] = next;
      return prev;
    },
  };
  const doc: CoreDocument<CoreCanvas> = {
    createElement: () => ({ ...canvas }),
  };
  const worker: CoreWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (msg: WasmWorkerInMessage) => {
      if (msg.kind === 'stop') {
        queueMicrotask(() => {
          const stoppedMsg: WasmWorkerOutMessage = {
            kind: 'stopped',
            generation: msg.generation,
            contextLost: true,
          };
          worker.onmessage?.({ data: stoppedMsg });
        });
      }
    },
    terminate: () => {},
  };

  const host = new CoreHost<CoreCanvas>({
    doc,
    stage,
    workerUrl: '/workers/v2-core-worker.js',
    bootReadyTimeoutMs: 20,
    teardownTimeoutMs: 10,
    createWorker: () => worker,
    onCanvasReplaced: () => {},
    onMessage: () => {},
    onBootTimeout: (gen) => timeouts.push(gen),
    onWorkerError: (msg) => errors.push(msg),
  });
  const params: CoreBootParams = {
    inputSab: new SharedArrayBuffer(16),
    audioSab: new SharedArrayBuffer(16),
    audioSampleRate: 48_000,
    romBuffer: new ArrayBuffer(8),
    attemptId: 1,
    localSlot: 0,
    activeSlotMask: 1,
    delayFrames: 0,
    mode: 'rollback',
  };
  await host.boot(params);
  await waitMs(40);
  assert.deepEqual(timeouts, [1]);
  assert.equal(errors.length, 1);
  assert.equal(host.isRunning(), false);
  await host.stop();
});

interface PendingResolvers {
  file: ((record: LoadedRomRecord) => void) | null;
  cache: ((record: LoadedRomRecord | null) => void) | null;
}

test('bindRomLoader bounds stalled file and cached ROM loads with romLoadTimeoutMs and cleans up timers', async () => {
  const { doc, romInput, cachedSelect, cachedLoadBtn } = makeFakeRomLoaderDoc();
  const sampleRecord: LoadedRomRecord = {
    sha256: 'a'.repeat(64),
    name: 'Smash.z64',
    bytes: new Uint8Array([1, 2, 3]),
    sizeBytes: 3,
    savedAtMs: 1,
  };

  const pending: PendingResolvers = { file: null, cache: null };
  let loadedCount = 0;
  let timeoutCount = 0;
  const statuses: string[] = [];

  const handle = bindRomLoader({
    doc,
    romLoadTimeoutMs: 25,
    listCachedRoms: async () => [],
    saveRomToLibrary: () =>
      new Promise<LoadedRomRecord>((resolve) => {
        pending.file = resolve;
      }),
    loadCachedRom: () =>
      new Promise<LoadedRomRecord | null>((resolve) => {
        pending.cache = resolve;
      }),
    onRom: () => {
      loadedCount += 1;
    },
    onStatus: (msg) => {
      statuses.push(msg);
    },
    onLoadTimeout: () => {
      timeoutCount += 1;
    },
  });

  const fakeFile = new File([new Uint8Array([1, 2, 3])], 'Smash.z64');
  romInput.files = makeSingleFileList(fakeFile);
  romInput.emit('change');

  await waitMs(45);
  assert.equal(timeoutCount, 1);
  assert.match(statuses.at(-1) ?? '', /in time/i);

  // Stale completion after timeout must be dropped.
  pending.file?.(sampleRecord);
  await waitMs(5);
  assert.equal(loadedCount, 0);

  // Cached ROM stall hits the same deadline.
  cachedSelect.value = sampleRecord.sha256;
  cachedLoadBtn.emit('click');
  await waitMs(45);
  assert.equal(timeoutCount, 2);
  pending.cache?.(sampleRecord);
  await waitMs(5);
  assert.equal(loadedCount, 0);

  handle.dispose();
});

test('bindRomLoader dispose() and superseding load cancel pending romLoadTimeoutMs timers', async () => {
  const { doc, romInput } = makeFakeRomLoaderDoc();
  let timeoutCount = 0;
  let callIndex = 0;
  const loadedNames: string[] = [];

  const handle = bindRomLoader({
    doc,
    romLoadTimeoutMs: 30,
    listCachedRoms: async () => [],
    saveRomToLibrary: (name) => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Promise<LoadedRomRecord>(() => {
          // Hang first file permanently; second file or dispose must cancel its timer.
        });
      }
      return Promise.resolve({
        sha256: 'b'.repeat(64),
        name,
        bytes: new Uint8Array([4, 5]),
        sizeBytes: 2,
        savedAtMs: 2,
      });
    },
    onRom: (rec) => {
      loadedNames.push(rec.name);
    },
    onStatus: () => {},
    onLoadTimeout: () => {
      timeoutCount += 1;
    },
  });

  romInput.files = makeSingleFileList(new File([new Uint8Array([1, 2])], 'Stall.z64'));
  romInput.emit('change');

  await waitMs(5);
  romInput.files = makeSingleFileList(new File([new Uint8Array([4, 5])], 'Fast.z64'));
  romInput.emit('change');

  await waitMs(45);
  assert.deepEqual(loadedNames, ['Fast.z64']);
  assert.equal(timeoutCount, 0);

  // Re-trigger hang and dispose immediately before deadline fires.
  callIndex = 0;
  romInput.emit('change');
  handle.dispose();
  await waitMs(45);
  assert.equal(timeoutCount, 0);
});

interface PendingBuffer {
  resolve: ((buf: ArrayBuffer) => void) | null;
}

test('bindRomLoader skips hashing and preserves timeout status when file.arrayBuffer() resolves late', async () => {
  const { doc, romInput } = makeFakeRomLoaderDoc();
  const pending: PendingBuffer = { resolve: null };
  let saveCalls = 0;
  let timeoutCount = 0;
  const statuses: string[] = [];

  const handle = bindRomLoader({
    doc,
    romLoadTimeoutMs: 25,
    listCachedRoms: async () => [],
    saveRomToLibrary: async (name, bytes) => {
      saveCalls += 1;
      return { sha256: 'c'.repeat(64), name, bytes, sizeBytes: bytes.byteLength, savedAtMs: 3 };
    },
    onRom: () => {},
    onStatus: (msg) => {
      statuses.push(msg);
    },
    onLoadTimeout: () => {
      timeoutCount += 1;
    },
  });

  // SAFETY: fake File stub implements name, size, and stalled arrayBuffer() read by bindRomLoader.
  const slowFile = Object.assign(Object.create(null), {
    name: 'SlowDisk.z64',
    size: 4,
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((resolve) => {
        pending.resolve = resolve;
      }),
  }) satisfies object as File;

  romInput.files = makeSingleFileList(slowFile);
  romInput.emit('change');

  await waitMs(45);
  assert.equal(timeoutCount, 1);
  assert.deepEqual(statuses, ["Couldn't read the ROM in time — try dropping it again."]);

  pending.resolve?.(new Uint8Array([1, 2, 3, 4]).buffer);
  await waitMs(10);
  assert.equal(saveCalls, 0, 'saveRomToLibrary must not run after arrayBuffer() resolves past deadline');
  assert.deepEqual(
    statuses,
    ["Couldn't read the ROM in time — try dropping it again."],
    'late arrayBuffer() must not overwrite retry status with Hashing & caching',
  );

  handle.dispose();
});
