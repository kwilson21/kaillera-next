import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { ClientWsMessageSchema, RoomViewSchema } from '../../shared/protocol/room-schemas.ts';
import { EngineSession, type EngineHostPort } from '../../web/play/engine-session.ts';
import { recoverInvalid } from '../../web/play/host-return-runtime.ts';
import type { MountedPlayApp } from '../../web/play/index.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import { idSelector, PLAY_IDS } from '../../web/play/play-ids.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import { tokenClaims } from '../../web/play/token-claims.ts';
import { RoomWsClient } from '../../web/transport/room-ws-client.ts';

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
  probe.onShellEvent = opts.onShellEvent;
  probe.onOwnRomHashed = opts.onOwnRomHashed;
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
  navigated?: string[];
  onReturnToLobby?: (() => void) | undefined;
  deferStartMatch?: ((resume: () => void) => void) | undefined;
  onShellEvent?: ((ev: { readonly type: string }) => void) | undefined;
  onOwnRomHashed?: ((hashed: boolean) => void) | undefined;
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
  readonly buttons = new Map(['host', 'guest'].map((k) => [`[value="${k}"]`, new FakeElement()]));
  getAttribute = () => 'title';
  querySelector = (sel: string): FakeElement | null => this.buttons.get(sel) ?? null;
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
  readonly toolbarEnd: FakeElement;
  readonly errorMsg: FakeElement;
  readonly consentDialog: FakeDialogElement;
  readonly hostReturnDialog: FakeDialogElement;
}

function fakePage(withStage: boolean): FakePage {
  const byId = new Map<string, FakeElement>(UI_SELECTORS.map((sel) => [sel, new FakeElement()]));
  const leaveBtn = byId.get(idSelector(PLAY_IDS.leaveBtn));
  if (!leaveBtn) throw new Error('fake page lost its leave button');
  const stage = withStage ? new FakeHtmlElement() : null;
  const errorMsg = new FakeElement();
  errorMsg.errorCard = new FakeElement();
  const consentDialog = new FakeDialogElement();
  const hostReturnDialog = new FakeDialogElement();
  const toolbarEnd = new FakeElement();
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
            : id === PLAY_IDS.hostReturnDialog
              ? hostReturnDialog
              : id === PLAY_IDS.toolbarEnd
                ? toolbarEnd
                : (byId.get(`#${id}`) ?? null),
    createElement: () => new FakeElement(),
  });
  return { doc, leaveBtn, toolbarEnd, errorMsg, consentDialog, hostReturnDialog };
}

const SOLO_ROOM = 'LEAVE1';

/**
 * Runs `body` with the browser globals `mountPlayV2Dom` reads (solo launch URL so it never opens a WebSocket) and a
 * fresh live-emulator probe, restoring a Node-global state afterwards.
 */
