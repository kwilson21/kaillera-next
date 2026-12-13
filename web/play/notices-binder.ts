import {
  formatInfoHud,
  formatMatchRecoveryMessage,
  ToastQueueModel,
  type InfoHudInput,
  type MatchRecoveryPhase,
  type ToastTone,
} from './notices-model.ts';
import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';

export interface NoticesBinderOptions {
  readonly doc: Document;
  readonly toastDurationMs?: (tone: ToastTone) => number;
}

export interface NoticesBinderHandle {
  placeNotices(inLobby: boolean): void;
  placeNoticeLayer(): void;
  setMatchId(matchId: string | null): void;
  showMatchRecovery(phase: MatchRecoveryPhase, isHost: boolean, matchId: string | null): string;
  setHostWait(visible: boolean, statusText?: string, timerText?: string): void;
  setReconnecting(visible: boolean, message?: string): void;
  showToast(message: string, tone?: ToastTone, key?: string, matchId?: string | null): boolean;
  dismissToast(key: string, matchId?: string | null): void;
  clearNotices(): void;
  showErrorCard(message: string, joinUrl?: string | null): void;
  updateInfoHud(input: InfoHudInput | null): void;
  dispose(): void;
}

interface MountedToast {
  readonly element: HTMLElement;
  readonly message: string;
  readonly cancelTimer: () => void;
  readonly detach: () => void;
}

