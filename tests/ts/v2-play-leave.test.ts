import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { MountedPlayApp } from '../../web/play/index.ts';
import { idSelector, PLAY_IDS } from '../../web/play/play-ids.ts';

/**
 * Leave-room wiring of the real play bootstrap (`web/play/index.ts`, the `onLeave` callback it hands to
 * `PlayUiViewModel`): clicking Leave must dispose the live emulator (once) and drop the reference, and delete the
 * room's saved match. The real `mountPlayV2Dom` runs on a fake DOM; the real `bindPlayUiDom`, `PlayUiViewModel`,
 * `PlaySessionController`, `RoomWsClient` and `MatchSaveStore` run as shipped. Only `live-emulator.ts` (WebGL2 WASM
 * Worker, AudioContext, gamepad, ROM drop) is replaced, bundle-time, by a probe whose `dispose()` is counted.
 */

const STUB_LIVE_EMULATOR = `
export function mountLiveEmulator(opts) {
  const probe = globalThis.knLeaveProbe;
  probe.mounts += 1;
  probe.roomIds.push(opts.roomId);
  probe.onReturnToLobby = opts.onReturnToLobby;
  probe.deferStartMatch = opts.deferStartMatch;
  return {
    applyRoomView() {},
    setAudioMuted() {},
    dispose() { probe.disposed += 1; },
  };
}
`;

interface LiveEmulatorProbe {
  /** `mountLiveEmulator` calls made by the bootstrap. */
  mounts: number;
  roomIds: string[];
  /** `dispose()` calls on the handle the bootstrap holds. */
  disposed: number;
  onReturnToLobby?: (() => void) | undefined;
  deferStartMatch?: ((resume: () => void) => void) | undefined;
}

type MountPlayV2Dom = (doc: Document, opts: { readonly fetchImpl: typeof fetch }) => Promise<MountedPlayApp | null>;