class Mem extends Map<string, string> {
  getItem = (k: string) => this.get(k) ?? null;
  setItem = (k: string, v: string) => void this.set(k, v);
  removeItem = (k: string) => void this.delete(k);
}
type PlayCtx = { local: Mem; session: Mem; sent: string[]; ws: EventTarget[] };
async function withPlayGlobals(
  body: (probe: LiveEmulatorProbe, stores: PlayCtx) => Promise<void>,
  search = `?room=${SOLO_ROOM}&pid=p1&name=Alice&solo=1`,
): Promise<void> {
  const probe: LiveEmulatorProbe = { mounts: 0, roomIds: [], disposed: 0, navigated: [] };
  const x: PlayCtx = { local: new Mem(), session: new Mem(), sent: [], ws: [] };
  const w = { readyState: 1, send: (d: string) => void x.sent.push(d), close: () => {} };
  const W = new Proxy(EventTarget, { construct: () => x.ws[x.ws.push(Object.assign(new EventTarget(), w)) - 1]! });
  const prevWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const names = [
    'knLeaveProbe',
    'location',
    'history',
    'localStorage',
    'sessionStorage',
    'HTMLElement',
    'HTMLDialogElement',
    'addEventListener',
    'removeEventListener',
  ];
  const caps = ['RTCPeerConnection', 'crossOriginIsolated', 'OffscreenCanvas'];
  for (const name of [...names, ...caps]) assert.equal(Reflect.has(globalThis, name), false, `unexpected ${name}`);
  Reflect.set(globalThis, 'knLeaveProbe', probe);
  Reflect.set(globalThis, 'location', {
    search,
    protocol: 'https:',
    host: 'example.test',
    origin: 'https://example.test',
    replace: (u: string) => void probe.navigated!.push(u),
  });
  Reflect.set(globalThis, 'history', { replaceState: () => {} });
  Reflect.set(globalThis, 'localStorage', x.local);
  Reflect.set(globalThis, 'sessionStorage', x.session);
  Reflect.set(globalThis, 'WebSocket', W);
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
    await body(probe, x);
  } finally {
    for (const name of [...names, ...caps]) Reflect.deleteProperty(globalThis, name);
    if (prevWs) Object.defineProperty(globalThis, 'WebSocket', prevWs);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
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

test('Leave disposes the live emulator exactly once, clears return tokens, and calls navigate("/")', () =>
  withPlayGlobals(async (probe, stores) => {
    const ks = ['kn-host-return:LEAVE1', 'kn-player-return:LEAVE1', 'kn-player-return:LEAVE1:p1'];
    for (const k of ks) stores.local.setItem(k, 't');
    stores.session.setItem('kn-reconnect-token:LEAVE1', 't');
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
      assert.deepEqual([probe.navigated, stores.session.getItem('kn-reconnect-token:LEAVE1')], [['/'], null]);
      for (const k of ks) assert.equal(stores.local.getItem(k), null);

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
    const probe: LiveEmulatorProbe = { mounts: 0, roomIds: [], disposed: 0, navigated: [] };
    const bu = new Set<(e: Event) => void>();
    const fireBu = (e = new Event('beforeunload', { cancelable: true })) => (
      bu.forEach((f) => f(e)),
      e.defaultPrevented
    );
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
      replace: (u: string) => void probe.navigated!.push(u),
    });
    const evFn = (a: boolean) => (t: string, f: (e: Event) => void) =>
      t === 'beforeunload' && (a ? bu.add(f) : bu.delete(f));
    Reflect.set(globalThis, 'HTMLElement', FakeHtmlElement);
    Reflect.set(globalThis, 'HTMLDialogElement', FakeDialogElement);
    Reflect.set(globalThis, 'addEventListener', evFn(true));
    Reflect.set(globalThis, 'removeEventListener', evFn(false));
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
      probe.onOwnRomHashed?.(true);
      probe.onShellEvent?.({ type: pid === 'p1' ? 'START_CLICK' : 'MATCH_STARTED' });
      probe.onShellEvent?.({ type: 'CORE_READY' });
      assert.equal(fireBu(), pid === 'p1');
      page.toolbarEnd.click();
      assert.deepEqual(probe.navigated, []);
      probe.onReturnToLobby?.();
      // Lobby state must not emit end-attempt even for host
      sock.emit('message', {
        data: JSON.stringify({
          type: 'room-view',
          view: { ...baseView, roomVersion: 3, state: 'lobby', matchHostSlot: null },
        }),
      });
      probe.onReturnToLobby?.();
      if (pid === 'p1') assert.deepEqual([page.leaveBtn.click(), fireBu(), probe.navigated], [undefined, false, ['/']]);
      return sent;
    } finally {
      app.dispose();
      assert.equal(bu.size, 0);
      for (const name of globals) Reflect.deleteProperty(globalThis, name);
    }
  };

  const hostSent = await runRoleCase('p1', 'Alice');
  const hostEnds = hostSent.filter((raw) => raw.includes('"end-attempt"'));
  assert.deepEqual(hostEnds, Array(2).fill(JSON.stringify({ type: 'end-attempt', attemptId: 3 })));

  const guestSent = await runRoleCase('p2', 'Bob');
  const guestEnds = guestSent.filter((raw) => raw.includes('"end-attempt"'));
  assert.deepEqual(guestEnds, []);
});

