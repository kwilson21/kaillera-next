import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { HostLeaveChoice, HostReturnChoice, TrainingConsentChoice } from '../../web/play/dialogs-binder.ts';
import { createNoticesBinder } from '../../web/play/notices-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { buildInfoHudInput, mountSlice6Binders, type Slice6BindersHandle } from '../../web/play/s6-binders.ts';
import { createShellBinder, type ShellBinder } from '../../web/play/shell-binder.ts';

class FakeNode extends EventTarget {
  id = '';
  className = '';
  hidden = false;
  type = '';
  textContent = '';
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
  querySelector = (): FakeNode | null => null;
  appendChild(child: FakeNode): FakeNode {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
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

test('fullscreenchange calls placeNoticeLayer() and dispose() removes listener cleanly', () => {
  const { fakeDoc, doc, n } = createHarness();
  let placeCalls = 0;
  let activeMatchId: string | null = null;
  const s6 = mountSlice6Binders({
    doc,
    notices: {
      placeNoticeLayer: () => {
        placeCalls += 1;
        const fs = fakeDoc.fullscreenElement;
        const target = fs ?? fakeDoc.body;
        target.appendChild(n(PLAY_IDS.playNotices));
      },
      setMatchId: (id) => {
        activeMatchId = id;
      },
      updateInfoHud: () => {},
    },
    getShellBinder: () => null,
  });

  assert.equal(fakeDoc.fsListenerCount, 1);
  const fsRoot = new FakeNode();
  fakeDoc.fullscreenElement = fsRoot;
  fakeDoc.dispatchEvent(new Event('fullscreenchange'));
  assert.deepEqual([placeCalls, n(PLAY_IDS.playNotices).parentElement, activeMatchId], [1, fsRoot, null]);

  s6.dispose();
  assert.equal(fakeDoc.fsListenerCount, 0);
  fakeDoc.fullscreenElement = null;
  fakeDoc.dispatchEvent(new Event('fullscreenchange'));
  assert.equal(placeCalls, 1);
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
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Frame: -- | Delay: 4f | Rollbacks: --');
  assert.equal(n(PLAY_IDS.infoPeers).textContent, 'P2: 24ms');
  s6.syncStats({ fps: 60, frame: 360, rollbacks: 2 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: 60 | Frame: 360 | Delay: 4f | Rollbacks: 2');
  s6.syncRoomMeta({ ...view, state: 'lobby' });
  s6.syncStats({ fps: 59, frame: 999, rollbacks: 9 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Frame: -- | Delay: 4f | Rollbacks: --');
  s6.syncRoomMeta(view);
  s6.syncStats({ fps: 60, frame: 400, rollbacks: 1 });
  s6.syncRoomMeta({ ...view, attemptId: 8 });
  assert.equal(n(PLAY_IDS.infoStats).textContent, 'FPS: -- | Frame: -- | Delay: 4f | Rollbacks: --');
  assert.deepEqual(buildInfoHudInput(view, 'spectator', 'spec-1').peers, [
    { slot: 0, rttMs: null },
    { slot: 1, rttMs: null },
  ]);

  s6.dispose();
  notices.dispose();
});
