import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';

export interface StallRecoveryOptions {
  readonly doc: Document;
  readonly onRetry: () => void;
  readonly onReturnToLobby: () => void;
}

export interface StallRecoveryHandle {
  show(detail: string): void;
  clear(): void;
  isVisible(): boolean;
  dispose(): void;
}

/** Binds `#v2-stall-banner` Retry / Return-to-Lobby controls for non-dead-end `stall-timeout` recovery (#570). */
export function bindStallRecoveryDom(opts: StallRecoveryOptions): StallRecoveryHandle {
  const { doc } = opts;
  const banner = doc.getElementById(PLAY_IDS.stallBanner);
  const detailEl = doc.getElementById(PLAY_IDS.stallDetail);
  const retryBtn = doc.getElementById(PLAY_IDS.stallRetryBtn);
  const lobbyBtn = doc.getElementById(PLAY_IDS.stallLobbyBtn);
  let visible = false;
  let disposed = false;

  const setVisible = (next: boolean): void => {
    visible = next;
    setShown(banner, next);
  };

  const onRetryClick = (): void => {
    if (disposed) return;
    setVisible(false);
    opts.onRetry();
  };
  const onLobbyClick = (): void => {
    if (disposed) return;
    setVisible(false);
    opts.onReturnToLobby();
  };

  retryBtn?.addEventListener('click', onRetryClick);
  lobbyBtn?.addEventListener('click', onLobbyClick);
  setVisible(false);

  return {
    show(detail: string): void {
      if (disposed) return;
      if (detailEl) detailEl.textContent = detail;
      setVisible(true);
    },
    clear(): void {
      setVisible(false);
    },
    isVisible: () => visible,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      retryBtn?.removeEventListener('click', onRetryClick);
      lobbyBtn?.removeEventListener('click', onLobbyClick);
      setVisible(false);
    },
  };
}