/** Binds `#play-notices` docking, fullscreen relocation, banners, `#toast-container`, `#error-msg`, and `#info-overlay` readouts. */
export function createNoticesBinder(opts: NoticesBinderOptions): NoticesBinderHandle {
  const { doc } = opts;
  const queue = new ToastQueueModel();
  const mounted = new Map<string, MountedToast>();
  let disposed = false;
  const getEl = (id: string): HTMLElement | null => doc.getElementById(id);

  const unmountToastEntry = (id: string): void => {
    const entry = mounted.get(id);
    if (!entry) return;
    mounted.delete(id);
    entry.cancelTimer();
    entry.detach();
    entry.element.remove();
    const announcer = getEl(PLAY_IDS.noticeAnnouncer);
    if (announcer?.textContent === entry.message) announcer.textContent = '';
  };
  const removeToastById = (id: string): void => {
    queue.removeById(id);
    unmountToastEntry(id);
  };
  const setText = (id: string, text: string): void => {
    const el = getEl(id);
    if (el) el.textContent = text;
  };
  const hideRecoveryBanner = (): void => {
    const banner = getEl(PLAY_IDS.matchRecoveryBanner);
    if (banner) setShown(banner, false);
  };

  const placeNotices = (inLobby: boolean): void => {
    const stack = getEl(PLAY_IDS.toastContainer);
    const dock = getEl(inLobby ? PLAY_IDS.roomNotices : PLAY_IDS.floatingNotices);
    if (stack && dock && stack.parentElement !== dock) dock.appendChild(stack);
  };

  const placeNoticeLayer = (): void => {
    const layer = getEl(PLAY_IDS.playNotices);
    const fs = doc.fullscreenElement;
    const root = fs && !fs.contains(doc.body) ? fs : doc.body;
    if (layer && root && layer.parentElement !== root) root.appendChild(layer);
  };

  const setMatchId = (nextMatchId: string | null): void => {
    if (nextMatchId === queue.getMatchId()) return;
    const evicted = queue.clearForMatchChange(nextMatchId);
    hideRecoveryBanner();
    for (const id of evicted) removeToastById(id);
  };

  const showToast = (
    message: string,
    tone: ToastTone = 'info',
    key?: string,
    matchId: string | null = null,
  ): boolean => {
    if (disposed) return false;
    const container = getEl(PLAY_IDS.toastContainer);
    if (!container) return false;
    const res = queue.enqueue({
      message,
      tone,
      key,
      matchId,
      isFocused: (id) => {
        const entry = mounted.get(id);
        return entry !== undefined && doc.activeElement !== null && entry.element.contains(doc.activeElement);
      },
    });
    for (const evictedId of res.evictedIds) {
      if (res.toast && evictedId === res.toast.id) unmountToastEntry(evictedId);
      else removeToastById(evictedId);
    }
    if (res.action === 'ignored' || res.action === 'unchanged' || !res.toast) return res.action === 'unchanged';

    const rec = res.toast;
    const el = Object.assign(doc.createElement('div'), { className: 'toast' });
    el.dataset.tone = rec.tone;
    const textEl = Object.assign(doc.createElement('span'), { className: 'toast-message', textContent: rec.message });
    const closeBtn = Object.assign(doc.createElement('button'), {
      className: 'toast-close',
      type: 'button',
      textContent: '×',
    });
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    el.append(textEl, closeBtn);

    let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
    const cancelTimer = (): void => {
      if (timerId !== null) {
        globalThis.clearTimeout(timerId);
        timerId = null;
      }
    };
    const durationMs = opts.toastDurationMs ? opts.toastDurationMs(rec.tone) : rec.deadlineMs;
    const startTimer = (): void => {
      if (disposed || mounted.get(rec.id) !== entry) return;
      cancelTimer();
      timerId = globalThis.setTimeout(() => {
        timerId = null;
        removeToastById(rec.id);
      }, durationMs);
    };
    const bindings: ReadonlyArray<readonly [string, (ev: Event) => void]> = [
      ['pointerdown', (ev) => ev.preventDefault()],
      ['click', () => removeToastById(rec.id)],
      ['focus', cancelTimer],
      ['blur', startTimer],
    ];
    for (const [ev, fn] of bindings) closeBtn.addEventListener(ev, fn);
    const entry: MountedToast = {
      element: el,
      message: rec.message,
      cancelTimer,
      detach: () => {
        for (const [ev, fn] of bindings) closeBtn.removeEventListener(ev, fn);
      },
    };
    mounted.set(rec.id, entry);
    container.appendChild(el);
    setText(PLAY_IDS.noticeAnnouncer, rec.message);
    startTimer();
    return true;
  };

  const clearNotices = (): void => {
    hideRecoveryBanner();
    for (const id of queue.clearAll()) removeToastById(id);
  };

  const onFullscreenChange = (): void => placeNoticeLayer();
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('fullscreenchange', onFullscreenChange);
  }
  const infoOverlayEl = getEl(PLAY_IDS.infoOverlay);
  const onInfoOverlayClick = (ev: Event): void => {
    if (disposed) return;
    const dumpBtn = getEl(PLAY_IDS.dumpLogsBtn);
    if (
      dumpBtn &&
      (ev.target === dumpBtn ||
        (typeof Node !== 'undefined' && ev.target instanceof Node && dumpBtn.contains?.(ev.target)))
    )
      return;
    infoOverlayEl?.classList?.toggle?.('expanded');
  };
  if (infoOverlayEl && typeof infoOverlayEl.addEventListener === 'function') {
    infoOverlayEl.addEventListener('click', onInfoOverlayClick);
  }

  return {
    placeNotices,
    placeNoticeLayer,
    setMatchId,
    showToast,
    dismissToast(key: string, matchId: string | null = null): void {
      const id = queue.dismiss(key, matchId);
      if (id !== null) removeToastById(id);
    },
    clearNotices,
    showMatchRecovery(phase: MatchRecoveryPhase, isHost: boolean, matchId: string | null): string {
      const message = formatMatchRecoveryMessage(phase, isHost);
      if (!matchId || matchId !== queue.getMatchId()) return message;
      const banner = getEl(PLAY_IDS.matchRecoveryBanner);
      if (phase === 'resumed') {
        if (banner) setShown(banner, false);
        showToast(message, 'success', 'match-recovery', matchId);
        return message;
      }
      const text = getEl(PLAY_IDS.matchRecoveryText);
      if (banner && text) {
        text.textContent = message;
        banner.dataset.phase = phase;
        setShown(banner, true);
      }
      return message;
    },
    setHostWait(visible: boolean, statusText?: string, timerText?: string): void {
      const banner = getEl(PLAY_IDS.hostWaitBanner);
      if (!banner) return;
      const statusEl = banner.querySelector('[role="status"]');
      if (statusEl && statusText !== undefined) statusEl.textContent = statusText;
      const timerEl = banner.querySelector('[role="timer"]');
      if (timerEl && timerText !== undefined) timerEl.textContent = timerText;
      setShown(banner, visible);
    },
    setReconnecting(visible: boolean, message?: string): void {
      const banner = getEl(PLAY_IDS.reconnectingBanner);
      if (message !== undefined) setText(PLAY_IDS.reconnectingText, message);
      if (banner) setShown(banner, visible);
    },
    showErrorCard(message: string, joinUrl: string | null = null): void {
      const errorRoot = getEl(PLAY_IDS.errorMsg);
      if (!errorRoot) return;
      setShown(errorRoot, true);
      const card = errorRoot.querySelector('.error-card');
      if (!card) return;
      const link = (href: string, label: string): HTMLElement =>
        Object.assign(doc.createElement('a'), { href, className: 'error-back', textContent: label });
      const children: HTMLElement[] = [
        Object.assign(doc.createElement('h3'), { textContent: 'Error' }),
        Object.assign(doc.createElement('p'), { textContent: message }),
      ];
      if (joinUrl) children.push(link(joinUrl, 'Join this room'));
      children.push(link('/', 'Back to Lobby'));
      card.replaceChildren(...children);
    },
    updateInfoHud(input: InfoHudInput | null): void {
      const view = formatInfoHud(input);
      setText(PLAY_IDS.infoHeader, view.header);
      setText(PLAY_IDS.infoStats, view.stats);
      setText(PLAY_IDS.infoPeers, view.peersLines.join(' | '));
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('fullscreenchange', onFullscreenChange);
      }
      if (infoOverlayEl && typeof infoOverlayEl.removeEventListener === 'function') {
        infoOverlayEl.removeEventListener('click', onInfoOverlayClick);
      }
      clearNotices();
    },
  };
}
