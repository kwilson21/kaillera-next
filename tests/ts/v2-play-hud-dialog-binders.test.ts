import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { HostLeaveChoice, HostReturnChoice, TrainingConsentChoice } from '../../web/play/dialogs-binder.ts';
import { createNoticesBinder } from '../../web/play/notices-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { buildInfoHudInput, mountSlice6Binders, type Slice6BindersHandle } from '../../web/play/hud-dialog-binders.ts';
import { createShellBinder, type ShellBinder } from '../../web/play/shell-binder.ts';

class FakeNode extends EventTarget {
  id = '';
  className = '';
  hidden = false;
  type = '';
  textContent = '';
  href = '';
  returnValue = '';
  open = false;
  showModalCalls = 0;
  parentElement: FakeNode | null = null;
  readonly children: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly classList = { toggle: (_token: string, force?: boolean): boolean => Boolean(force) };
  getAttribute = (name: string): string | null => this.attrs.get(name) ?? null;
  setAttribute = (name: string, value: string): void => {
    this.attrs.set(name, value);
  };
  querySelector = (selector: string): FakeNode | null =>
    selector === '.error-card' ? (this.children.find((c) => c.className === 'error-card') ?? null) : null;
  appendChild(child: FakeNode): FakeNode {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of [...this.children]) child.remove();
    for (const node of nodes) this.appendChild(node);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(other: FakeNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  showModal(): void {
    this.showModalCalls += 1;
    this.open = true;
  }
  close(val?: string): void {
    if (!this.open) return;
    if (val !== undefined) this.returnValue = val;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
}

class FakeDoc extends EventTarget {
  readonly body = new FakeNode();
  fullscreenElement: FakeNode | null = null;
  activeElement: FakeNode | null = null;
  fsListenerCount = 0;
  readonly nodes = new Map<string, FakeNode>();
  override addEventListener(type: string, fn: EventListenerOrEventListenerObject | null): void {
    if (type === 'fullscreenchange') this.fsListenerCount += 1;
    super.addEventListener(type, fn);
  }
  override removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null): void {
    if (type === 'fullscreenchange') this.fsListenerCount -= 1;
    super.removeEventListener(type, fn);
  }
  asDocument(): Document {
    // SAFETY: fake Document implements DOM element lookup, creation, and fullscreen events for unit tests.
    return Object.defineProperties(Object.create(null), {
      body: { value: this.body },
      fullscreenElement: { get: () => this.fullscreenElement },
      activeElement: { get: () => this.activeElement },
      getElementById: { value: (id: string) => this.nodes.get(id) ?? null },
      createElement: { value: () => new FakeNode() },
      addEventListener: { value: (t: string, fn: EventListener) => this.addEventListener(t, fn) },
      removeEventListener: { value: (t: string, fn: EventListener) => this.removeEventListener(t, fn) },
    }) satisfies object as Document;
  }
}

let savedDialogDesc: PropertyDescriptor | undefined;
let patchedDialog = false;
afterEach(() => {
  if (!patchedDialog) return;
  if (savedDialogDesc) Object.defineProperty(globalThis, 'HTMLDialogElement', savedDialogDesc);
  else Reflect.deleteProperty(globalThis, 'HTMLDialogElement');
  patchedDialog = false;
});

function createHarness() {
  if (!patchedDialog) {
    savedDialogDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLDialogElement');
    Object.defineProperty(globalThis, 'HTMLDialogElement', { value: FakeNode, configurable: true, writable: true });
    patchedDialog = true;
  }
  const fakeDoc = new FakeDoc();
  for (const id of Object.values(PLAY_IDS)) {
    const node = Object.assign(new FakeNode(), { id });
    if (id.endsWith('-dialog')) node.setAttribute('aria-labelledby', `${id}-title`);
    fakeDoc.nodes.set(id, node);
  }
  const n = (id: string): FakeNode => {
    const el = fakeDoc.nodes.get(id);
    if (!el) throw new Error(id);
    return el;
  };
  n(PLAY_IDS.errorMsg).appendChild(Object.assign(new FakeNode(), { className: 'error-card' }));
  n(PLAY_IDS.floatingNotices).appendChild(n(PLAY_IDS.toastContainer));
  n(PLAY_IDS.playNotices).append(
    n(PLAY_IDS.hostWaitBanner),
    n(PLAY_IDS.reconnectingBanner),
    n(PLAY_IDS.matchRecoveryBanner),
    n(PLAY_IDS.floatingNotices),
  );
  fakeDoc.body.append(n(PLAY_IDS.roomNotices), n(PLAY_IDS.playNotices), n(PLAY_IDS.noticeAnnouncer));
  return { fakeDoc, doc: fakeDoc.asDocument(), n };
}

function makeRoomView(overrides: Partial<RoomView> = {}): RoomView {
  return {
    roomId: 'RM61',
    roomVersion: 1,
    engineVersion: 'v2',
    mode: 'rollback',
    listed: true,
    hasPassword: false,
    captureAllowed: false,
    roomOwnerId: 'p0',
    matchHostSlot: 0,
    attemptId: 3,
    delay: 2,
    gameId: 'ssb64',
    romSha256: null,
    sessionSaveHash: null,
    seats: [0, 1, 2, 3].map((slot) => ({
      slot,
      pid: slot < 2 ? `p${slot}` : null,
      name: slot === 0 ? 'Alice' : slot === 1 ? 'Bob' : null,
      seatGeneration: slot < 2 ? 1 : 0,
      connected: slot < 2,
      disconnectedAtMs: null,
      sfuOnlyPreferred: false,
      romReady: slot < 2,
      sealedAtFrame: null,
    })),
    spectatorCount: 0,
    state: 'playing',
    ...overrides,
  };
}

test('onDialogChange opens native <dialog> via showModal(), Escape/close dispatches CLOSE_DIALOG once, and leave invokes onLeaveRoom', () => {
  const { doc, n } = createHarness();
  let shellBinder: ShellBinder | null = null;
  let s6Binders: Slice6BindersHandle | null = null;
  let leaveCalls = 0;
  const leaveChoices: HostLeaveChoice[] = [];
  const returnChoices: HostReturnChoice[] = [];
  const consentChoices: TrainingConsentChoice[] = [];

  const notices = createNoticesBinder({ doc });
  s6Binders = mountSlice6Binders({
    doc,
    notices,
    getShellBinder: () => shellBinder,
    localPid: 'p0',
    onLeaveRoom: () => {
      leaveCalls += 1;
    },
    onHostLeaveChoice: (c) => leaveChoices.push(c),
    onHostReturnChoice: (c) => returnChoices.push(c),
    onTrainingConsentChoice: (c) => consentChoices.push(c),
  });
  shellBinder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    onDialogChange: (dialog) => s6Binders?.syncDialog(dialog),
  });