test('EngineSession.boot() awaits in-flight teardown() for Match #2', async () => {
  const boots: number[] = [];
  const rem: number[] = [];
  let done: (() => void) | null = null;
  const noop = () => {};
  const sab = new SharedArrayBuffer(64);
  const boot = async (p: { attemptId: number }) => void boots.push(p.attemptId);
  const stop = () => new Promise<void>((r) => void (done = r));
  const host: EngineHostPort = { boot, stop, postRemoteInput: (_s, f) => void rem.push(f), postRemoteAck: noop };
  const o1 = { host, inputSab: sab, audioSab: sab, soloRequested: false, getLocalSlot: () => 0 };
  const o2 = { ensureAudioStarted: async () => 48000, onSpectating: noop, onBootFailed: assert.fail, onTornDown: noop };
  const s = new EngineSession({ ...o1, ...o2 });
  await s.setRom({ sha256: 'a'.repeat(64), name: 'SSB.z64', sizeBytes: 4, savedAtMs: 0, bytes: new Uint8Array([1]) });
  const s0 = (i: number) =>
    `{"slot":${i},"pid":"p1","name":"A","seatGeneration":1,"connected":true,"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":true,"sealedAtFrame":null}`;
  const seats = [0, 1, 2, 3].map(s0).join(',');
  const raw = (a: number, st: string) =>
    `{"roomId":"RET01","roomVersion":${a + 1},"engineVersion":"v2","mode":"rollback","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p1","matchHostSlot":${st === 'playing' ? 0 : null},"attemptId":${a},"delay":2,"gameId":"ssb64","romSha256":"${'a'.repeat(64)}","sessionSaveHash":null,"spectatorCount":0,"state":"${st}","seats":[${seats}]}`;
  for (const x of [1, 0, 2, 2])
    await (s.applyRoomView(RoomViewSchema.parse(JSON.parse(raw(x || 1, x ? 'playing' : 'lobby')))), settle());
  assert.deepEqual(boots, [1]);
  s.routeRemoteInput(2, 1, 7, { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 });
  await (done!(), settle().then(settle));
  assert.deepEqual([boots, rem], [[1, 2], [7]]);
});

test('token-claims.ts and launch-params.ts normalize v2/legacy tokens and return/spectate params', () => {
  const eq: typeof assert.deepEqual = assert.deepEqual;
  const b64 = (o: Record<string, string | number>) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const v2 = `${b64({ kind: 'reconnect', roomId: 'RM1', pid: 'p1', seatGeneration: 1, attemptId: 0, exp: 9e9 })}.Sig_A-B`;
  const leg = `${b64({ k: 'reconnect', room: 'RM1', pid: 'p1', exp: 9e9 })}.${'a'.repeat(64)}`;
  const exp = { k: 'reconnect', room: 'RM1', pid: 'p1', exp: 9e9 };
  eq([tokenClaims(v2), tokenClaims(leg), tokenClaims('bad.token'), tokenClaims(null)], [exp, exp, null, null]);
  const p = parsePlayLaunchParams('?room=RM1&pid=p-check&returnHost=1&spectate=1', '#returnPlayer=p-9');
  eq([p.roomId, p.pid, p.role, p.returnHost, p.returnPlayer], ['RM1', 'p-check', 'spectator', true, 'p-9']);
  const b = parsePlayLaunchParams('?room=RM1');
  eq([b.role, b.returnHost, b.returnPlayer], ['player', false, null]);
});

