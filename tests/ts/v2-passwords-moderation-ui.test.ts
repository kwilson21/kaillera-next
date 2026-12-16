import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { evaluateJoinState } from '../../web/join/join-model.ts';
import { parseRoomLookup } from '../../web/join/join-io.ts';
import { bindHostSettingsDom } from '../../web/play/host-settings-binder.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import {
  bindSettings,
  createPlayConnectionGuards,
  shouldHideJoinLinkForFatal,
} from '../../web/play/host-return-runtime.ts';
import { bindRosterDom } from '../../web/play/roster-binder.ts';
import {
  RoomWsClient,
  WS_CLOSE_BANNED,
  WS_CLOSE_KICKED,
  type MinimalWebSocket,
  type RoomSettingsPatch,
} from '../../web/transport/room-ws-client.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

class MockDomEl extends EventTarget {
  id = '';
  tagName: string;
  className = '';
  type = '';
  name = '';
  maxLength = 128;
  autocomplete = '';
  placeholder = '';
  required = false;
  disabled = false;
  checked = false;
  hidden = false;
  private _text: string | null = '';
  value = '';
  get textContent(): string | null {
    if (this.children.length > 0) return this.children.map((c) => c.textContent ?? '').join('');
    return this._text;
  }
  set textContent(v: string | null) {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this._text = v;
  }
  parentElement: MockDomEl | null = null;
  readonly children: MockDomEl[] = [];
  readonly attrs = new Map<string, string>();
  private readonly cls = new Set<string>();
  readonly classList = {
    toggle: (t: string, f?: boolean) => (
      (f ?? !this.cls.has(t)) ? this.cls.add(t) : this.cls.delete(t),
      this.cls.has(t)
    ),
    contains: (t: string) => this.cls.has(t),
  };

  constructor(tagName = 'div') {
    super();
    this.tagName = tagName.toUpperCase();
  }

