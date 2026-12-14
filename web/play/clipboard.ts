export const DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS = 2_000;

export interface ClipboardTarget {
  writeText(text: string): Promise<void>;
}

export interface CopyTextOptions {
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly doc?: Document | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onCopied?: ((text: string) => void) | undefined;
  readonly onFallback?: ((text: string) => void) | undefined;
}

export interface ShareInviteEntry {
  readonly url: string;
  readonly label: string;
  readonly shareTitle: string;
}

export type ShareFn = (data: { readonly title?: string; readonly url?: string }) => Promise<void>;

export interface ShareOrCopyOptions extends CopyTextOptions {
  readonly share?: ShareFn | null | undefined;
  readonly canShare?: boolean | undefined;
  readonly onShareFailed?: ((errorName: string) => void) | undefined;
}

function tryExecCommandCopy(text: string, docArg?: Document | null): boolean {
  const doc = docArg === undefined ? globalThis.document : docArg;
  if (!doc || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return false;
  }
  const container = doc.body ?? doc.documentElement;
  if (!container || typeof container.appendChild !== 'function') {
    return false;
  }
  const area = doc.createElement('textarea');
  area.className = 'sr-copy-area';
  area.value = text;
  if (typeof area.setAttribute === 'function') {
    area.setAttribute('readonly', '');
  }
  try {
    container.appendChild(area);
    if (typeof area.focus === 'function') area.focus();
    if (typeof area.select === 'function') area.select();
    if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, text.length);
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (typeof area.remove === 'function') area.remove();
  }
}

/**
 * Invokes `clipboard.writeText(text)` synchronously in the caller's activation frame (required by Safari),
 * bounds settlement to `timeoutMs` (`2_000` ms default), tries a hidden-textarea `execCommand('copy')`
 * fallback when Clipboard API is unavailable/rejected/timed out, and invokes `onFallback` only if both fail.
 */
export function copyTextWithDeadline(text: string, opts: CopyTextOptions = {}): Promise<boolean> {
  const settleSyncFailure = (): Promise<boolean> => {
    if (tryExecCommandCopy(text, opts.doc)) {
      opts.onCopied?.(text);
      return Promise.resolve(true);
    }
    opts.onFallback?.(text);
    return Promise.resolve(false);
  };

  const clipboard = opts.clipboard === undefined ? globalThis.navigator?.clipboard : opts.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    return settleSyncFailure();
  }
  let writePromise: Promise<void>;
  try {
    writePromise = clipboard.writeText(text);
  } catch {
    return settleSyncFailure();
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS;
  let settled = false;
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
      const copied = ok || tryExecCommandCopy(text, opts.doc);
      if (copied) opts.onCopied?.(text);
      else opts.onFallback?.(text);
      resolve(copied);
    };
    timer = globalThis.setTimeout(() => {
      finish(false);
    }, timeoutMs);
    void Promise.resolve(writePromise).then(
      () => finish(true),
      () => finish(false),
    );
  });
}

function isMobileTouchDevice(): boolean {
  const nav = globalThis.navigator;
  if (nav && /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent ?? '')) return true;
  return globalThis.matchMedia?.('(pointer: coarse) and (hover: none)')?.matches === true;
}

function canUseNavigatorShare(title: string, url: string): boolean {
  const nav = globalThis.navigator;
  if (!nav || typeof nav.share !== 'function' || !isMobileTouchDevice()) return false;
  if (typeof nav.canShare === 'function') {
    try {
      return nav.canShare({ title, url });
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Opens the native OS share sheet on supported touch/mobile devices (or when `opts.share` is injected),
 * ignoring `AbortError` and `NotAllowedError`; otherwise falls back to `copyTextWithDeadline`.
 */
export async function shareOrCopyInvite(entry: ShareInviteEntry, opts: ShareOrCopyOptions = {}): Promise<boolean> {
  const nav = globalThis.navigator;
  const shareFn: ShareFn | null =
    opts.share !== undefined ? opts.share : typeof nav?.share === 'function' ? (data) => nav.share(data) : null;
  const shouldShare =
    shareFn !== null &&
    (opts.canShare !== undefined
      ? opts.canShare
      : opts.share !== undefined || canUseNavigatorShare(entry.shareTitle, entry.url));

  if (shouldShare) {
    try {
      await shareFn({ title: entry.shareTitle, url: entry.url });
      return true;
    } catch (err) {
      const name =
        err instanceof Error
          ? err.name
          : typeof err === 'object' && err !== null && 'name' in err && typeof err.name === 'string'
            ? err.name
            : '';
      if (name !== 'AbortError' && name !== 'NotAllowedError') {
        if (opts.onShareFailed) opts.onShareFailed(name || 'ShareError');
        else console.warn('Invite share failed:', err);
      }
      return false;
    }
  }
  return copyTextWithDeadline(entry.url, opts);
}

/** Reports clipboard confirmation or fallback URL to both status line and a visible `#toast-container` toast. */
export function reportCopyStatusToast(
  msg: string,
  setStatus: (text: string) => void,
  noticesBinder: { showToast(message: string, tone?: 'info' | 'warn', key?: string): boolean },
): void {
  setStatus(msg);
  const warn = msg.includes('Copy manually') || msg.includes('failed') || msg.startsWith('Copy ');
  noticesBinder.showToast(msg, warn ? 'warn' : 'info', 'clipboard');
}