  let closeDispatches = 0;
  const origDispatch = shellBinder.dispatch;
  shellBinder.dispatch = (ev) => {
    if (ev.type === 'CLOSE_DIALOG') closeDispatches += 1;
    return origDispatch(ev);
  };

  const consentDlg = n(PLAY_IDS.trainingConsentDialog);
  shellBinder.dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.trainingConsentDialog });
  assert.deepEqual([consentDlg.open, consentDlg.showModalCalls], [true, 1]);
  consentDlg.dispatchEvent(new Event('cancel', { cancelable: true }));
  consentDlg.close();
  assert.deepEqual([shellBinder.getState().activeDialog, closeDispatches, consentChoices], ['none', 1, ['decline']]);

  const returnDlg = n(PLAY_IDS.hostReturnDialog);
  shellBinder.dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.hostReturnDialog });
  returnDlg.close('host');
  assert.deepEqual([shellBinder.getState().activeDialog, closeDispatches, returnChoices], ['none', 2, ['host']]);

  shellBinder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  shellBinder.dispatch({ type: 'START_CLICK' });
  shellBinder.dispatch({ type: 'CORE_READY' });
  const leaveDlg = n(PLAY_IDS.hostLeaveDialog);
  shellBinder.dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.hostLeaveDialog });
  assert.equal(leaveDlg.open, true);
  n(PLAY_IDS.confirmHostLeave).dispatchEvent(new Event('click'));
  assert.deepEqual(
    [leaveDlg.open, shellBinder.getState().activeDialog, closeDispatches, leaveChoices, leaveCalls],
    [false, 'none', 3, ['leave'], 1],
  );

  s6Binders.dispose();
  shellBinder.dispose();
  notices.dispose();
});

test('mountSlice6Binders does not attach duplicate fullscreenchange listener (notices-binder owns fullscreen)', () => {
  const { fakeDoc, doc } = createHarness();
  let placeCalls = 0;
  const s6 = mountSlice6Binders({
    doc,
    notices: {
      placeNoticeLayer: () => void (placeCalls += 1),
      setMatchId: () => {},
      showErrorCard: () => {},
      updateInfoHud: () => {},
    },
    getShellBinder: () => null,
  });
  assert.equal(fakeDoc.fsListenerCount, 0);
  fakeDoc.dispatchEvent(new Event('fullscreenchange'));
  s6.dispose();
  assert.deepEqual([placeCalls, fakeDoc.fsListenerCount], [0, 0]);
});

