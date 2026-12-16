import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { queryPlayUiDom } from '../../web/play/dom-bindings.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindPlayUiDom, PlayUiViewModel } from '../../web/play/play-ui.ts';
import type { PlaySessionController } from '../../web/play/session-controller.ts';
import {
  PLAYER_NAME_STORAGE_KEY,
  persistPlayerName,
  resolveInitialPlayerName,
  type StorageLike,
} from '../../web/play/player-name.ts';
import {
  emitPlayStartupAnnouncements,
  mountSlice3Binders,
  prepSlice3,
  syncRoomRoster,
  type PlaySlice3WsPort,
} from '../../web/play/lobby-chrome-binders.ts';

class StubEl {
  hidden = false;
  readOnly = false;
  textContent = '';
  value = '';
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly bySel = new Map<string, StubEl>();
  readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  readonly classList = {
    toggle: (t: string, f?: boolean) =>
      (f ?? !this.classes.has(t)) ? (this.classes.add(t), true) : (this.classes.delete(t), false),
    contains: (t: string) => this.classes.has(t),
  };
  addEventListener = (t: string, fn: (ev: Event) => void) => {
    const s = this.listeners.get(t) ?? new Set<(ev: Event) => void>();
    s.add(fn);
    this.listeners.set(t, s);
  };
  removeEventListener = (t: string, fn: (ev: Event) => void) => void this.listeners.get(t)?.delete(fn);
  dispatch(t: string): void {
    // SAFETY: synthetic Event carries type/target/preventDefault for DOM binder dispatch.
    const ev = Object.assign(Object.create(null), {
      type: t,
      target: this,
      preventDefault() {},
    }) satisfies object as Event;
    for (const fn of this.listeners.get(t) ?? []) fn(ev);
  }
  querySelector = (s: string) => this.bySel.get(s) ?? null;
  setAttribute = (k: string, v: string) => void this.attrs.set(k, v);
}

function makeFakePlayDoc() {
  const byId = new Map<string, StubEl>();
  for (const id of Object.values(PLAY_IDS)) byId.set(id, new StubEl());
  const plist = byId.get(PLAY_IDS.playerList)!;
  for (let s = 0; s < 4; s += 1) {
    const slot = new StubEl();
    for (const c of ['.name', '.rom-status', '.claim-slot-btn', '.gamepad', '.device']) slot.bySel.set(c, new StubEl());
    plist.bySel.set(`.player-slot[data-slot="${s}"]`, slot);
  }
  // SAFETY: minimal Document stub supplying getElementById and createElement for Slice 3 binders.
  const doc = Object.assign(Object.create(null), {
    body: new StubEl(),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => (sel.startsWith('#') ? (byId.get(sel.slice(1)) ?? null) : null),
    createElement: () => new StubEl(),
  }) satisfies object as Document;
  return { doc, byId };
}