test('#host-return-dialog host/guest/back & INVALID_RECONNECT_TOKEN recovery', async () => {
  const tok = `${Buffer.from('{"kind":"reconnect","roomId":"HR1","pid":"p-host","seatGeneration":1,"attemptId":0,"exp":9999999999}').toString('base64url')}.Sig_B64-Url`;
  type Cb = (pg: FakePage, p: LiveEmulatorProbe, c: PlayCtx) => void;
  const go = (q: string, fn: Cb) =>
    withPlayGlobals(async (p, c) => {
      c.local.setItem('kn-host-return:HR1', tok);
      if (q.includes('returnHost=1')) c.session.setItem('kn-reconnect-token:HR1', tok);
      const pg = fakePage(true),
        app = await mount(pg);
      return (async () => fn(pg, p, c))().finally(() => app.dispose());
    }, q);
  const fire = (c: PlayCtx, t: string, data?: string) =>
    c.ws[0]!.dispatchEvent(data ? Object.assign(new Event(t), { data }) : new Event(t));
  const openJoin = (c: PlayCtx) => (fire(c, 'open'), ClientWsMessageSchema.parse(JSON.parse(c.sent[0]!)));
  await go('?room=HR1&name=A', (pg, _, c) => {
    const d = pg.hostReturnDialog;
    assert.equal(d.open && !d.buttons.get('[value="host"]')?.hidden && !d.buttons.get('[value="guest"]')?.hidden, true);
    assert.equal(c.ws.length, 0);
    d.close('host');
    const j = openJoin(c);
    assert.ok(j.type === 'join' && j.pid === 'p-host' && j.reconnectToken === tok);
  });
  await go('?room=HR1&name=A', (pg, _, c) => {
    pg.hostReturnDialog.close('guest');
    const j = openJoin(c);
    assert.ok(j.type === 'join' && j.pid !== 'p-host' && j.reconnectToken === undefined);
  });
  await go('?room=HR1&name=A', (pg, p, c) => {
    pg.hostReturnDialog.close('back');
    assert.deepEqual([p.navigated, c.ws.length], [['/'], 0]);
  });
  await go('?room=HR1&returnHost=1&name=A', (__, _, c) => {
    fire(c, 'open');
    fire(c, 'message', JSON.stringify({ type: 'error', code: 'INVALID_RECONNECT_TOKEN', message: 'Expired' }));
    assert.equal(c.local.getItem('kn-host-return:HR1') ?? c.session.getItem('kn-reconnect-token:HR1'), null);
    assert.equal(c.ws.length, 1);
  });
  await go('?room=HR1&name=A', (pg, p, c) => {
    pg.hostReturnDialog.close('host');
    fire(c, 'open');
    Reflect.set(c.ws[0]!, 'send', () => assert.fail('DOMException: send failed'));
    pg.leaveBtn.click();
    assert.deepEqual([c.local.getItem('kn-host-return:HR1'), p.navigated], [null, ['/']]);
  });
});

test('Gate 2: ShellBinder.setLocalPid updates syncFromRoomView & recoverInvalid returns playing->lobby', () => {
  const pg = fakePage(true);
  const sh = createShellBinder({ doc: pg.doc, localPid: 'p1', soloRequested: false, debugUi: false });
  const mkS = (i: number) =>
    `{"slot":${i},"pid":"p${i}","name":"A","seatGeneration":1,"connected":true,"disconnectedAtMs":null,"sfuOnlyPreferred":false,"romReady":${i === 1},"sealedAtFrame":null}`;
  const raw = (st: string) =>
    `{"roomId":"G20","roomVersion":1,"engineVersion":"v2","mode":"streaming","listed":true,"hasPassword":false,"captureAllowed":false,"roomOwnerId":"p2","matchHostSlot":1,"attemptId":1,"delay":2,"gameId":"ssb64","romSha256":"${'a'.repeat(64)}","sessionSaveHash":null,"spectatorCount":0,"state":"${st}","seats":[${[0, 1, 2, 3].map(mkS).join(',')}]}`;
  const vL = RoomViewSchema.parse(JSON.parse(raw('lobby')));
  const vP = RoomViewSchema.parse(JSON.parse(raw('playing')));
  const st = (v: ReturnType<typeof RoomViewSchema.parse>, r: boolean) => (sh.syncFromRoomView(v, r), sh.getState());
  assert.deepEqual([st(vL, true).readyCount, st(vP, false).screen], [1, 'lobby']);
  sh.setLocalPid!('p0');
  const rc2 = st(vL, true).readyCount;
  st(vP, false);
  assert.deepEqual([rc2, sh.dispatch({ type: 'CORE_READY' }).screen], [2, 'playing']);
  const ws: RoomWsClient = Object.assign(Object.create(RoomWsClient.prototype), {
    setReconnectToken: () => {},
    close: () => {},
  });
  const lp = parsePlayLaunchParams('?room=G20');
  recoverInvalid('INVALID_RECONNECT_TOKEN', 'E', pg.doc, lp, 'p0', ws, sh, null, assert.fail);
  const d = pg.hostReturnDialog,
    s = sh.getState();
  assert.deepEqual([s.screen, s.activeDialog, d.hidden], ['lobby', PLAY_IDS.hostReturnDialog, false]);
  assert.deepEqual([d.buttons.get('[value="host"]')?.hidden, d.buttons.get('[value="guest"]')?.hidden], [true, false]);
  sh.dispose();
});