test('syncRoomMeta updates matchId, #info-stats --/live/reset, and #info-peers via updateInfoHud', () => {
  const { doc, n } = createHarness();
  const notices = createNoticesBinder({ doc });
  let lastSetMatchId: string | null = null;
  const origSetMatchId = notices.setMatchId;
  const s6 = mountSlice6Binders({
    doc,
    notices: {
      placeNoticeLayer: notices.placeNoticeLayer,
      setMatchId: (id) => {
        lastSetMatchId = id;
        origSetMatchId(id);
      },
      showErrorCard: notices.showErrorCard,
      updateInfoHud: notices.updateInfoHud,
    },
    getShellBinder: () => null,
    localPid: 'p0',
    getPeerRttMs: (slot) => (slot === 1 ? 24 : null),
  });

  const view = makeRoomView({ mode: 'lockstep', delay: 4, attemptId: 7 });
  s6.syncRoomMeta(view);
  assert.equal(lastSetMatchId, 'RM61-7');
  assert.equal(n(PLAY_IDS.infoHeader).textContent, 'RM61 | Classic');
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Ping: 24ms | Frame: -- | Delay: 4f | Players: 2');
  assert.equal(n(PLAY_IDS.infoPeers).textContent, 'P2: 24ms');
  s6.syncStats({ fps: 60, frame: 360, rollbacks: 2 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: 60 | Ping: 24ms | Frame: 360 | Delay: 4f | Players: 2');
  s6.syncRoomMeta({ ...view, state: 'lobby' });
  s6.syncStats({ fps: 59, frame: 999, rollbacks: 9 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Ping: 24ms | Frame: -- | Delay: 4f | Players: 2');
  s6.syncRoomMeta(view);
  s6.syncStats({ fps: 60, frame: 400, rollbacks: 1 });
  s6.syncRoomMeta({ ...view, attemptId: 8 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Ping: 24ms | Frame: -- | Delay: 4f | Players: 2');
  assert.deepEqual(buildInfoHudInput(view, 'spectator', 'spec-1').peers, [
    { slot: 0, rttMs: null },
    { slot: 1, rttMs: null },
  ]);

  s6.dispose();
  notices.dispose();
});

test('Slice 8 wires #gesture-prompt, host #toolbar-leave/#toolbar-end dialog, #watch-instead-btn, and showFatalError', () => {
  const { doc, n } = createHarness();
  let acks = 0;
  let leaves = 0;
  let ends = 0;
  let leaveRoomCalls = 0;
  const navUrls: string[] = [];
  let shellBinder: ShellBinder | null = null;

  const notices = createNoticesBinder({ doc });
  const s6 = mountSlice6Binders({
    doc,
    notices,
    getShellBinder: () => shellBinder,
    localPid: 'p0',
    origin: 'https://kaillera.example',
    roomCode: 'RM80',
    sfuProvider: 'livekit',
    onLeaveRoom: () => {
      leaveRoomCalls += 1;
    },
  });
  shellBinder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    origin: 'https://kaillera.example',
    roomCode: 'RM80',
    sfuProvider: 'livekit',
    onDialogChange: (dialog) => s6.syncDialog(dialog),
    onGestureAck: () => {
      acks += 1;
    },
    navigate: (url) => navUrls.push(url),
    onLeave: () => {
      leaves += 1;
    },
    onEndMatch: () => {
      ends += 1;
    },
  });

  // 1. #gesture-prompt click and Enter/Space while on gesture screen + dispose cleanup.
  const gp = n(PLAY_IDS.gesturePrompt);
  gp.dispatchEvent(new Event('click'));
  assert.deepEqual([shellBinder.getState().screen, acks], ['lobby', 0]);
  shellBinder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  shellBinder.dispatch({ type: 'START_CLICK' });
  shellBinder.dispatch({ type: 'NEED_GESTURE' });
  gp.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  assert.deepEqual([shellBinder.getState().screen, acks], ['gesture', 0]);
  gp.dispatchEvent(new Event('click'));
  assert.deepEqual([shellBinder.getState().screen, acks], ['loading', 1]);

  shellBinder.dispatch({ type: 'NEED_GESTURE' });
  const enterEv = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' });
  gp.dispatchEvent(enterEv);
  assert.deepEqual([shellBinder.getState().screen, acks, enterEv.defaultPrevented], ['loading', 2, true]);

  shellBinder.dispatch({ type: 'NEED_GESTURE' });
  const spaceEv = Object.assign(new Event('keydown', { cancelable: true }), { key: ' ' });
  gp.dispatchEvent(spaceEv);
  assert.deepEqual([shellBinder.getState().screen, acks, spaceEv.defaultPrevented], ['loading', 3, true]);

  // 2. Host playing #toolbar-end triggers onEndMatch (not host-leave-dialog); #toolbar-leave opens host-leave-dialog and confirm invokes onLeaveRoom.
  shellBinder.dispatch({ type: 'CORE_READY' });
  n(PLAY_IDS.toolbarEnd).dispatchEvent(new Event('click'));
  assert.deepEqual(
    [ends, shellBinder.getState().activeDialog, n(PLAY_IDS.hostLeaveDialog).open, leaves],
    [1, 'none', false, 0],
  );
  n(PLAY_IDS.toolbarLeave).dispatchEvent(new Event('click'));
  assert.deepEqual(
    [shellBinder.getState().activeDialog, n(PLAY_IDS.hostLeaveDialog).open, leaves],
    [PLAY_IDS.hostLeaveDialog, true, 0],
  );
  n(PLAY_IDS.confirmHostLeave).dispatchEvent(new Event('click'));
  assert.deepEqual([n(PLAY_IDS.hostLeaveDialog).open, leaveRoomCalls], [false, 1]);

  // Guest #toolbar-leave leaves immediately without opening host-leave-dialog.
  shellBinder.dispatch({ type: 'SET_ROLE', role: 'guest' });
  n(PLAY_IDS.toolbarLeave).dispatchEvent(new Event('click'));
  assert.deepEqual([shellBinder.getState().screen, shellBinder.getState().activeDialog, leaves], ['lobby', 'none', 1]);

  // 3. #watch-instead-btn navigates to spectator URL when valid.
  n(PLAY_IDS.watchInsteadBtn).dispatchEvent(new Event('click'));
  assert.deepEqual(navUrls, ['https://kaillera.example/play/play-v2.html?room=RM80&role=spectator&sfu=livekit']);

  // 4. showFatalError transitions to error screen and renders #error-msg .error-card with joinUrl.
  s6.showFatalError('Room closed by host');
  const card = n(PLAY_IDS.errorMsg).querySelector('.error-card');
  const links = card?.children.filter((c) => c.href.length > 0).map((c) => c.href) ?? [];
  assert.equal(shellBinder.getState().screen, 'error');
  assert.equal(n(PLAY_IDS.errorMsg).hidden, false);
  assert.equal(card?.children[1]?.textContent, 'Room closed by host');
  assert.deepEqual(links, ['https://kaillera.example/join?room=RM80&sfu=livekit', '/']);

  // hideJoinLink omits "Join this room" when the room is closed or timed out.
  shellBinder.dispatch({ type: 'RETURN_TO_LOBBY' });
  s6.showFatalError('WebSocket reconnect exceeded 20000ms deadline', { hideJoinLink: true });
  const noJoinLinks =
    n(PLAY_IDS.errorMsg)
      .querySelector('.error-card')
      ?.children.filter((c) => c.href.length > 0)
      .map((c) => c.href) ?? [];
  assert.deepEqual(noJoinLinks, ['/']);

  // Dispose removes #gesture-prompt listeners cleanly.
  shellBinder.dispatch({ type: 'RETURN_TO_LOBBY' });
  shellBinder.dispatch({ type: 'SET_ROLE', role: 'host' });
  shellBinder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  shellBinder.dispatch({ type: 'START_CLICK' });
  shellBinder.dispatch({ type: 'NEED_GESTURE' });
  shellBinder.dispose();
  s6.dispose();
  gp.dispatchEvent(new Event('click'));
  gp.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.deepEqual([shellBinder.getState().screen, acks], ['gesture', 3]);

  // Solo #toolbar-leave leaves immediately; invalid origin/roomCode makes watch navigation and joinUrl no-op/null.
  const soloShell = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: true,
    debugUi: false,
    onLeave: () => (leaves += 1),
  });
  soloShell.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  soloShell.dispatch({ type: 'START_CLICK' });
  soloShell.dispatch({ type: 'CORE_READY' });
  n(PLAY_IDS.toolbarLeave).dispatchEvent(new Event('click'));
  assert.deepEqual([soloShell.getState().screen, leaves], ['lobby', 2]);
  n(PLAY_IDS.watchInsteadBtn).dispatchEvent(new Event('click'));
  assert.equal(navUrls.length, 1);

  const s6NoOrigin = mountSlice6Binders({ doc, notices, getShellBinder: () => soloShell, roomCode: '' });
  s6NoOrigin.showFatalError('Socket failed');
  const card2Links =
    n(PLAY_IDS.errorMsg)
      .querySelector('.error-card')
      ?.children.filter((c) => c.href.length > 0)
      .map((c) => c.href) ?? [];
  assert.deepEqual([soloShell.getState().screen, card2Links], ['error', ['/']]);

  s6NoOrigin.dispose();
  soloShell.dispose();
  notices.dispose();
});

test('onWatchInstead overrides spectate navigation and GESTURE_ACK unlocks audio synchronously and replays CORE_READY', () => {
  const { doc, n } = createHarness();
  const order: string[] = [];
  let audioState = 'suspended';
  const sb = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    getAudioState: () => audioState,
    onGestureAudioUnlock: () => void [(audioState = 'running'), order.push('unlock')],
    onGestureAck: () => order.push('ack'),
    onWatchInstead: () => order.push('watch-instead'),
    navigate: () => order.push('navigate'),
    onScreenChange: (screen) => order.push(`screen:${screen}`),
  });
  sb.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  sb.dispatch({ type: 'START_CLICK' });
  sb.dispatch({ type: 'CORE_READY' });
  assert.equal(sb.getState().screen, 'gesture');
  n(PLAY_IDS.gesturePrompt).dispatchEvent(new Event('click'));
  assert.equal(sb.getState().screen, 'playing');
  assert.equal(order.indexOf('unlock') >= 0 && order.indexOf('unlock') < order.indexOf('screen:playing'), true);
  n(PLAY_IDS.watchInsteadBtn).dispatchEvent(new Event('click'));
  assert.deepEqual(
    order.filter((x) => x === 'watch-instead' || x === 'navigate'),
    ['watch-instead'],
  );
  sb.dispose();
});