function makeView(state: RoomView['state'], spectators: RoomView['spectators'] = []): RoomView {
  return {
    roomId: 'TEST01',
    roomVersion: 2,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    spectatorCount: spectators?.length ?? 0,
    spectators,
    state,
    seats: [
      {
        slot: 0,
        pid: 'p0',
        name: 'Host',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: true,
        sealedAtFrame: null,
      },
      {
        slot: 1,
        pid: 'p1',
        name: 'a21',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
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
  };
}

test('resolveInitialPlayerName and persistPlayerName handle precedence, storage errors, and launch params', () => {
  const map = new Map<string, string>([[PLAYER_NAME_STORAGE_KEY, 'SavedFox']]);
  const store: StorageLike = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
  assert.equal(parsePlayLaunchParams('?room=R1').hasExplicitName, false);
  assert.equal(parsePlayLaunchParams('?room=R1&name=   ').hasExplicitName, false);
  assert.equal(parsePlayLaunchParams('?room=R1&name=Falco').hasExplicitName, true);
  assert.equal(resolveInitialPlayerName(null, store), 'SavedFox');
  assert.equal(resolveInitialPlayerName('ExplicitPuff', store), 'ExplicitPuff');
  persistPlayerName('  <Kirby>  ', store);
  assert.equal(map.get(PLAYER_NAME_STORAGE_KEY), 'Kirby');

  const broken: StorageLike = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.equal(resolveInitialPlayerName(null, broken), 'Player');
  assert.doesNotThrow(() => persistPlayerName('Safe', broken));
});

test('prepSlice3 + mountSlice3Binders commit editable #player-name-input to storage and WS', () => {
  const { doc, byId } = makeFakePlayDoc();
  const map = new Map<string, string>([[PLAYER_NAME_STORAGE_KEY, 'Ness']]);
  const store: StorageLike = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
  const calls: string[] = [];
  const ws: PlaySlice3WsPort = {
    updatePendingName: (n) => void calls.push(`pending:${n}`),
    sendSetName: (n) => (calls.push(`set:${n}`), true),
    sendClaimSlot: (s) => (calls.push(`claim:${s}`), true),
  };
  const launch = parsePlayLaunchParams('?room=ARENA1&pid=p-9');
  const s3 = prepSlice3(doc, 'https://kn.test', launch, { storage: store }, () => ws);
  assert.equal(s3.initialName, 'Ness');
  const binders = mountSlice3Binders(s3.options);
  const input = byId.get(PLAY_IDS.playerNameInput)!;
  assert.deepEqual([input.value, input.readOnly], ['Ness', false]);
  input.value = '  Marth  ';
  input.dispatch('change');
  assert.equal(map.get(PLAYER_NAME_STORAGE_KEY), 'Marth');
  assert.deepEqual(calls, ['pending:Marth', 'set:Marth']);
  byId
    .get(PLAY_IDS.playerList)
    ?.querySelector('.player-slot[data-slot="2"]')
    ?.querySelector('.claim-slot-btn')
    ?.dispatch('click');
  assert.deepEqual(calls, ['pending:Marth', 'set:Marth', 'claim:2']);
  binders.dispose();
});

test('syncRoomRoster renders seats, spectators, Agent 21 flair, and spectator-only lobby claim buttons', () => {
  const { doc, byId } = makeFakePlayDoc();
  const binders = mountSlice3Binders({ doc, onClaimSlot: () => {} });
  const plist = byId.get(PLAY_IDS.playerList)!;
  const specEl = byId.get(PLAY_IDS.spectatorList)!;
  const openBtn = plist.querySelector('.player-slot[data-slot="2"]')!.querySelector('.claim-slot-btn')!;

  const lobbyView = makeView('lobby', [{ pid: 'sp-1', name: 'Watcher' }]);
  syncRoomRoster(binders.roster, lobbyView, 'sp-1', true);
  assert.equal(plist.querySelector('.player-slot[data-slot="0"]')!.querySelector('.name')!.textContent, 'Host (host)');
  assert.equal(
    plist.querySelector('.player-slot[data-slot="1"]')!.querySelector('.name')!.classList.contains('flair'),
    true,
  );
  assert.equal(specEl.hidden, false);
  assert.equal(specEl.textContent, 'Watching: Watcher');
  assert.equal(openBtn.hidden, false);

  // Host or seated guest (canClaim=false) and playing state never see claim buttons.
  syncRoomRoster(binders.roster, lobbyView, 'p0', false);
  assert.equal(openBtn.hidden, true);
  syncRoomRoster(binders.roster, lobbyView, 'p1', false);
  assert.equal(openBtn.hidden, true);
  syncRoomRoster(binders.roster, makeView('playing', [{ pid: 'sp-1', name: 'Watcher' }]), 'sp-1', false);
  assert.equal(openBtn.hidden, true);
  syncRoomRoster(binders.roster, { ...lobbyView, spectatorCount: 2, spectators: undefined }, 'sp-1', true);
  assert.deepEqual([specEl.hidden, specEl.textContent], [false, 'Watching: 2']);

  syncRoomRoster(binders.roster, lobbyView, 'sp-1', true);
  const els = queryPlayUiDom(doc)!;
  const c0 = {
    getPhase: () => 'lobby' as const,
    getLocalSlot: () => 0,
    getActiveDesyncNotice: () => null,
    getManualResyncRequestsSent: () => 0,
  };
  // SAFETY: minimal controller stub supplies PlayUiViewModel constructor getters for DOM clobber check.
  const vm = new PlayUiViewModel({ controller: c0 satisfies Partial<PlaySessionController> as PlaySessionController });
  const unbind = bindPlayUiDom(vm, els);
  vm.setStatusMessage('Connected');
  vm.toggleAudioMute();
  const s0 = plist.querySelector('.player-slot[data-slot="0"]')!;
  assert.equal(
    `${specEl.textContent}|${s0.querySelector('.name')!.textContent}|${s0.querySelector('.rom-status')!.textContent}`,
    'Watching: Watcher|Host (host)|Ready',
  );
  unbind();
  binders.dispose();
});

test('emitPlayStartupAnnouncements logs Kaillera/EmuLinker Easter eggs and play-v2 markup/CSS match contract', () => {
  const logged: unknown[][] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => void logged.push(args);
  try {
    emitPlayStartupAnnouncements();
  } finally {
    console.log = origLog;
  }
  assert.deepEqual(logged, [
    ['kaillera-next — v0.9 forever'],
    ['Welcome to a new EmuLinker Server!'],
    ['Edit language.properties to setup your login announcements'],
  ]);

  const html = readFileSync(new URL('../../web/play/play-v2.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../web/play/play-v2.css', import.meta.url), 'utf8');
  assert.equal(html.includes(`<label for="${PLAY_IDS.optResync}">Desync prompt:</label>`), true);
  assert.match(html, /<option value="auto" selected>On desync \(manual resync\)<\/option>/);
  assert.equal(html.includes(`id="${PLAY_IDS.v2GuestAdvancedInfo}"`), true);
  assert.match(css, /#player-list \.name\.flair::after,\s*\.name\[data-a21\]::after\s*\{/);

  const idx = readFileSync(new URL('../../web/play/index.ts', import.meta.url), 'utf8');
  assert.match(
    idx,
    /const watchOnly =\s*!slice3Binders\.support\.verdict\.supported &&\s*launch\.role === 'spectator'/,
  );
  const { doc } = makeFakePlayDoc();
  class OC {
    // SAFETY: sentinel WebGL2 context satisfies non-null check in probeBrowserCapabilities.
    getContext = () => Object.create(null) satisfies object as WebGL2RenderingContext;
  }
  const cap = {
    RTCPeerConnection: function () {},
    WebAssembly: {},
    crossOriginIsolated: true,
    SharedArrayBuffer: function () {},
    OffscreenCanvas: OC,
  };
  const ok = mountSlice3Binders({ doc, probeEnv: cap });
  const unsup = mountSlice3Binders({ doc, probeEnv: { ...cap, crossOriginIsolated: false } });
  assert.deepEqual(
    [
      ok.support.verdict.supported,
      ok.support.verdict.canWatchInstead,
      unsup.support.verdict.supported,
      unsup.support.verdict.canWatchInstead,
    ],
    [true, true, false, true],
  );
  [ok, unsup].forEach((h) => h.dispose());
});