let tmp = '';
let mountPlayV2Dom: MountPlayV2Dom | null = null;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'kn-play-leave-'));
  const stubPath = join(tmp, 'stub-live-emulator.mjs');
  writeFileSync(stubPath, STUB_LIVE_EMULATOR);
  const outfile = join(tmp, 'play-index.mjs');
  await build({
    entryPoints: [resolve('web/play/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
    // Only reachable through the dynamic `createSfuTransport('livekit')` import, which these tests never run.
    external: ['livekit-client'],
    plugins: [
      {
        name: 'stub-live-emulator',
        setup(b) {
          b.onResolve({ filter: /live-emulator\.ts$/ }, () => ({ path: stubPath }));
        },
      },
    ],
  });
  const mod: { readonly mountPlayV2Dom: MountPlayV2Dom } = await import(pathToFileURL(outfile).href);
  mountPlayV2Dom = mod.mountPlayV2Dom;
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

class FakeElement {
  textContent: string | null = '';
  href = '';
  hidden = true;
  disabled = false;
  className = '';
  children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly handlers = new Set<() => void>();
  errorCard: FakeElement | null = null;

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  addEventListener(_type: 'click', listener: () => void): void {
    this.handlers.add(listener);
  }

  removeEventListener(_type: 'click', listener: () => void): void {
    this.handlers.delete(listener);
  }

  querySelector(selector: string): FakeElement | null {
    return selector === '.error-card' ? this.errorCard : null;
  }

  appendChild(): void {}

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = nodes;
  }

  click(): void {
    for (const h of this.handlers) h();
  }
}

class FakeHtmlElement extends FakeElement {}

class FakeDialogElement extends EventTarget {
  open = false;
  returnValue = '';
  hidden = true;
  readonly classList = { toggle: () => false };
  getAttribute = () => 'title';
  querySelector = () => null;
  showModal = (): void => void (this.open = true);
  close = (val?: string): void => {
    if (val !== undefined) this.returnValue = val;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}

const UI_SELECTORS = [
  idSelector(PLAY_IDS.roomDisplay),
  idSelector(PLAY_IDS.phase),
  idSelector(PLAY_IDS.mode),
  idSelector(PLAY_IDS.delayReadout),
  idSelector(PLAY_IDS.attemptId),
  idSelector(PLAY_IDS.spectatorCount),
  idSelector(PLAY_IDS.engineStatus),
  idSelector(PLAY_IDS.desyncBanner),
  idSelector(PLAY_IDS.desyncDetail),
  idSelector(PLAY_IDS.manualResyncBtn),
  idSelector(PLAY_IDS.desyncDismissBtn),
  idSelector(PLAY_IDS.matchSaveBanner),
  idSelector(PLAY_IDS.matchSaveDetail),
  idSelector(PLAY_IDS.matchSaveResumeBtn),
  idSelector(PLAY_IDS.matchSaveDiscardBtn),
  idSelector(PLAY_IDS.audioMuteBtn),
  idSelector(PLAY_IDS.audioFlushBtn),
  idSelector(PLAY_IDS.leaveBtn),
  idSelector(PLAY_IDS.playerList),
] as const;

interface FakePage {
  readonly doc: Document;
  readonly leaveBtn: FakeElement;
  readonly errorMsg: FakeElement;
  readonly consentDialog: FakeDialogElement;
}

function fakePage(withStage: boolean): FakePage {
  const byId = new Map<string, FakeElement>(UI_SELECTORS.map((sel) => [sel, new FakeElement()]));
  const leaveBtn = byId.get(idSelector(PLAY_IDS.leaveBtn));
  if (!leaveBtn) throw new Error('fake page lost its leave button');
  const stage = withStage ? new FakeHtmlElement() : null;
  const errorMsg = new FakeElement();
  errorMsg.errorCard = new FakeElement();
  const consentDialog = new FakeDialogElement();
  // SAFETY: the stand-in starts empty and is given exactly the Document members queryPlayUiDom and mountPlayV2Dom read.
  const bare = Object.create(null) satisfies object as Document;
  const doc = Object.assign(bare, {
    querySelector: (selector: string) => byId.get(selector) ?? null,
    getElementById: (id: string) =>
      id === PLAY_IDS.stage
        ? stage
        : id === PLAY_IDS.errorMsg
          ? errorMsg
          : id === PLAY_IDS.trainingConsentDialog
            ? consentDialog
            : null,
    createElement: () => new FakeElement(),
  });
  return { doc, leaveBtn, errorMsg, consentDialog };
}

const SOLO_ROOM = 'LEAVE1';

/**
 * Runs `body` with the browser globals `mountPlayV2Dom` reads (solo launch URL so it never opens a WebSocket) and a
 * fresh live-emulator probe, restoring a Node-global state afterwards.
 */
async function withPlayGlobals(body: (probe: LiveEmulatorProbe) => Promise<void>): Promise<void> {
  const probe: LiveEmulatorProbe = { mounts: 0, roomIds: [], disposed: 0 };
  const names = [
    'knLeaveProbe',
    'location',
    'HTMLElement',
    'HTMLDialogElement',
    'addEventListener',
    'removeEventListener',
  ];
  const caps = ['RTCPeerConnection', 'crossOriginIsolated', 'OffscreenCanvas'];
  for (const name of [...names, ...caps]) assert.equal(Reflect.has(globalThis, name), false, `unexpected ${name}`);
  Reflect.set(globalThis, 'knLeaveProbe', probe);
  Reflect.set(globalThis, 'location', {
    search: `?room=${SOLO_ROOM}&pid=p1&name=Alice&solo=1`,
    protocol: 'https:',
    host: 'example.test',
    origin: 'https://example.test',
  });
  Reflect.set(globalThis, 'HTMLElement', FakeHtmlElement);
  Reflect.set(globalThis, 'HTMLDialogElement', FakeDialogElement);
  Reflect.set(globalThis, 'addEventListener', () => {});
  Reflect.set(globalThis, 'removeEventListener', () => {});
  Reflect.set(globalThis, 'RTCPeerConnection', function () {});
  Reflect.set(globalThis, 'crossOriginIsolated', true);
  Reflect.set(
    globalThis,
    'OffscreenCanvas',
    class {
      getContext() {
        return {};
      }
    },
  );
  try {
    await body(probe);
  } finally {
    for (const name of [...names, ...caps]) Reflect.deleteProperty(globalThis, name);
  }
}

/** Wall-clock bound for the one asynchronous step every test starts with (AGENTS.md: no unbounded waits). */
const MOUNT_DEADLINE_MS = 10_000;

/** Rejects with `what` if `work` has not settled within `ms`; the timer never outlives the race. */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function mount(page: FakePage): Promise<MountedPlayApp> {
  if (!mountPlayV2Dom) throw new Error('play bootstrap bundle was not built');
  const app = await withDeadline(
    mountPlayV2Dom(page.doc, {
      fetchImpl: () => Promise.reject(new Error('the leave tests never reach the network')),
    }),
    MOUNT_DEADLINE_MS,
    'mountPlayV2Dom',
  );
  if (!app) throw new Error('mountPlayV2Dom refused the fake page');
  return app;
}

/** Lets promise chains started by a click (the fire-and-forget save cleanup) settle, including any rejection. */
function settle(): Promise<void> {
  return new Promise((r) => {
    setImmediate(r);
  });
}

test('Leave disposes the live emulator exactly once and drops the reference', () =>
  withPlayGlobals(async (probe) => {
    const page = fakePage(true);
    const app = await mount(page);
    try {
      assert.equal(probe.mounts, 1, 'the bootstrap mounted the live emulator on #v2-stage');
      assert.deepEqual(probe.roomIds, [SOLO_ROOM]);
      assert.equal(typeof probe.deferStartMatch, 'function');
      let launches = 0;
      probe.deferStartMatch!(() => void (launches += 1));
      assert.equal(launches, 0, 'first match launch defers while consent dialog is open');
      page.consentDialog.close('decline');
      assert.equal(launches, 1, 'declining consent resumes deferred launch');
      probe.deferStartMatch!(() => void (launches += 1));
      assert.equal(launches, 2, 'subsequent launch proceeds immediately once consent notice is recorded');
      assert.equal(probe.disposed, 0, 'nothing is disposed before the user leaves');

      page.leaveBtn.click();
      assert.equal(
        app.viewModel.getState().phase,
        'closed',
        'the real Leave handler ran (controller.leave + view model)',
      );
      assert.equal(probe.disposed, 1, 'Leave disposes the live emulator');

      page.leaveBtn.click();
      assert.equal(probe.disposed, 1, 'a second Leave must not dispose the already-disposed emulator again');

      app.dispose();
      assert.equal(probe.disposed, 1, 'page teardown after Leave finds no emulator: the reference was dropped');
    } finally {
      app.dispose();
    }
  }));

test('Leave deletes the match save of this room', () =>
  withPlayGlobals(async () => {
    const page = fakePage(true);
    const app = await mount(page);
    const deleted: string[] = [];
    // Observe the real store instance the bootstrap closes over: the handler resolves `deleteRoom` at click time.
    app.matchSaveStore.deleteRoom = (roomId) => {
      deleted.push(roomId);
      return Promise.resolve();
    };
    try {
      page.leaveBtn.click();
      await settle();
      assert.deepEqual(deleted, [SOLO_ROOM], 'Leave deletes the saved match of exactly this room');
    } finally {
      app.dispose();
    }
  }));

test('Leave before any emulator is mounted does not throw and still deletes the match save', () =>
  withPlayGlobals(async (probe) => {
    const page = fakePage(false); // no #v2-stage: the bootstrap holds no live emulator (the pre-ROM window)
    const app = await mount(page);
    const deleted: string[] = [];
    app.matchSaveStore.deleteRoom = (roomId) => {
      deleted.push(roomId);
      return Promise.resolve();
    };
    try {
      assert.equal(probe.mounts, 0);
      assert.doesNotThrow(() => {
        page.leaveBtn.click();
      });
      await settle();
      assert.equal(app.viewModel.getState().phase, 'closed');
      assert.equal(probe.disposed, 0);
      assert.deepEqual(deleted, [SOLO_ROOM]);
    } finally {
      app.dispose();
    }
  }));

test('Leave swallows a failing match-save cleanup (no IndexedDB): it neither throws nor leaves an unhandled rejection', () =>
  withPlayGlobals(async (probe) => {
    const page = fakePage(true);
    const app = await mount(page); // the real IndexedDbMatchSaveBackend: Node has no indexedDB, so deleteRoom rejects
    try {
      assert.doesNotThrow(() => {
        page.leaveBtn.click();
      });
      await settle(); // an unhandled rejection surfaces here and fails the run
      assert.equal(probe.disposed, 1, 'the emulator is still disposed when the cleanup fails');
    } finally {
      app.dispose();
    }
  }));

test('showFatalError disposes the live emulator, closes controller/wsClient, and renders #error-msg card', () =>
  withPlayGlobals(async (probe) => {
    const page = fakePage(true);
    const app = await mount(page);
    try {
      assert.equal(probe.disposed, 0);
      assert.equal(app.controller.getPhase(), 'lobby');
      app.showFatalError('Fatal room failure');
      assert.equal(probe.disposed, 1, 'enterFatalError must dispose liveEmulator before rendering error');
      assert.equal(app.controller.getPhase(), 'closed', 'enterFatalError must close controller/wsClient');
      assert.equal(page.errorMsg.hidden, false);
      assert.equal(page.errorMsg.errorCard?.children[1]?.textContent, 'Fatal room failure');
      assert.equal(
        page.errorMsg.errorCard?.children[2]?.href,
        `https://example.test/play/play-v2.html?room=${SOLO_ROOM}`,
      );
      app.dispose();
      assert.equal(probe.disposed, 1, 'dispose after showFatalError must remain idempotent');
    } finally {
      app.dispose();
    }
  }));

test('Return to Lobby sends end-attempt with active attemptId for host only (never guest or lobby state)', async () => {
  const runRoleCase = async (pid: string, name: string): Promise<string[]> => {
    const sent: string[] = [];
    const probe: LiveEmulatorProbe = { mounts: 0, roomIds: [], disposed: 0 };
    interface FakeWsEvent {
      readonly data?: string;
    }
    const sockets: Array<{
      readyState: number;
      emit(type: string, ev?: FakeWsEvent): void;
      send(data: string): void;
      close(): void;
    }> = [];
    class FakeWs {
      readyState = 1;
      private readonly listeners = new Map<string, Array<(ev: FakeWsEvent) => void>>();
      constructor() {
        sockets.push(this);
      }
      addEventListener(type: string, fn: (ev: FakeWsEvent) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, ev: FakeWsEvent = {}): void {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      send(data: string): void {
        sent.push(data);
      }
      close(): void {}
    }
    const globals = [
      'knLeaveProbe',
      'location',
      'HTMLElement',
      'HTMLDialogElement',
      'addEventListener',
      'removeEventListener',
      'WebSocket',
      'RTCPeerConnection',
      'crossOriginIsolated',
      'OffscreenCanvas',
    ];
    Reflect.set(globalThis, 'knLeaveProbe', probe);
    Reflect.set(globalThis, 'location', {
      search: `?room=RET01&pid=${pid}&name=${name}`,
      protocol: 'https:',
      host: 'example.test',
      origin: 'https://example.test',
    });
    Reflect.set(globalThis, 'HTMLElement', FakeHtmlElement);
    Reflect.set(globalThis, 'HTMLDialogElement', FakeDialogElement);
    Reflect.set(globalThis, 'addEventListener', () => {});
    Reflect.set(globalThis, 'removeEventListener', () => {});
    Reflect.set(globalThis, 'WebSocket', FakeWs);
    Reflect.set(globalThis, 'RTCPeerConnection', function () {});
    Reflect.set(globalThis, 'crossOriginIsolated', true);
    Reflect.set(
      globalThis,
      'OffscreenCanvas',
      class {
        getContext() {
          return {};
        }
      },
    );
    const page = fakePage(true);
    const app = await mountPlayV2Dom!(page.doc, {
      fetchImpl: () => Promise.reject(new Error('unexpected fetch')),
    });
    assert.ok(app);
    try {
      const sock = sockets[0];
      assert.ok(sock);
      sock.emit('open');
      const baseView = {
        roomId: 'RET01',
        roomVersion: 2,
        engineVersion: 'v2' as const,
        mode: 'rollback' as const,
        listed: true,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p1',
        matchHostSlot: 0,
        attemptId: 3,
        delay: 2,
        gameId: 'ssb64',
        romSha256: 'a'.repeat(64),
        sessionSaveHash: null,
        seats: [0, 1, 2, 3].map((slot) => ({
          slot,
          pid: slot === 0 ? 'p1' : slot === 1 ? 'p2' : null,
          name: slot === 0 ? 'Alice' : slot === 1 ? 'Bob' : null,
          seatGeneration: slot < 2 ? 1 : 0,
          connected: slot < 2,
          disconnectedAtMs: null,
          sfuOnlyPreferred: false,
          romReady: true,
          sealedAtFrame: null,
        })),
        spectatorCount: 0,
        state: 'playing' as const,
      };
      sock.emit('message', {
        data: JSON.stringify({
          type: 'joined',
          role: 'player',
          slot: pid === 'p1' ? 0 : 1,
          seatGeneration: 1,
          reconnectToken: 'tok-ret',
          view: baseView,
        }),
      });
      probe.onReturnToLobby?.();
      // Lobby state must not emit end-attempt even for host
      sock.emit('message', {
        data: JSON.stringify({
          type: 'room-view',
          view: { ...baseView, roomVersion: 3, state: 'lobby', matchHostSlot: null },
        }),
      });
      probe.onReturnToLobby?.();
      return sent;
    } finally {
      app.dispose();
      for (const name of globals) Reflect.deleteProperty(globalThis, name);
    }
  };

  const hostSent = await runRoleCase('p1', 'Alice');
  const hostEnds = hostSent.filter((raw) => raw.includes('"end-attempt"'));
  assert.deepEqual(hostEnds, [JSON.stringify({ type: 'end-attempt', attemptId: 3 })]);

  const guestSent = await runRoleCase('p2', 'Bob');
  const guestEnds = guestSent.filter((raw) => raw.includes('"end-attempt"'));
  assert.deepEqual(guestEnds, []);
});
