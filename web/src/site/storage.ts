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

/** Each operation touches the browser store inside try/catch so a full store still supports reads and removals. */
export const createSafeStorage = (host: StorageHost): SafeStorage => {
  const memory = { localStorage: new Map<string, string>(), sessionStorage: new Map<string, string>() };
  const access = (store: StoreName): Storage | null => {
    try {
      return host[store];
    } catch {
      return null;
    }
  };
  return {
    keys: (store, prefix) => {
      const found = new Set<string>();
      for (const key of memory[store].keys()) {
        if (key.startsWith(prefix)) found.add(key);
      }
      const saved = access(store);
      if (saved) {
        try {
          for (let i = 0; i < saved.length; i++) {
            const key = saved.key(i);
            if (key?.startsWith(prefix)) found.add(key);
          }
        } catch {
          // Storage blocked or unavailable: return memory keys only.
        }
      }
      return [...found];
    },
    get: (store, key) => {
      if (memory[store].has(key)) return memory[store].get(key) ?? null;
      const saved = access(store);
      if (saved) {
        try {
          return saved.getItem(key);
        } catch {
          // Storage blocked or unavailable: fall through to null.
        }
      }
      return null;
    },
    set: (store, key, value) => {
      const saved = access(store);
      if (saved) {
        try {
          saved.setItem(key, value);
          memory[store].delete(key);
          return;
        } catch {
          // QuotaExceededError or blocked store: fall back to memory without crashing.
        }
      }
      memory[store].set(key, value);
    },
    remove: (store, key) => {
      memory[store].delete(key);
      const saved = access(store);
      if (saved) {
        try {
          saved.removeItem(key);
        } catch {
          // Storage blocked or unavailable: memory entry is already removed.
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
