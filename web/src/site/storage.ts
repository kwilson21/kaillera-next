/**
 * localStorage and sessionStorage that keep working when the browser blocks
 * them or exceeds quota. Moved from web/static/storage.js.
 *
 * Brave on a phone, and other privacy browsers, throw on any use of the
 * storage APIs. A blocked store (or a later QuotaExceededError/SecurityError)
 * falls back to a map in memory so callers never crash.
 */
import type { SafeStorage } from '../kn-state.ts';

export type StoreName = 'localStorage' | 'sessionStorage';

/** The part of `window` the helpers use. */
export type StorageHost = { readonly [store in StoreName]: Storage };

const PROBE_KEY = '__kn__';

/** Whether a store takes a write. Reading `host[store]` can itself throw. */
const usable = (host: StorageHost, store: StoreName): boolean => {
  try {
    host[store].setItem(PROBE_KEY, '1');
    host[store].removeItem(PROBE_KEY);
    return true;
  } catch {
    return false;
  }
};

/** Each store is probed once; any subsequent error also falls back safely to memory. */
export const createSafeStorage = (host: StorageHost): SafeStorage => {
  const memory = { localStorage: new Map<string, string>(), sessionStorage: new Map<string, string>() };
  const ok: Record<StoreName, boolean> = {
    localStorage: usable(host, 'localStorage'),
    sessionStorage: usable(host, 'sessionStorage'),
  };
  return {
    keys: (store, prefix) => {
      const found = new Set<string>();
      for (const key of memory[store].keys()) {
        if (key.startsWith(prefix)) found.add(key);
      }
      if (ok[store]) {
        try {
          const saved = host[store];
          for (let i = 0; i < saved.length; i++) {
            const key = saved.key(i);
            if (key?.startsWith(prefix)) found.add(key);
          }
        } catch {
          ok[store] = false;
        }
      }
      return [...found];
    },
    get: (store, key) => {
      if (memory[store].has(key)) return memory[store].get(key) ?? null;
      if (ok[store]) {
        try {
          return host[store].getItem(key);
        } catch {
          ok[store] = false;
        }
      }
      return null;
    },
    set: (store, key, value) => {
      if (ok[store]) {
        try {
          host[store].setItem(key, value);
          memory[store].delete(key);
          return;
        } catch {
          // QuotaExceededError or late block: fall back to memory without crashing.
          memory[store].set(key, value);
          return;
        }
      }
      memory[store].set(key, value);
    },
    remove: (store, key) => {
      memory[store].delete(key);
      if (ok[store]) {
        try {
          host[store].removeItem(key);
        } catch {
          ok[store] = false;
        }
      }
    },
  };
};

declare global {
  interface Window {
    KNStorage?: SafeStorage;
  }
}

/** Put the helpers on the page as `window.KNStorage`, where the plain scripts read them. */
export const installSafeStorage = (): void => {
  window.KNStorage = createSafeStorage(window);
};
