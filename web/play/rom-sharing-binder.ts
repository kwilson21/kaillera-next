import { PLAY_IDS } from './play-ids.ts';
import { pausedText, romProgress, type Receiver } from './rom-transfer.ts';
import { setShown } from './shell-binder.ts';

export interface RomSharingUiState {
  readonly isHost: boolean;
  readonly isSpectator: boolean;
  readonly hasMatchingRom: boolean;
  readonly hostHasRom: boolean;
  readonly sharingEnabled: boolean;
  readonly isStreaming?: boolean | undefined;
  readonly receiver: Receiver;
  readonly stalledForUser?: boolean | undefined;
  readonly statusOverride?: string | null | undefined;
}

export interface RomSharingBinderOptions {
  readonly doc: Document;
  readonly onSharingToggle?: ((enabled: boolean) => void) | undefined;
  readonly onAccept?: (() => void) | undefined;
  readonly onCancel?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
}

export interface RomSharingBinderHandle {
  render(state: RomSharingUiState): void;
  dispose(): void;
}

const PROGRESS_STEP_CLASSES: readonly string[] = Array.from({ length: 21 }, (_, idx) => `rom-progress-pct-${idx * 5}`);

function setProgressBarWidth(bar: HTMLElement | null, percent: number): void {
  if (!bar) return;
  const safePercent = Number.isFinite(percent) ? percent : 0;
  const clamped = Math.max(0, Math.min(100, Math.round(safePercent)));
  const stepClass = `rom-progress-pct-${Math.round(clamped / 5) * 5}`;
  if (bar.classList) {
    for (const cls of PROGRESS_STEP_CLASSES) {
      bar.classList.toggle(cls, cls === stepClass);
    }
  }
  bar.setAttribute?.('role', 'progressbar');
  bar.setAttribute?.('aria-valuemin', '0');
  bar.setAttribute?.('aria-valuemax', '100');
  bar.setAttribute?.('aria-valuenow', String(clamped));
}

const asInput = (el: HTMLElement | null): HTMLInputElement | null =>
  typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement ? el : null;

/**
 * Pure-ESM, strict-CSP DOM binder for Stage 7 in-room ROM sharing:
 * - Host toggle (`#opt-rom-sharing`, `#rom-sharing-disclaimer`)
 * - Guest accept prompt (`#rom-sharing-prompt`, `#rom-accept-btn`)
 * - Transfer progress/retry/cancel (`#rom-transfer-progress`, `#rom-progress-bar`, `#rom-progress-text`, `#rom-transfer-retry`, `#rom-transfer-cancel`)
 * Uses `setShown` exclusively for visibility and CSS classes for progress bar width (zero `.style.*`).
 */
export function bindRomSharingDom(opts: RomSharingBinderOptions): RomSharingBinderHandle {
  const { doc } = opts;
  const optSharing = asInput(doc.getElementById(PLAY_IDS.optRomSharing));
  const disclaimer = doc.getElementById(PLAY_IDS.romSharingDisclaimer);
  const promptEl = doc.getElementById(PLAY_IDS.romSharingPrompt);
  const acceptBtn = doc.getElementById(PLAY_IDS.romAcceptBtn);
  const progressBox = doc.getElementById(PLAY_IDS.romTransferProgress);
  const progressBar = doc.getElementById(PLAY_IDS.romProgressBar);
  const progressText = doc.getElementById(PLAY_IDS.romProgressText);
  const retryBtn = doc.getElementById(PLAY_IDS.romTransferRetry);
  const cancelBtn = doc.getElementById(PLAY_IDS.romTransferCancel);

  let disposed = false;
  const detach: Array<() => void> = [];
  const listen = (el: HTMLElement | null, type: string, handler: () => void): void => {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(type, handler);
    detach.push(() => el.removeEventListener(type, handler));
  };

  listen(optSharing, 'change', () => {
    if (!disposed && optSharing) opts.onSharingToggle?.(optSharing.checked);
  });
  listen(acceptBtn, 'click', () => {
    if (!disposed) opts.onAccept?.();
  });
  listen(cancelBtn, 'click', () => {
    if (!disposed) opts.onCancel?.();
  });
  listen(retryBtn, 'click', () => {
    if (!disposed) opts.onRetry?.();
  });

  const render = (state: RomSharingUiState): void => {
    if (disposed) return;
    const effectiveSharing = !state.isStreaming && state.sharingEnabled;
    if (optSharing) {
      optSharing.disabled = !state.isHost || !state.hostHasRom || Boolean(state.isStreaming);
      optSharing.checked = effectiveSharing;
    }
    setShown(disclaimer, state.isHost && effectiveSharing);

    const { phase, received, header } = state.receiver;
    const isGuestNeedingRom = !state.isHost && !state.isSpectator && !state.hasMatchingRom;
    const transferActive = phase === 'receiving' || phase === 'resuming' || phase === 'paused';

    setShown(promptEl, isGuestNeedingRom && effectiveSharing && phase === 'idle');
    setShown(progressBox, isGuestNeedingRom && transferActive);
    setShown(retryBtn, isGuestNeedingRom && phase === 'paused' && Boolean(state.stalledForUser));

    if (transferActive) {
      const total = header?.size ?? 0;
      const prog = romProgress(received, total);
      setProgressBarWidth(progressBar, phase === 'receiving' ? prog.percent : total > 0 ? prog.percent : 0);
      if (progressText) {
        if (state.statusOverride) {
          progressText.textContent = state.statusOverride;
        } else if (phase === 'paused') {
          progressText.textContent = pausedText(state.receiver, effectiveSharing);
        } else if (phase === 'resuming' && total === 0) {
          progressText.textContent = 'Waiting for ROM from host...';
        } else {
          progressText.textContent = prog.text;
        }
      }
    } else {
      setProgressBarWidth(progressBar, 0);
    }
  };

  return {
    render,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const off of detach.splice(0)) off();
    },
  };
}
