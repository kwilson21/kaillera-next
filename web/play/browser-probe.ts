import { evaluateBrowserSupport, type BrowserCapabilities, type BrowserSupportVerdict } from './browser-support.ts';
import { copyTextWithDeadline, type ClipboardTarget } from './clipboard.ts';
import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import { startShellWait, type ShellWaitHandle } from './shell-waits.ts';

export interface BrowserProbeEnv {
  readonly RTCPeerConnection?: unknown;
  readonly WebAssembly?: unknown;
  readonly crossOriginIsolated?: unknown;
  readonly SharedArrayBuffer?: unknown;
  readonly OffscreenCanvas?:
    | (new (width: number, height: number) => { getContext(contextId: 'webgl2'): WebGL2RenderingContext | null })
    | undefined;
  readonly navigator?: { readonly clipboard?: { writeText(text: string): Promise<void> } | undefined } | undefined;
  readonly location?: { readonly href?: string | undefined } | undefined;
}

/** Probes runtime browser capabilities into a pure `BrowserCapabilities` record. */
export function probeBrowserCapabilities(env: BrowserProbeEnv = globalThis): BrowserCapabilities {
  let offscreenCanvasWebgl2 = false;
  if (typeof env.OffscreenCanvas === 'function') {
    try {
      const canvas = new env.OffscreenCanvas(1, 1);
      offscreenCanvasWebgl2 = canvas.getContext('webgl2') !== null;
    } catch {
      offscreenCanvasWebgl2 = false;
    }
  }
  return {
    rtcPeerConnection: typeof env.RTCPeerConnection === 'function',
    webAssembly: typeof env.WebAssembly === 'object' && env.WebAssembly !== null,
    crossOriginIsolated: Boolean(env.crossOriginIsolated),
    sharedArrayBuffer: typeof env.SharedArrayBuffer === 'function',
    offscreenCanvasWebgl2,
  };
}

export interface UnsupportedOverlayOptions {
  readonly doc: Document;
  readonly capabilities?: BrowserCapabilities | undefined;
  readonly shareUrl?: string | undefined;
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly onCopyLink?: ((url: string) => void) | undefined;
  readonly onWatchInstead?: (() => void) | undefined;
}

export interface UnsupportedOverlayHandle {
  readonly verdict: BrowserSupportVerdict;
  dispose(): void;
}

/** Evaluates browser support and binds `#unsupported-browser` visibility and actions via `setShown`. */
export function bindUnsupportedBrowserOverlay(opts: UnsupportedOverlayOptions): UnsupportedOverlayHandle {
  const { doc } = opts;
  const capabilities = opts.capabilities ?? probeBrowserCapabilities();
  const verdict = evaluateBrowserSupport(capabilities);

  const root = doc.getElementById(PLAY_IDS.unsupportedBrowser);
  const detail = doc.getElementById(PLAY_IDS.unsupportedDetail);
  const copyBtn = doc.getElementById(PLAY_IDS.unsupportedCopy);
  const watchBtn = doc.getElementById(PLAY_IDS.unsupportedWatch);

  if (detail) detail.textContent = verdict.detail;
  setShown(root, !verdict.supported);
  setShown(watchBtn, !verdict.supported && verdict.canWatchInstead && Boolean(opts.onWatchInstead));

  let disposed = false;
  let resetWait: ShellWaitHandle | null = null;
  const defaultCopyLabel = copyBtn?.textContent || 'Copy link';
  const showCopyFeedback = (label: string): void => {
    if (disposed || !copyBtn) return;
    resetWait?.cancel();
    copyBtn.textContent = label;
    resetWait = startShellWait('clipboard-copy', () => {
      resetWait = null;
      if (!disposed && copyBtn) copyBtn.textContent = defaultCopyLabel;
    });
  };

  const shareUrl = opts.shareUrl ?? globalThis.location?.href ?? '';
  const onCopy = (): void => {
    if (opts.onCopyLink) {
      opts.onCopyLink(shareUrl);
      return;
    }
    void copyTextWithDeadline(shareUrl, {
      doc,
      clipboard: opts.clipboard,
      onCopied: () => showCopyFeedback('Copied!'),
      onFallback: () => showCopyFeedback('Copy failed'),
    });
  };
  const onWatch = (): void => {
    opts.onWatchInstead?.();
  };

  copyBtn?.addEventListener('click', onCopy);
  watchBtn?.addEventListener('click', onWatch);

  return {
    verdict,
    dispose(): void {
      disposed = true;
      resetWait?.cancel();
      resetWait = null;
      copyBtn?.removeEventListener('click', onCopy);
      watchBtn?.removeEventListener('click', onWatch);
    },
  };
}
