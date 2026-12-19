/**
 * Registers the COI Service Worker fallback strictly when `crossOriginIsolated` is false
 * (e.g. GitHub Pages standby hosting). Complete no-op on Cloudflare Workers / Caddy where
 * native COOP/COEP headers are already sent.
 */

export const COI_RELOAD_STORAGE_KEY = 'kn-coi-reloaded';
export const COI_SW_URL = '/coi-sw.js';
export const COI_SW_META_NAME = 'kn-coi-sw';
export const COI_ACTIVATE_TIMEOUT_MS = 4_000;

export interface CoiWorkerLike {
  readonly state: string;
  addEventListener(type: 'statechange', listener: () => void): void;
  removeEventListener(type: 'statechange', listener: () => void): void;
}

export interface CoiRegistrationLike {
  readonly active: CoiWorkerLike | null;
  readonly installing: CoiWorkerLike | null;
  readonly waiting: CoiWorkerLike | null;
}

export interface CoiServiceWorkerContainerLike {
  readonly controller: CoiWorkerLike | null;
  register(scriptUrl: string, options?: { readonly scope?: string }): Promise<CoiRegistrationLike>;
  addEventListener(type: 'controllerchange', listener: () => void): void;
  removeEventListener(type: 'controllerchange', listener: () => void): void;
}

export interface CoiStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CoiGuardEnv {
  readonly crossOriginIsolated?: boolean | undefined;
  readonly isSecureContext?: boolean | undefined;
  readonly serviceWorker?: CoiServiceWorkerContainerLike | null | undefined;
  readonly sessionStorage?: CoiStorageLike | null | undefined;
  readonly reload?: (() => void) | undefined;
  readonly swUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

function defaultEnv(): CoiGuardEnv {
  let storage: CoiStorageLike | null = null;
  try {
    storage = globalThis.sessionStorage ?? null;
  } catch {
    storage = null;
  }
  const metaSwUrl =
    typeof document !== 'undefined'
      ? (document.querySelector?.(`meta[name="${COI_SW_META_NAME}"]`)?.getAttribute('content')?.trim() ?? '')
      : '';
  return {
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    isSecureContext: Boolean(globalThis.isSecureContext),
    serviceWorker: metaSwUrl ? (globalThis.navigator?.serviceWorker ?? null) : null,
    sessionStorage: storage,
    reload: () => globalThis.location?.reload(),
    swUrl: metaSwUrl || COI_SW_URL,
    timeoutMs: COI_ACTIVATE_TIMEOUT_MS,
  };
}

function safeGet(storage: CoiStorageLike | null | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(storage: CoiStorageLike | null | undefined, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore quota / privacy mode storage errors.
  }
}

function safeRemove(storage: CoiStorageLike | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}

function waitForActivation(
  sw: CoiServiceWorkerContainerLike,
  reg: CoiRegistrationLike,
  timeoutMs: number,
): Promise<boolean> {
  if (sw.controller || reg.active) return Promise.resolve(true);
  const candidate = reg.installing ?? reg.waiting;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      sw.removeEventListener('controllerchange', onController);
      candidate?.removeEventListener('statechange', onState);
      resolve(ready);
    };
    const onController = (): void => finish(true);
    const onState = (): void => {
      if (candidate?.state === 'activated' || sw.controller) finish(true);
      else if (candidate?.state === 'redundant') finish(false);
    };
    const timer = globalThis.setTimeout(() => finish(Boolean(sw.controller || reg.active)), timeoutMs);
    sw.addEventListener('controllerchange', onController);
    candidate?.addEventListener('statechange', onState);
  });
}

export async function ensureCrossOriginIsolation(env?: CoiGuardEnv): Promise<boolean> {
  const cfg = env ?? defaultEnv();
  if (cfg.crossOriginIsolated) {
    safeRemove(cfg.sessionStorage, COI_RELOAD_STORAGE_KEY);
    return false;
  }
  if (!cfg.isSecureContext || !cfg.serviceWorker) return false;
  if (safeGet(cfg.sessionStorage, COI_RELOAD_STORAGE_KEY) === '1') return false;
  const swUrl = cfg.swUrl ?? COI_SW_URL;
  const timeoutMs = cfg.timeoutMs ?? COI_ACTIVATE_TIMEOUT_MS;
  try {
    const reg = await cfg.serviceWorker.register(swUrl, { scope: '/' });
    const ready = await waitForActivation(cfg.serviceWorker, reg, timeoutMs);
    if (!ready) return false;
    safeSet(cfg.sessionStorage, COI_RELOAD_STORAGE_KEY, '1');
    if (safeGet(cfg.sessionStorage, COI_RELOAD_STORAGE_KEY) !== '1') return false;
    cfg.reload?.();
    return true;
  } catch {
    return false;
  }
}

export async function bootIsolatedPage(mount: () => void | Promise<unknown>, env?: CoiGuardEnv): Promise<void> {
  if (await ensureCrossOriginIsolation(env)) return;
  await mount();
}