test('hud-dialog-binders polls getStreamStats only when #info-overlay open and emits lifecycle toasts', async () => {
  const { doc, n } = createHarness();
  const [notices, polls] = [createNoticesBinder({ doc }), [0]];
  const toasts: string[] = [];
  const getStreamStats = async () => ((polls[0]! += 1), { codec: 'VP8', resolution: '640x480', bitrateMbps: 2.5 });
  const no = { ...notices, showToast: (m: string) => (toasts.push(m), true) };
  n(PLAY_IDS.infoOverlay).hidden = true;
  const extra = { getInputType: () => 'Gamepad' as const, getResyncCount: () => 2, getStreamStats };
  const s6 = mountSlice6Binders({ doc, notices: no, getShellBinder: () => null, localPid: 'p0', ...extra });
  const base = makeRoomView({ state: 'lobby', attemptId: 0 });
  const s1 = base.seats.map((s) => (s.slot === 1 ? { ...s, pid: null, name: null } : s));
  const w = { ...base.seats[0]!, slot: 2, pid: 's1', name: 'Watch' };
  const addW = (a: RoomView['seats']) => a.map((s) => (s.slot === 2 ? w : s));
  s6.syncRoomMeta({ ...base, seats: s1 });
  s6.syncRoomMeta({ ...base, spectators: [{ pid: 's1', name: 'Watch' }] });
  s6.syncRoomMeta({ ...base, seats: addW(base.seats), spectators: [] });
  const cur = { ...base, seats: addW(s1), spectators: [] };
  s6.syncRoomMeta(cur);
  assert.deepEqual(toasts.splice(0), ['Bob joined', 'Watch is watching', 'Bob left']);
  s6.syncRoomMeta({ ...cur, mode: 'rollback', state: 'playing', attemptId: 5 });
  assert.ok(/Gamepad/.test(n(PLAY_IDS.infoHeader).textContent) && /Resyncs: 2/.test(n(PLAY_IDS.infoStats).textContent));
  s6.syncRoomMeta({ ...cur, mode: 'streaming', state: 'playing', attemptId: 6 });
  assert.equal(polls[0], 0);
  void [(n(PLAY_IDS.infoOverlay).hidden = false), s6.syncOverlay()];
  await Promise.resolve();
  assert.deepEqual([polls[0], /Codec: VP8/.test(n(PLAY_IDS.infoStats).textContent)], [1, true]);
  void [(n(PLAY_IDS.infoOverlay).hidden = true), s6.syncOverlay()];
  s6.syncRoomMeta({ ...cur, mode: 'streaming', state: 'lobby', attemptId: 6 });
  assert.deepEqual(toasts, ['Match #5 started', 'Match #6 started', 'Returned to lobby']);
  void [s6.dispose(), notices.dispose()];
});
