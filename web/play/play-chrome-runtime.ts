import { DISCONNECT_GRACE_S, MAX_PLAYERS } from '../../shared/constants.ts';
import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { NativePause } from '../../shared/roms/native-pause.ts';
import { copyTextWithDeadline, type ClipboardTarget } from './clipboard.ts';
import { mountContextualReset } from './contextual-reset-v2.ts';
import { mountPlayCustomSelects } from './custom-select.ts';
import { setShown } from './dom-visibility.ts';
import { mountLobbyTabs } from './lobby-tabs-binder.ts';
import type { NoticesBinderHandle } from './notices-binder.ts';
import type { MatchRecoveryPhase } from './notices-model.ts';
import { PLAY_IDS } from './play-ids.ts';
import type { ShellBinder } from './shell-binder.ts';
import type { PrimaryScreen } from './shell-machine.ts';
import type { VgpRuntimeHandle, VgpRuntimeSnapshot } from './vgp-runtime.ts';

export interface PlayChromeRuntimeOptions {
  readonly doc: Document;
  readonly notices: Pick<NoticesBinderHandle, 'showToast' | 'setHostWait' | 'setReconnecting' | 'showMatchRecovery'>;
  readonly getShellBinder: () => Pick<ShellBinder, 'getState' | 'dispatch'> | null;
  readonly vgpRuntime?: Pick<VgpRuntimeHandle, 'getSnapshot' | 'onChange'> | null | undefined;
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly getLocalPid?: (() => string) | undefined;
  readonly roomId?: string | undefined;
  readonly getLocalSlot?: (() => number | null) | undefined;
  readonly getRomHash?: (() => string | null) | undefined;
  readonly isPlaying?: (() => boolean) | undefined;
  readonly isRemapActive?: (() => boolean) | undefined;
  readonly onResetComboHold?: ((held: boolean) => void) | undefined;
  readonly hasOwnRom?: (() => boolean) | undefined;
  readonly isLeaving?: (() => boolean) | undefined;
  readonly onManualResync?: (() => boolean) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface PlayChromeRuntimeHandle {
  syncScreen(screen: PrimaryScreen): void;
  syncRoomView(view: RoomView): void;
  syncHostWait(waiting: boolean): void;
  syncReconnecting(reconnecting: boolean): void;
  syncResyncPhase(phase: MatchRecoveryPhase | null): void;
  syncNativePause(pause: NativePause | null): void;
  refreshContextualReset(): void;
  noteLocalEndMatch(): void;
  onDumpLogs(dumpText: string): void;
  dispose(): void;
}

const GUEST_RESYNC_COOLDOWN_MS = 5_000;
const fmtSec = (sec: number) =>
  `${Math.floor(Math.max(0, sec) / 60)}:${String(Math.floor(Math.max(0, sec)) % 60).padStart(2, '0')}`;

export function mountPlayChromeRuntime(opts: PlayChromeRuntimeOptions): PlayChromeRuntimeHandle {
  const { doc } = opts;
  const nowMs = opts.nowMs ?? (() => Date.now());
  const detach: Array<() => void> = [];
  let [disposed, prevAttempt, localEnd, hostWaiting] = [false, 0, false, false];
  let lastGuestResyncMs = Number.NEGATIVE_INFINITY;
  let lastScreen: PrimaryScreen = 'lobby';
  let lastView: RoomView | null = null;
  let hostWaitTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  let hostWaitStartMs: number | null = null;
  const listen = (t: EventTarget | null, ev: string, fn: () => void) =>
    void (t && (t.addEventListener(ev, fn), detach.push(() => t.removeEventListener(ev, fn))));

  const stage = doc.getElementById(PLAY_IDS.game) ?? doc.getElementById(PLAY_IDS.stage);
  const fsBtn = doc.getElementById(PLAY_IDS.toolbarFullscreen);
  const fsSupported = Boolean(stage && typeof stage.requestFullscreen === 'function');
  const syncFsBtn = (snap?: VgpRuntimeSnapshot): void => {
    const cur = snap ?? opts.vgpRuntime?.getSnapshot();
    if (cur?.visible === true && doc.fullscreenElement) void Promise.resolve(doc.exitFullscreen?.()).catch(() => {});
    if (!fsBtn) return;
    const allowed = fsSupported && (snap ?? opts.vgpRuntime?.getSnapshot())?.visible !== true;
    setShown(fsBtn, allowed);
    if ('disabled' in fsBtn) Reflect.set(fsBtn, 'disabled', !allowed);
    fsBtn.textContent = doc.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
  };
  listen(fsBtn, 'click', () => {
    if (disposed) return;
    opts.getShellBinder()?.dispatch({ type: 'CLOSE_OVERLAY' });
    if (opts.vgpRuntime?.getSnapshot().visible === true || !fsSupported) return;
    void Promise.resolve(doc.fullscreenElement ? doc.exitFullscreen?.() : stage?.requestFullscreen?.()).catch(() => {});
  });
  listen(doc.getElementById(PLAY_IDS.toolbarResync), 'click', () => {
    if (disposed) return;
    const sb = opts.getShellBinder();
    sb?.dispatch({ type: 'CLOSE_OVERLAY' });
    const role = sb?.getState().role;
    if (role === 'spectator') return;
    const resyncEl = doc.getElementById(PLAY_IDS.optResync);
    const resyncOff = resyncEl !== null && 'value' in resyncEl && resyncEl.value === 'off';
    if (role === 'host' && resyncOff) {
      opts.notices.showToast('Resync is turned off for this match', 'warn', 'resync');
      return;
    }
    if (role !== 'host') {
      const elapsed = nowMs() - lastGuestResyncMs;
      if (elapsed < GUEST_RESYNC_COOLDOWN_MS) {
        const waitSec = Math.ceil((GUEST_RESYNC_COOLDOWN_MS - elapsed) / 1000);
        opts.notices.showToast(`Please wait ${waitSec}s before requesting another resync`, 'warn', 'resync');
        return;
      }
    }
    if (opts.onManualResync?.()) {
      if (role !== 'host') {
        lastGuestResyncMs = nowMs();
        opts.notices.showToast('Resync requested…', 'info', 'resync');
      }
    }
  });
  listen(typeof doc.addEventListener === 'function' ? doc : null, 'fullscreenchange', () => !disposed && syncFsBtn());
  if (opts.vgpRuntime) detach.push(opts.vgpRuntime.onChange((snap) => !disposed && syncFsBtn(snap)));
  syncFsBtn();
  const lobbyTabs = mountLobbyTabs(doc);
  const customSelects = mountPlayCustomSelects(doc);
  detach.push(() => {
    customSelects.dispose();
    lobbyTabs.dispose();
  });
  const contextualReset = mountContextualReset({
    doc,
    isActive: () =>
      (opts.isPlaying ? opts.isPlaying() : lastScreen === 'playing') && !(opts.isRemapActive?.() ?? false),
    getLocalSlot: () => opts.getLocalSlot?.() ?? null,
    getRomSha256: () => opts.getRomHash?.() ?? lastView?.romSha256 ?? null,
    getMatchKey: () =>
      lastView ? `${lastView.roomId}-${lastView.attemptId}` : opts.roomId ? `${opts.roomId}-0` : null,
    onHoldChange: (held) => opts.onResetComboHold?.(held),
  });

  const clearHostWait = () =>
    void [
      hostWaitTimer !== null && globalThis.clearInterval(hostWaitTimer),
      ([hostWaitTimer, hostWaitStartMs] = [null, null]),
    ];
  const updateBootPorts = (screen: PrimaryScreen): void => {
    const svg = doc.getElementById(PLAY_IDS.msBoot);
    if (!svg) return;
    if (screen !== 'loading') return void svg.classList?.toggle?.('collapsing', screen === 'playing');
    svg.classList?.remove?.('collapsing');
    const localPid = opts.getLocalPid?.() ?? null;
    let [occupied, ready] = [0, 0];
    for (let slot = 0; slot < MAX_PLAYERS; slot += 1) {
      const fillEl = svg.querySelector?.(`.fill[data-slot="${slot}"]`);
      if (!fillEl) continue;
      const seat = lastView?.seats[slot];
      const present = lastView ? Boolean(seat?.pid) : slot === 0;
      const ownReady = Boolean(localPid && seat?.pid === localPid && opts.hasOwnRom?.());
      const isReady = present && (!lastView || Boolean(seat?.connected && (seat.romReady || ownReady)));
      if (present) occupied += 1;
      if (isReady) ready += 1;
      fillEl.classList?.toggle?.('is-open', !present);
      fillEl.classList?.toggle?.('is-ready', isReady);
    }
    svg.classList?.toggle?.('all-ready', occupied > 0 && ready === occupied);
  };
  const syncHostWait = (waiting: boolean): void => {
    if (disposed) return;
    hostWaiting = waiting;
    opts.getShellBinder()?.dispatch({ type: 'SET_BANNER', key: 'hostWait', open: waiting });
    if (!waiting) return void [clearHostWait(), opts.notices.setHostWait(false)];
    hostWaitStartMs ??= nowMs();
    const tick = (): void => {
      if (disposed || hostWaitStartMs === null) return;
      const left = DISCONNECT_GRACE_S - Math.floor((nowMs() - hostWaitStartMs) / 1000);
      opts.notices.setHostWait(true, undefined, fmtSec(left));
    };
    tick();
    if (hostWaitTimer === null) {
      hostWaitTimer = globalThis.setInterval(tick, 1_000);
      if (typeof hostWaitTimer === 'object' && hostWaitTimer && 'unref' in hostWaitTimer) hostWaitTimer.unref?.();
    }
  };
  const downloadLogs = (dumpText: string): void => {
    if (
      typeof Blob !== 'function' ||
      typeof URL?.createObjectURL !== 'function' ||
      typeof doc.createElement !== 'function'
    )
      return void opts.notices.showToast('Unable to export logs', 'warn', 'logs');
    const url = URL.createObjectURL(new Blob([dumpText], { type: 'text/plain;charset=utf-8' }));
    const link = doc.createElement('a');
    if ('href' in link && 'download' in link)
      void [([link.href, link.download] = [url, `kaillera-logs-${nowMs()}.txt`]), link.click?.()];
    URL.revokeObjectURL?.(url);
    opts.notices.showToast('Logs downloaded!', 'info', 'logs');
  };

  return {
    syncScreen(screen: PrimaryScreen): void {
      if (disposed) return;
      const prevScreen = lastScreen;
      if ((lastScreen = screen) !== 'playing') clearHostWait();
      else if (hostWaiting && prevScreen !== 'playing') syncHostWait(true);
      if (screen !== 'loading' && screen !== 'playing')
        doc.getElementById(PLAY_IDS.msBoot)?.classList?.remove?.('all-ready', 'collapsing');
      else updateBootPorts(screen);
      if (screen !== 'playing') contextualReset.updatePause(null);
      else contextualReset.refresh();
    },
    syncRoomView(view: RoomView): void {
      if (disposed) return;
      const attemptChanged = view.attemptId !== prevAttempt;
      lastView = view;
      const reloadEl = doc.getElementById(PLAY_IDS.hostReloadNotice);
      if (view.state === 'playing') {
        if (attemptChanged) lastGuestResyncMs = Number.NEGATIVE_INFINITY;
        void [([prevAttempt, localEnd] = [view.attemptId, false]), setShown(reloadEl, false)];
      } else if (view.state === 'lobby') {
        lastGuestResyncMs = Number.NEGATIVE_INFINITY;
        clearHostWait();
        if (prevAttempt > 0 && !localEnd && !opts.isLeaving?.()) {
          if (reloadEl) reloadEl.textContent = 'Match ended — you can start a rematch from this room.';
          setShown(reloadEl, true);
        } else if (localEnd) setShown(reloadEl, false);
        [prevAttempt, localEnd] = [0, false];
      }
      if (lastScreen === 'loading') updateBootPorts(lastScreen);
      if (view.state !== 'playing' || attemptChanged) contextualReset.updatePause(null);
      else contextualReset.refresh();
    },
    syncHostWait,
    syncReconnecting(reconnecting: boolean): void {
      if (disposed) return;
      opts.notices.setReconnecting(reconnecting, reconnecting ? 'Reconnecting to room…' : '');
      opts.getShellBinder()?.dispatch({ type: 'SET_BANNER', key: 'reconnecting', open: reconnecting });
    },
    syncResyncPhase(phase: MatchRecoveryPhase | null): void {
      if (disposed) return;
      const sb = opts.getShellBinder();
      if (phase === null) return void sb?.dispatch({ type: 'SET_BANNER', key: 'matchRecovery', open: false });
      opts.notices.showMatchRecovery(
        phase,
        sb?.getState().role === 'host',
        lastView ? `${lastView.roomId}-${lastView.attemptId}` : null,
      );
      sb?.dispatch({
        type: 'SET_BANNER',
        key: 'matchRecovery',
        open: phase === 'recovering' || phase === 'unresolved',
      });
    },
    syncNativePause(pause: NativePause | null): void {
      if (!disposed) contextualReset.updatePause(pause);
    },
    refreshContextualReset(): void {
      if (!disposed) contextualReset.refresh();
    },
    noteLocalEndMatch: () => void [(localEnd = true), setShown(doc.getElementById(PLAY_IDS.hostReloadNotice), false)],
    onDumpLogs: (dumpText: string): void =>
      void (
        !disposed &&
        copyTextWithDeadline(dumpText, {
          doc,
          clipboard: opts.clipboard,
          onCopied: () => opts.notices.showToast('Logs copied!', 'info', 'logs'),
          onFallback: () => downloadLogs(dumpText),
        })
      ),
    dispose: () =>
      void (
        !disposed &&
        ((disposed = true), contextualReset.dispose(), clearHostWait(), detach.splice(0).forEach((off) => off()))
      ),
  };
}
