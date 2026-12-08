export const DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS = 2_000;

export interface ClipboardTarget {
  writeText(text: string): Promise<void>;
}

export interface CopyTextOptions {
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onCopied?: ((text: string) => void) | undefined;
  readonly onFallback?: ((text: string) => void) | undefined;
}

/**
 * Invokes `clipboard.writeText(text)` synchronously in the caller's activation frame (required by Safari),
 * bounds settlement to `timeoutMs` (`2_000` ms default), and invokes `onFallback` on timeout, rejection,
 * or missing Clipboard API.
 */
export function copyTextWithDeadline(text: string, opts: CopyTextOptions = {}): Promise<boolean> {
  const clipboard = opts.clipboard === undefined ? globalThis.navigator?.clipboard : opts.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    opts.onFallback?.(text);
    return Promise.resolve(false);
  }
  let writePromise: Promise<void>;
  try {
    writePromise = clipboard.writeText(text);
  } catch {
    opts.onFallback?.(text);
    return Promise.resolve(false);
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
      if (ok) opts.onCopied?.(text);
      else opts.onFallback?.(text);
      resolve(ok);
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
