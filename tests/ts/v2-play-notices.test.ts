import assert from 'node:assert/strict';
import test from 'node:test';
import { createNoticesBinder } from '../../web/play/notices-binder.ts';
import {
  formatInfoHud,
  formatMatchRecoveryMessage,
  INFO_TOAST_DEADLINE_MS,
  MAX_TOASTS,
  ToastQueueModel,
  WARN_TOAST_DEADLINE_MS,
} from '../../web/play/notices-model.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';

const waitMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class FakeEl extends EventTarget {
  id = '';
  className = '';
  hidden = false;
  href = '';
  type = '';
  textContent = '';
  parentElement: FakeEl | null = null;
  readonly children: FakeEl[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly classes = new Set<string>();
  toggle = (n: string, f = !this.classes.has(n)) => (f ? this.classes.add(n) : this.classes.delete(n), f);
  readonly classList = { toggle: this.toggle };
  appendChild(c: FakeEl): FakeEl {
    c.remove();
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  append(...nodes: FakeEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  replaceChildren(...nodes: FakeEl[]): void {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }
  remove(): void {
    const i = this.parentElement ? this.parentElement.children.indexOf(this) : -1;
    if (i >= 0) this.parentElement?.children.splice(i, 1);
    this.parentElement = null;
  }
  contains(other: FakeEl | null): boolean {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  setAttribute = (name: string, value: string): void => {
    this.attrs.set(name, value);
  };
  querySelector(sel: string): FakeEl | null {
    const role = sel.startsWith('[role="') ? sel.slice(7, -2) : null;
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    for (const c of this.children) {
      if ((role && c.attrs.get('role') === role) || (cls && c.className === cls)) return c;
      const hit = c.querySelector(sel);
      if (hit) return hit;
    }
    return null;
  }
}

class FakeNoticesDoc extends EventTarget {
  readonly body = new FakeEl();
  fullscreenElement: FakeEl | null = null;
  activeElement: FakeEl | null = null;
  readonly nodes = new Map<string, FakeEl>();
  getElementById = (id: string): FakeEl | null => this.nodes.get(id) ?? null;
  createElement = (): FakeEl => new FakeEl();
  onEvent = (t: string, fn: EventListener): void => this.addEventListener(t, fn);
  offEvent = (t: string, fn: EventListener): void => this.removeEventListener(t, fn);
  setFullscreen(el: FakeEl | null): void {
    this.fullscreenElement = el;
    this.dispatchEvent(new Event('fullscreenchange'));
  }
  asDocument(): Document {
    // SAFETY: Object.defineProperties exposes live getters and EventTarget listeners typed via satisfies+as Document.
    return Object.defineProperties(Object.create(null), {
      body: { value: this.body },
      fullscreenElement: { get: () => this.fullscreenElement },
      activeElement: { get: () => this.activeElement },
      getElementById: { value: this.getElementById },
      createElement: { value: this.createElement },
      addEventListener: { value: this.onEvent },
      removeEventListener: { value: this.offEvent },
    }) satisfies object as Document;
  }
}

function makeHarness() {
  const fakeDoc = new FakeNoticesDoc();
  for (const id of Object.values(PLAY_IDS)) fakeDoc.nodes.set(id, Object.assign(new FakeEl(), { id }));
  const n = (id: string): FakeEl => {
    const el = fakeDoc.nodes.get(id);
    if (!el) throw new Error(id);
    return el;
  };
  n(PLAY_IDS.hostWaitBanner).append(
    Object.assign(new FakeEl(), { attrs: new Map([['role', 'status']]) }),
    Object.assign(new FakeEl(), { attrs: new Map([['role', 'timer']]) }),
  );
  n(PLAY_IDS.errorMsg).appendChild(Object.assign(new FakeEl(), { className: 'error-card' }));
  n(PLAY_IDS.floatingNotices).appendChild(n(PLAY_IDS.toastContainer));
  for (const id of [
    PLAY_IDS.hostWaitBanner,
    PLAY_IDS.reconnectingBanner,
    PLAY_IDS.matchRecoveryBanner,
    PLAY_IDS.floatingNotices,
  ]) {
    n(PLAY_IDS.playNotices).appendChild(n(id));
  }
  for (const id of [PLAY_IDS.roomNotices, PLAY_IDS.playNotices, PLAY_IDS.noticeAnnouncer, PLAY_IDS.errorMsg]) {
    fakeDoc.body.appendChild(n(id));
  }
  return { fakeDoc, doc: fakeDoc.asDocument() };
}

test('ToastQueueModel enforces MAX_TOASTS=3, passive-first eviction, dedupe, and match isolation', () => {
  assert.deepEqual([MAX_TOASTS, INFO_TOAST_DEADLINE_MS, WARN_TOAST_DEADLINE_MS], [3, 4_000, 6_000]);
  const q = new ToastQueueModel();
  q.clearForMatchChange('m1');
  const seq: ReadonlyArray<readonly [string, 'info' | 'warn', string, string]> = [
    ['Info 1', 'info', 'k1', 'added'],
    ['Info 1', 'info', 'k1', 'unchanged'],
    ['Warn 1', 'warn', 'w1', 'added'],
    ['Info 2', 'info', 'k2', 'added'],
    ['Info 3', 'info', 'k3', 'added'],
  ];
  for (const [message, tone, key, exp] of seq) {
    assert.equal(q.enqueue({ message, tone, key, matchId: 'm1' }).action, exp);
  }
  assert.deepEqual(
    q.list().map((t) => t.key),
    ['w1', 'k2', 'k3'],
  );

  q.enqueue({ message: 'Global', tone: 'info', key: 'g', matchId: null });
  assert.equal(q.clearForMatchChange('m2').length, 2);
  assert.deepEqual(
    q.list().map((t) => t.key),
    ['g'],
  );

  q.clearAll();
  for (const [m, t, k] of [
    ['W1', 'warn', 'w1'],
    ['E2', 'error', 'e2'],
    ['W3', 'warn', 'w3'],
  ] as const) {
    q.enqueue({ message: m, tone: t, key: k });
  }
  assert.equal(q.enqueue({ message: 'Routine', tone: 'info', key: 'i4' }).action, 'ignored');
  assert.equal(q.enqueue({ message: 'Critical', tone: 'error', key: 'e4' }).action, 'added');
  assert.deepEqual(
    q.list().map((t) => t.key),
    ['e2', 'w3', 'e4'],
  );
});

test('formatMatchRecoveryMessage and formatInfoHud match prod copy and readout fields', () => {
  assert.match(formatMatchRecoveryMessage('recovering', true), /back in sync/i);
  assert.match(formatMatchRecoveryMessage('unresolved', true), /End Game/);
  assert.match(formatMatchRecoveryMessage('unresolved', false), /Ask the host/);
  assert.deepEqual(formatInfoHud(null), { header: '', stats: 'FPS: -- | Ping: --', peersLines: [] });
  assert.deepEqual(
    formatInfoHud({
      roomId: 'RM01',
      mode: 'rollback',
      delay: 2,
      fps: 60,
      frame: 1200,
      rollbacks: 4,
      peers: [
        { slot: 0, rttMs: 18 },
        { slot: 2, rttMs: null },
      ],
    }),
    {
      header: 'RM01 | Rollback',
      stats: 'FPS: 60 | Frame: 1200 | Delay: 2f | Rollbacks: 4',
      peersLines: ['P1: 18ms', 'P3: --'],
    },
  );
  assert.deepEqual(
    formatInfoHud({ roomId: 'RM01', mode: 'rollback', delay: 2, fps: null, frame: null, rollbacks: null, peers: [] }),
    { header: 'RM01 | Rollback', stats: 'FPS: -- | Frame: -- | Delay: 2f | Rollbacks: --', peersLines: [] },
  );
  const b = { roomId: 'R1', delay: 2, fps: 60, frame: 9, rollbacks: 1, pingMs: 14, playerCount: 2, peers: [] };
  const rb = formatInfoHud({ ...b, mode: 'rollback', predictions: 7, resyncCount: 2, inputType: 'Gamepad' });
  const cl = formatInfoHud({ ...b, mode: 'classic', inputType: 'Keyboard' });
  const stExtra = { codec: 'VP8', resolution: '640x480', bitrateMbps: 2.5, jitterMs: 4, lossPct: 0.4 };
  const st = formatInfoHud({ ...b, mode: 'streaming', ...stExtra, inputType: 'Touch' });
  assert.ok(rb.header === 'R1 | Rollback | Gamepad' && /Delay: 2f \(feels 0f\).*1\/7 \| Resyncs: 2/.test(rb.stats));
  assert.equal(cl.header, 'R1 | Classic | Keyboard');
  assert.equal(cl.stats, 'FPS: 60 | Ping: 14ms | Frame: 9 | Delay: 2f | Players: 2');
  assert.ok(st.header === 'R1 | Streaming | Touch' && /Codec: VP8 \| Res: 640x480 \| Players: 2/.test(st.stats));
  assert.deepEqual(st.peersLines, ['BW: 2.5Mbps', 'Jitter: 4ms', 'Loss: 0.4%']);
});

test('NoticesBinder docks, relocates fullscreen, formats banners/cards/HUD, and pauses/cancels timers', async () => {
  const { fakeDoc, doc } = makeHarness();
  const binder = createNoticesBinder({ doc, toastDurationMs: () => 25 });
  const stack = fakeDoc.nodes.get(PLAY_IDS.toastContainer);
  binder.placeNotices(true);
  assert.equal(stack?.parentElement, fakeDoc.nodes.get(PLAY_IDS.roomNotices));
  binder.placeNotices(false);
  assert.equal(stack?.parentElement, fakeDoc.nodes.get(PLAY_IDS.floatingNotices));

  const fsRoot = new FakeEl();
  fakeDoc.setFullscreen(fsRoot);
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.playNotices)?.parentElement, fsRoot);
  fakeDoc.setFullscreen(null);
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.playNotices)?.parentElement, fakeDoc.body);

  binder.setMatchId('match-1');
  binder.showMatchRecovery('recovering', false, 'match-1');
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.matchRecoveryBanner)?.hidden, false);
  binder.showMatchRecovery('resumed', false, 'match-1');
  assert.deepEqual([fakeDoc.nodes.get(PLAY_IDS.matchRecoveryBanner)?.hidden, stack?.children.length], [true, 1]);
  binder.setMatchId('match-2');
  assert.equal(stack?.children.length, 0);

  binder.setHostWait(true, 'Waiting', '01:30');
  binder.setReconnecting(true, 'Reconnecting...');
  assert.deepEqual(
    [fakeDoc.nodes.get(PLAY_IDS.hostWaitBanner)?.hidden, fakeDoc.nodes.get(PLAY_IDS.reconnectingBanner)?.hidden],
    [false, false],
  );
  binder.updateInfoHud({ roomId: 'RM01', mode: 'classic', delay: 3, fps: 59, frame: 42, rollbacks: 0, peers: [] });
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.infoHeader)?.textContent, 'RM01 | Classic');
  binder.showErrorCard('Socket dropped', '/join?room=RM01');
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.errorMsg)?.hidden, false);

  binder.showToast('Focus holds toast', 'info', 't1');
  const closeBtn = stack?.children[0]?.children[1];
  assert.ok(closeBtn);
  fakeDoc.activeElement = closeBtn;
  closeBtn.dispatchEvent(new Event('focus'));
  await waitMs(40);
  assert.equal(stack?.children.length, 1);
  fakeDoc.activeElement = null;
  closeBtn.dispatchEvent(new Event('blur'));
  await waitMs(40);
  assert.equal(stack?.children.length, 0);

  binder.showToast('Dispose cancels timer', 'info', 't2');
  const info = fakeDoc.nodes.get(PLAY_IDS.infoOverlay)!;
  info.dispatchEvent(new Event('click'));
  info.dispatchEvent(
    Object.defineProperty(new Event('click'), 'target', { value: fakeDoc.nodes.get(PLAY_IDS.dumpLogsBtn) }),
  );
  assert.equal(info.classes.has('expanded'), true);
  binder.dispose();
  info.dispatchEvent(new Event('click'));
  assert.deepEqual([stack?.children.length, info.classes.has('expanded')], [0, true]);
  await waitMs(40);
  assert.equal(fakeDoc.nodes.get(PLAY_IDS.noticeAnnouncer)?.textContent, '');
});

