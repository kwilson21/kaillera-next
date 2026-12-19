/**
 * CSP-clean version guard: polls `/api/version` every 60s and on tab visibility/focus,
 * logs `VERSION-MISMATCH`, defers during active matches, and reloads when idle.
 */
import { parseVersionJson, type VersionInfo } from './site-model.ts';

export const POLL_INTERVAL_MS = 60_000;
export const RELOAD_DELAY_MS = 200;
export const DEFAULT_VERSION_GUARD_FETCH_TIMEOUT_MS = 5_000;
const VERSION_ENDPOINT = '/api/version';
const LOG_PREFIX = '[version-guard]';
const UNSTAMPED_VERSION_PLACEHOLDER = '__KN_ASSET_VERSION__';
const UNSTAMPED_COMMIT_PLACEHOLDER = '__KN_ASSET_COMMIT__';

export type GuardAction = 'nothing' | 'reload' | 'waiting-for-idle' | 'reload-on-idle';

export interface MismatchReport {
  readonly page_version: string;
  readonly server_version: string;
  readonly action: GuardAction;
}

/** Decides what action to take given page vs server versions, last logged version, and idle state. */
export function guardAction(
  pageVersion: string,
  serverVersion: string,
  lastLoggedVersion: string,
  safe: boolean,
  reloadScheduled: boolean,
): GuardAction {
  if (serverVersion === '' || serverVersion === pageVersion) return 'nothing';
  if (serverVersion !== lastLoggedVersion) return safe ? 'reload' : 'waiting-for-idle';
  return safe && !reloadScheduled ? 'reload-on-idle' : 'nothing';
}

export function mismatchLine(pageVersion: string, serverVersion: string, action: GuardAction): string {
  return `VERSION-MISMATCH page=${pageVersion} server=${serverVersion} action=${action}`;
}

export interface VersionGuardDoc {
  readonly hidden?: boolean;
  readonly querySelector?: (selector: string) => { readonly getAttribute: (name: string) => string | null } | null;
  readonly addEventListener?: (type: string, listener: () => void) => void;
  readonly removeEventListener?: (type: string, listener: () => void) => void;
}

export interface VersionGuardLocation {
  href: string;
  readonly reload?: (() => void) | undefined;
}

export interface VersionGuardEventTarget {
  readonly addEventListener: (type: string, listener: () => void) => void;
  readonly removeEventListener: (type: string, listener: () => void) => void;
}

