import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import { mountPlayChromeRuntime } from '../../web/play/play-chrome-runtime.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { ShellEvent, ShellState } from '../../web/play/shell-machine.ts';
import type { VgpRuntimeSnapshot } from '../../web/play/vgp-runtime.ts';

const mkEl = (p0?: EventTarget, p1?: EventTarget) => {
  const cls = new Set<string>();
  const querySelector = (s: string) => (s.includes('"0"') ? (p0 ?? null) : s.includes('"1"') ? (p1 ?? null) : null);
  const remove = (...cs: string[]) => cs.forEach((x) => cls.delete(x));
  const toggle = (c: string, f?: boolean) => (f ? cls.add(c) : cls.delete(c), Boolean(f));
  return Object.assign(new EventTarget(), {
    hidden: false,
    disabled: false,
    textContent: '',
    cls,
    querySelector,
    classList: { remove, toggle },
  });
};

const seats = [{ slot: 0, pid: 'p0', name: null, connected: true, romReady: true }];
// SAFETY: RoomView test stub supplies only state, attemptId, roomId, and seats read by play-chrome-runtime.
const base = { roomId: 'R1', attemptId: 0, state: 'lobby', seats } satisfies object as RoomView;

test('play-chrome-runtime covers fullscreen VGP guard, banners, reload notice, ms-boot, logs', async () => {
  const [fsBtn, reload, p0, p1] = [mkEl(), mkEl(), mkEl(), mkEl()];
  const boot = mkEl(p0, p1);
  let [fsEl, fsCalls, exitCalls, vis]: [unknown, number, number, boolean] = [null, 0, 0, true];
  const rawDoc = new EventTarget();
  const emitFs = () => rawDoc.dispatchEvent(new Event('fullscreenchange'));
  const stage = Object.assign(mkEl(), {
    requestFullscreen: async () => void [(fsCalls += 1), (fsEl = stage), emitFs()],
  });
  const ids = new Map<string, EventTarget>([
    [PLAY_IDS.stage, stage],
    [PLAY_IDS.toolbarFullscreen, fsBtn],
    [PLAY_IDS.hostReloadNotice, reload],
    [PLAY_IDS.msBoot, boot],
  ]);
  Object.assign(rawDoc, {
    getElementById: (id: string) => ids.get(id) ?? null,
    exitFullscreen: async () => void [(exitCalls += 1), (fsEl = null), emitFs()],
  });
  Object.defineProperty(rawDoc, 'fullscreenElement', { get: () => fsEl });
  const [actions, toasts, recov, waits]: [ShellEvent[], string[], string[], string[]] = [[], [], [], []];
  let vgpSub: ((s: VgpRuntimeSnapshot) => void) | undefined;
  // SAFETY: minimal test doubles supply only fields read by mountPlayChromeRuntime.
  const doc = rawDoc satisfies object as Document;
  // SAFETY: stub supplies role read by syncResyncPhase.
  const role = { role: 'host' } satisfies Partial<ShellState> as ShellState;
  // SAFETY: snapshot stub supplies visible field read by syncFsBtn.
  const snap = (visible: boolean) => ({ visible }) satisfies Partial<VgpRuntimeSnapshot> as VgpRuntimeSnapshot;
  const rt = mountPlayChromeRuntime({
    doc,
    clipboard: { writeText: async () => {} },
    getLocalPid: () => 'p0',
    hasOwnRom: () => true,
    getShellBinder: () => ({ getState: () => role, dispatch: (a) => (actions.push(a), role) }),
    vgpRuntime: { getSnapshot: () => snap(vis), onChange: (fn) => ((vgpSub = fn), () => {}) },
    notices: {
      showToast: (m) => (toasts.push(m), true),
      setHostWait: (o, _, c) => waits.push(`${o}:${c}`),
      setReconnecting: () => {},
      showMatchRecovery: (p) => (recov.push(p), p),
    },
  });
  assert.equal(fsBtn.hidden && fsBtn.disabled, true);
  vgpSub?.(snap((vis = false)));
  assert.equal(!fsBtn.hidden && !fsBtn.disabled && fsBtn.textContent === 'Fullscreen', true);
  fsBtn.dispatchEvent(new Event('click'));
  await Promise.resolve();
  assert.deepEqual([fsCalls, fsBtn.textContent], [1, 'Exit Fullscreen']);
  vgpSub?.(snap((vis = true)));
  assert.deepEqual([exitCalls, fsBtn.hidden, fsBtn.disabled], [1, true, true]);
  rt.syncScreen('loading');
  assert.equal(p0.cls.has('is-ready') && p1.cls.has('is-open'), true);
  rt.syncRoomView({ ...base, state: 'playing', attemptId: 1 });
  rt.syncScreen('playing');
  assert.equal(boot.cls.has('collapsing'), true);
  rt.syncHostWait(true);
  rt.syncScreen('lobby');
  const hwBefore = actions.filter((a) => a.type === 'SET_BANNER' && a.key === 'hostWait' && a.open).length;
  rt.syncScreen('playing');
  assert.equal(actions.filter((a) => a.type === 'SET_BANNER' && a.key === 'hostWait' && a.open).length, hwBefore + 1);
  rt.syncReconnecting(true);
  rt.syncResyncPhase('unresolved');
  rt.syncRoomView({ ...base, state: 'lobby', attemptId: 0 });
  assert.equal(reload.hidden, false);
  rt.noteLocalEndMatch();
  rt.onDumpLogs('log');
  await new Promise((r) => setTimeout(r, 10));
  const recovOpen = actions.some((a) => a.type === 'SET_BANNER' && a.key === 'matchRecovery' && a.open);
  const ok = reload.hidden && toasts.includes('Logs copied!') && waits[0]?.startsWith('true:');
  assert.equal(ok && recov[0] === 'unresolved' && recovOpen, true);
  rt.dispose();
});
