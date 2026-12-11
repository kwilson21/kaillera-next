export interface SafeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function readStorageItem(storage: SafeStorageLike | null | undefined, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorageItem(storage: SafeStorageLike | null | undefined, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Storage blocked or quota exceeded.
  }
}

export function removeStorageItem(storage: SafeStorageLike | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Storage blocked.
  }
}

export function defaultStorage(): SafeStorageLike | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function setElementShown(
  el: { hidden: boolean | string; classList?: { toggle(c: string, f?: boolean): boolean } },
  shown: boolean,
): void {
  el.hidden = !shown;
  el.classList?.toggle('hidden', !shown);
}

export function toggleClass(el: Element, cls: string, force: boolean): void {
  if (typeof el.classList?.toggle === 'function') {
    el.classList.toggle(cls, force);
    return;
  }
  const parts = (el.className ?? '').split(/\s+/).filter(Boolean);
  const idx = parts.indexOf(cls);
  if (force && idx < 0) parts.push(cls);
  else if (!force && idx >= 0) parts.splice(idx, 1);
  el.className = parts.join(' ');
}

export function hasClass(el: Element | null, cls: string): boolean {
  if (!el) return false;
  if (typeof el.classList?.contains === 'function') return el.classList.contains(cls);
  return (el.className ?? '').split(/\s+/).includes(cls);
}

export async function fetchTextBounded(
  fetchImpl: typeof fetch | undefined,
  url: string,
  timeoutMs: number,
  controllers: Set<AbortController>,
  init?: RequestInit,
): Promise<{ readonly ok: boolean; readonly status: number; readonly text: string } | null> {
  if (!fetchImpl) return null;
  const controller = new AbortController();
  controllers.add(controller);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('site fetch aborted')), { once: true });
  });
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await Promise.race([fetchImpl(url, { ...init, signal: controller.signal }), aborted]);
    const text = await Promise.race([res.text(), aborted]);
    return { ok: res.ok, status: res.status, text };
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
    controllers.delete(controller);
  }
}

export function appendChildren(parent: { appendChild(c: Node): Node } | null | undefined, ...children: Node[]): void {
  if (!parent || typeof parent.appendChild !== 'function') return;
  for (const child of children) parent.appendChild(child);
}

export function makeEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