  get nextSibling(): MockDomEl | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? (this.parentElement.children[idx + 1] ?? null)
      : null;
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }
  append(...nodes: MockDomEl[]): void {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  insertBefore(node: MockDomEl, ref: MockDomEl | null): MockDomEl {
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: MockDomEl[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  querySelectorAll(sel: string): MockDomEl[] {
    const out: MockDomEl[] = [];
    const visit = (node: MockDomEl): void => {
      for (const c of node.children) {
        if (matchesSel(c, sel)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel: string): MockDomEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  click(): void {
    this.dispatchEvent(new Event('click'));
  }
}

function matchesSel(el: MockDomEl, sel: string): boolean {
  if (sel.startsWith('.player-slot[data-slot="')) {
    const want = sel.slice('.player-slot[data-slot="'.length, -2);
    return el.className.split(/\s+/).includes('player-slot') && el.attrs.get('data-slot') === want;
  }
  if (sel.startsWith('.')) {
    const cls = sel.slice(1);
    return el.className.split(/\s+/).includes(cls) || el.classList.contains(cls);
  }
  return false;
}

function makeMockDoc() {
  const root = new MockDomEl('body');
  const findId = (node: MockDomEl, id: string): MockDomEl | null => {
    if (node.id === id) return node;
    for (const c of node.children) {
      const hit = findId(c, id);
      if (hit) return hit;
    }
    return null;
  };
  const getById = (id: string): MockDomEl | null => findId(root, id);
  // SAFETY: MockDomEl/doc implement the subset of Document APIs exercised by tested binders.
  const doc = Object.assign(Object.create(null), {
    body: root,
    getElementById: getById,
    createElement: (tag: string) => new MockDomEl(tag),
  }) satisfies object as Document;
  return { root, doc, getById };
}

class FakeSocket implements MinimalWebSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onclose: ((ev: { readonly code: number; readonly reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  closedWith: { code?: number | undefined; reason?: string | undefined } | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }
}

function baseRoomView(over: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'RM99',
    roomVersion: 2,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: false,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'host1',
    matchHostSlot: 0,
    attemptId: 0,
    delay: 2,
    gameId: null,
    romSha256: null,
    sessionSaveHash: null,
    seats: [
      {
        slot: 0,
        pid: 'host1',
        name: 'Host',
        seatGeneration: 1,
        connected: true,
        disconnectedAtMs: null,
        sfuOnlyPreferred: false,
        romReady: false,
        sealedAtFrame: null,
      },
      {
        slot: 1,
        pid: 'p2',
        name: 'Guest',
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
    spectatorCount: 1,
    spectators: [{ pid: 'sp1', name: 'Watcher' }],
    state: 'lobby',
    ...over,
  };
}

const origHtmlInputDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLInputElement');
afterEach(() => {
  if (origHtmlInputDesc) Object.defineProperty(globalThis, 'HTMLInputElement', origHtmlInputDesc);
  else Object.defineProperty(globalThis, 'HTMLInputElement', { value: undefined, configurable: true, writable: true });
});

describe('v2 passwords & moderation UI + transport', () => {
  it('RoomWsClient sends kick/ban/password and stops reconnect on KICKED/BANNED & 4003/4004', () => {
    const sock = new FakeSocket();
    let reconnects = 0;
    const errors: Array<{ code: string; msg: string }> = [];
    const client = new RoomWsClient({
      url: 'wss://kn.test/ws',
      pid: 'host1',
      name: 'Host',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => sock,
      scheduleReconnect: () => void (reconnects += 1),
      onRoomView: () => {},
      onError: (code, msg) => errors.push({ code, msg }),
    });
    client.connect();
    assert.equal(client.sendUpdateRoomSettings({ password: 'abc' }), true);
    assert.equal(client.sendKick('p2'), true);
    assert.equal(client.sendBan('sp1'), true);
    assert.deepEqual(
      sock.sent.map((s) => JSON.parse(s)),
      [
        { type: 'update-room-settings', password: 'abc' },
        { type: 'kick', targetPid: 'p2' },
        { type: 'ban', targetPid: 'sp1' },
      ],
    );

    sock.onmessage?.({ data: JSON.stringify({ type: 'error', code: 'KICKED', message: 'Kicked!' }) });
    sock.onclose?.({ code: WS_CLOSE_KICKED, reason: 'Kicked!' });
    assert.equal(reconnects, 0);
    assert.deepEqual(errors, [{ code: 'KICKED', msg: 'Kicked!' }]);

    const sock2 = new FakeSocket();
    const errors2: string[] = [];
    const c2 = new RoomWsClient({
      url: 'wss://kn.test/ws',
      pid: 'p2',
      name: 'Guest',
      role: 'player',
      sfuOnlyPreferred: false,
      capabilities: ['rollback-v2'],
      createWebSocket: () => sock2,
      scheduleReconnect: () => void (reconnects += 1),
      onRoomView: () => {},
      onError: (code) => errors2.push(code),
    });
    c2.connect();
    sock2.onclose?.({ code: WS_CLOSE_BANNED, reason: '' });
    assert.equal(reconnects, 0);
    assert.deepEqual(errors2, ['BANNED']);
  });

  it('host-settings-binder mounts live password controls and disables #opt-listed when passworded', () => {
    Object.defineProperty(globalThis, 'HTMLInputElement', { value: MockDomEl, configurable: true, writable: true });
    const { root, doc, getById } = makeMockDoc();
    const hostControls = new MockDomEl('div');
    hostControls.id = PLAY_IDS.hostControls;
    const listedRow = new MockDomEl('div');
    listedRow.className = 'host-options-row';
    const optListed = new MockDomEl('input');
    optListed.id = PLAY_IDS.optListed;
    listedRow.append(optListed);
    hostControls.append(listedRow);
    root.append(hostControls);

    const sent: RoomSettingsPatch[] = [];
    // SAFETY: RoomWsClient port stub exposing only sendUpdateRoomSettings for bindSettings test.
    const fakeWs = Object.assign(Object.create(null), {
      sendUpdateRoomSettings: (p: RoomSettingsPatch) => (sent.push(p), true),
    }) satisfies object as RoomWsClient;
    const binder = bindSettings(
      doc,
      null,
      null,
      () => 2,
      () => fakeWs,
    );

    const pwRow = getById('kn-host-password-row');
    const pwInput = getById('kn-host-password-input');
    const setBtn = getById('kn-host-password-set');
    const clearBtn = getById('kn-host-password-clear');
    assert.ok(pwRow && pwInput && setBtn && clearBtn);
    assert.equal(clearBtn.hidden, true);

    pwInput.value = 'top-secret';
    setBtn.click();
    assert.deepEqual(sent[0], { password: 'top-secret' });
    assert.equal(pwInput.value, '');

    binder.syncFromRoomView(baseRoomView({ hasPassword: true, listed: false }));
    assert.equal(clearBtn.hidden, false);
    assert.equal(setBtn.textContent, 'Update password');
    assert.equal(optListed.disabled, true);
    assert.equal(optListed.checked, false);

    clearBtn.click();
    assert.deepEqual(sent[1], { password: null });

    binder.syncFromRoomView(baseRoomView({ hasPassword: false, listed: false }));
    assert.equal(clearBtn.hidden, true);
    assert.equal(optListed.disabled, false);

    binder.dispose();
    assert.equal(getById('kn-host-password-row'), null);
  });

  it('roster-binder shows Kick/Ban buttons only for local host on non-self seats & spectators', () => {
    const { root, doc } = makeMockDoc();
    const plist = new MockDomEl('div');
    plist.id = PLAY_IDS.playerList;
    for (let s = 0; s < 4; s += 1) {
      const slot = new MockDomEl('div');
      slot.className = 'player-slot';
      slot.setAttribute('data-slot', String(s));
      const nm = new MockDomEl('span');
      nm.className = 'name';
      slot.append(nm);
      plist.append(slot);
    }
    const slist = new MockDomEl('div');
    slist.id = PLAY_IDS.spectatorList;
    root.append(plist, slist);

    const kicked: string[] = [];
    const banned: string[] = [];
    const roster = bindRosterDom({
      doc,
      onKick: (pid) => kicked.push(pid),
      onBan: (pid) => banned.push(pid),
    });

    const players = [
      { id: 'host1', slot: 0, name: 'Host' },
      { id: 'p2', slot: 1, name: 'Guest' },
    ];
    const spectators = [{ id: 'sp1', name: 'Watcher' }];

    roster.render({ players, spectators, spectatorCount: 1, ownerId: 'host1', selfId: 'host1' });
    const s0Actions = plist.querySelector('.player-slot[data-slot="0"]')?.querySelector('.slot-mod-actions');
    const s1Actions = plist.querySelector('.player-slot[data-slot="1"]')?.querySelector('.slot-mod-actions');
    const specKickBefore = slist.querySelector('.kick-btn');
    assert.equal(s0Actions?.hidden, true);
    assert.equal(s1Actions?.hidden, false);
    assert.ok(specKickBefore);
    // Repeated room-view render with unchanged spectators preserves live button node (keyboard focus)
    roster.render({ players, spectators, spectatorCount: 1, ownerId: 'host1', selfId: 'host1' });
    assert.equal(slist.querySelector('.kick-btn'), specKickBefore);
    s1Actions?.querySelector('.kick-btn')?.click();
    slist.querySelector('.ban-btn')?.click();
    assert.deepEqual(kicked, ['p2']);
    assert.deepEqual(banned, ['sp1']);

    roster.render({ players, spectators, spectatorCount: 1, ownerId: 'host1', selfId: 'p2' });
    assert.equal(s1Actions?.hidden, true);
    assert.equal(slist.textContent, 'Watching: Watcher');
    assert.equal(slist.querySelector('.kick-btn'), null);

    roster.dispose();
  });

  it('host-return-runtime treats BANNED without join link and KICKED with join link', () => {
    const fatals: Array<{ msg: string; hideJoinLink?: boolean | undefined }> = [];
    const { doc } = makeMockDoc();
    let closed = false;
    const mockFetch: typeof fetch = async () => new Response('{}', { status: 200 });
    const guards = createPlayConnectionGuards({
      doc,
      launch: parsePlayLaunchParams('?room=RM99&name=Guest'),
      soloRequested: false,
      fetchImpl: mockFetch,
      getPid: () => 'p2',
      isLeaving: () => false,
      onRedirectStart: () => {},
      cleanup: () => {},
      goHome: () => {},
      showFatal: (msg, opts) => fatals.push({ msg, hideJoinLink: opts?.hideJoinLink }),
      getShellBinder: () => null,
      onHostWaitChange: () => {},
      setStatus: () => {},
    });
    // SAFETY: RoomWsClient stub exposing only close() for fatal-error handling test.
    const ws = Object.assign(Object.create(null), {
      close: () => void (closed = true),
    }) satisfies object as RoomWsClient;

    assert.equal(shouldHideJoinLinkForFatal('BANNED'), true);
    assert.equal(shouldHideJoinLinkForFatal('KICKED'), false);

    guards.onWsError('KICKED', 'Removed', ws, null);
    guards.onWsError('BANNED', 'Banned forever', ws, null);
    assert.equal(closed, true);
    assert.deepEqual(fatals, [
      { msg: 'Removed', hideJoinLink: false },
      { msg: 'Banned forever', hideJoinLink: true },
    ]);
  });

  it('/join parseRoomLookup + evaluateJoinState surface Password required badge', () => {
    const locked = parseRoomLookup({
      status: 'lobby',
      player_count: 1,
      max_players: 4,
      host_name: 'Alice',
      game_id: 'ssb64',
      romName: null,
      hasPassword: true,
      closed: false,
    });
    assert.ok(locked);
    assert.equal(locked.hasPassword, true);
    const viewLocked = evaluateJoinState({
      invite: { code: 'ABC123', spectate: false, sfu: null },
      room: locked,
      supported: true,
      lookupFailed: false,
    });
    assert.equal(viewLocked.kind, 'waiting');
    if (viewLocked.kind === 'waiting') assert.ok(viewLocked.facts.includes('Password required'));

    const open = parseRoomLookup({
      status: 'lobby',
      player_count: 1,
      max_players: 4,
      host_name: 'Alice',
      game_id: 'ssb64',
      romName: null,
      hasPassword: false,
      closed: false,
    });
    assert.ok(open);
    const viewOpen = evaluateJoinState({
      invite: { code: 'ABC123', spectate: false, sfu: null },
      room: open,
      supported: true,
      lookupFailed: false,
    });
    assert.equal(viewOpen.kind, 'waiting');
    if (viewOpen.kind === 'waiting') assert.equal(viewOpen.facts.includes('Password required'), false);
  });
});

void bindHostSettingsDom;