export interface VersionGuardOptions {
  readonly doc: VersionGuardDoc;
  readonly location?: VersionGuardLocation | undefined;
  readonly eventTarget?: VersionGuardEventTarget | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly fetchTimeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly reloadDelayMs?: number | undefined;
  readonly isMatchActive?: (() => boolean) | undefined;
  readonly onMismatch?: ((report: MismatchReport, line: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

export interface VersionGuardHandle {
  checkNow(): Promise<GuardAction>;
  dispose(): void;
}

function safeIsMatchActive(fn: (() => boolean) | undefined): boolean {
  if (!fn) return false;
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

/** Starts the version guard when `<meta name="kn-asset-version">` is present on the page. */
export function startVersionGuard(opts: VersionGuardOptions): VersionGuardHandle {
  const { doc } = opts;
  const pageVersion = doc.querySelector?.('meta[name="kn-asset-version"]')?.getAttribute('content')?.trim() ?? '';
  if (!pageVersion || pageVersion === UNSTAMPED_VERSION_PLACEHOLDER) {
    return {
      async checkNow() {
        return 'nothing';
      },
      dispose() {},
    };
  }
  const rawCommit = doc.querySelector?.('meta[name="kn-asset-commit"]')?.getAttribute('content')?.trim() ?? '';
  const pageCommit = rawCommit && rawCommit !== UNSTAMPED_COMMIT_PLACEHOLDER ? rawCommit : '';

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_VERSION_GUARD_FETCH_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;
  const reloadDelayMs = opts.reloadDelayMs ?? RELOAD_DELAY_MS;
  const warn = opts.warn ?? ((msg: string) => console.warn(msg));
  const loc = opts.location ?? (typeof globalThis.location !== 'undefined' ? globalThis.location : undefined);
  const defaultTarget = typeof globalThis.addEventListener === 'function' ? globalThis : null;
  const eventTarget = opts.eventTarget === undefined ? defaultTarget : opts.eventTarget;

  let disposed = false;
  let reloadScheduled = false;
  let lastLoggedVersion = '';
  let reloadTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const controllers = new Set<AbortController>();

  const triggerReload = (): void => {
    if (!loc) return;
    const navigateHere = (): void => {
      const href = loc.href;
      loc.href = href;
    };
    try {
      if (typeof loc.reload === 'function') loc.reload();
      else navigateHere();
    } catch {
      navigateHere();
    }
  };

  const scheduleReload = (): void => {
    if (reloadScheduled || disposed) return;
    reloadScheduled = true;
    reloadTimer = globalThis.setTimeout(() => {
      reloadTimer = null;
      if (disposed) return;
      if (safeIsMatchActive(opts.isMatchActive)) {
        reloadScheduled = false;
        return;
      }
      triggerReload();
    }, reloadDelayMs);
  };

  const fetchServerVersionInfo = async (): Promise<VersionInfo | null> => {
    if (!fetchImpl) return null;
    const controller = new AbortController();
    controllers.add(controller);
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('version-guard fetch aborted')), {
        once: true,
      });
    });
    const timer = globalThis.setTimeout(() => controller.abort(), fetchTimeoutMs);
    try {
      const res = await Promise.race([
        fetchImpl(VERSION_ENDPOINT, { cache: 'no-store', credentials: 'same-origin', signal: controller.signal }),
        aborted,
      ]);
      if (!res.ok) return null;
      const pageOrigin =
        loc && 'origin' in loc && typeof loc.origin === 'string' ? loc.origin : (globalThis.location?.origin ?? '');
      if (pageOrigin && res.url) {
        try {
          if (new URL(res.url).origin !== pageOrigin) return null;
        } catch {
          return null;
        }
      }
      const raw = await Promise.race([res.text(), aborted]);
      return parseVersionJson(raw);
    } catch {
      return null;
    } finally {
      globalThis.clearTimeout(timer);
      controllers.delete(controller);
    }
  };

  const checkNow = async (): Promise<GuardAction> => {
    if (disposed) return 'nothing';
    const serverInfo = await fetchServerVersionInfo();
    if (disposed || !serverInfo) return 'nothing';
    const serverCommit = serverInfo.commit?.trim() ?? '';
    const compareWithCommit = pageCommit !== '' && serverCommit !== '';
    const effectivePage = compareWithCommit ? `${pageVersion}+${pageCommit}` : pageVersion;
    const effectiveServer = compareWithCommit ? `${serverInfo.version}+${serverCommit}` : serverInfo.version;
    if (effectiveServer === '' || effectiveServer === effectivePage) return 'nothing';
    const action = guardAction(
      effectivePage,
      effectiveServer,
      lastLoggedVersion,
      !safeIsMatchActive(opts.isMatchActive),
      reloadScheduled,
    );
    if (action === 'nothing') return 'nothing';
    if (action !== 'reload-on-idle') lastLoggedVersion = effectiveServer;
    const line = mismatchLine(effectivePage, effectiveServer, action);
    warn(`${LOG_PREFIX} ${line}`);
    try {
      opts.onMismatch?.({ page_version: effectivePage, server_version: effectiveServer, action }, line);
    } catch {
      // Reporting errors must never stop reload recovery.
    }
    if (action !== 'waiting-for-idle') scheduleReload();
    return action;
  };

  const onVisibilityChange = (): void => {
    if (!doc.hidden) void checkNow();
  };
  const onFocus = (): void => {
    void checkNow();
  };

  void checkNow();
  const pollTimer = globalThis.setInterval(() => void checkNow(), pollIntervalMs);
  doc.addEventListener?.('visibilitychange', onVisibilityChange);
  eventTarget?.addEventListener('focus', onFocus);

  return {
    checkNow,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      globalThis.clearInterval(pollTimer);
      if (reloadTimer !== null) {
        globalThis.clearTimeout(reloadTimer);
        reloadTimer = null;
      }
      for (const c of controllers) c.abort();
      controllers.clear();
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
      eventTarget?.removeEventListener('focus', onFocus);
    },
  };
}