test('NoticesBinder preserves replaced toasts in queue and keeps recovery banner visible on same matchId', () => {
  const { fakeDoc, doc } = makeHarness();
  const binder = createNoticesBinder({ doc, toastDurationMs: () => 500 });
  const stack = fakeDoc.nodes.get(PLAY_IDS.toastContainer);
  const banner = fakeDoc.nodes.get(PLAY_IDS.matchRecoveryBanner);
  binder.setMatchId('m1');
  binder.showMatchRecovery('recovering', false, 'm1');
  binder.setMatchId('m1');
  assert.equal(banner?.hidden, false);

  binder.showToast('First', 'info', 'k1', 'm1');
  binder.showToast('Updated', 'warn', 'k1', 'm1');
  assert.equal(stack?.children.length, 1);
  binder.showToast('Two', 'info', 'k2', 'm1');
  binder.showToast('Three', 'info', 'k3', 'm1');
  binder.showToast('Four', 'info', 'k4', 'm1');
  assert.equal(stack?.children.length, MAX_TOASTS);
  binder.dismissToast('k1', 'm1');
  assert.equal(stack?.children.length, MAX_TOASTS - 1);
  binder.showToast('Stay', 'info', 'k5', 'm1');
  binder.showToast('Replaced', 'warn', 'k5', 'm1');
  binder.setMatchId('m2');
  assert.equal(stack?.children.length, 0);
  binder.dispose();
});
