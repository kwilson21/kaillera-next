import {
  buildPlayUrl,
  parseCreatedRoomResponse,
  REQUEST_DEADLINE_MS,
  type JsonValue,
  type SfuChoice,
} from './landing-model.ts';

export type { JsonValue };

export const IDS: readonly string[] = (
  'name hdr-mark marks host-timeout-notice host-returns board board-live board-week ' +
  'st-live featured rooms st-empty empty-week st-error st-loading ' +
  'create-btn code-box room-code join-btn watch-btn code-link how-media shots'
).split(' ');

export interface LandingEvent {
  readonly key?: string;
  readonly persisted?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly target?: LandingEl | null;
  preventDefault?(): void;
}

export interface LandingEl {
  hidden: boolean;
  textContent: string | null;
  className: string;
  readonly classList: {
    add(...tokens: string[]): void;
    remove(...tokens: string[]): void;
    toggle(token: string, force?: boolean): boolean;
  };
  value?: string | undefined;
  checked?: boolean | undefined;
  disabled?: boolean | undefined;
  type?: string | undefined;
  placeholder?: string | undefined;
  maxLength?: number | undefined;
  autocomplete?: string | undefined;
  readonly childElementCount: number;
  readonly children: ArrayLike<LandingEl>;
  readonly content?: { querySelector(selector: string): LandingEl | null } | undefined;
  readonly isConnected: boolean;
  readonly parentNode: { readonly children: ArrayLike<LandingEl> } | null;
  readonly offsetWidth?: number | undefined;
  addEventListener(type: string, listener: (ev: LandingEvent) => void, options?: { passive?: boolean }): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  append(...nodes: (LandingEl | string)[]): void;
  replaceChildren(...nodes: (LandingEl | string)[]): void;
  insertBefore(node: LandingEl, child: LandingEl | null): void;
  remove(): void;
  focus?(opts?: { preventScroll?: boolean }): void;
  click?(): void;
  contains(node: LandingEl | null): boolean;
  closest(selector: string): LandingEl | null;
  querySelector(selector: string): LandingEl | null;
  querySelectorAll(selector: string): ArrayLike<LandingEl>;
  cloneNode(deep?: boolean): LandingEl;
  getBoundingClientRect(): { readonly left: number; readonly top: number; readonly width: number };
  pauseAnimations?(): void;
  setCurrentTime?(seconds: number): void;
  showModal?(): void;
  close?(): void;
}

export interface LandingDocument {
  readonly hidden?: boolean | undefined;
  readonly body: LandingEl | null;
  readonly activeElement: LandingEl | null;
  getElementById(id: string): LandingEl | null;
  createElement(tag: string): LandingEl;
  querySelector(selector: string): LandingEl | null;
  querySelectorAll(selector: string): ArrayLike<LandingEl>;
  addEventListener(type: string, listener: (ev: LandingEvent) => void): void;
  removeEventListener(type: string, listener: (ev: LandingEvent) => void): void;
}

export interface LandingResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<JsonValue>;
}

export type LandingFetch = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    cache?: RequestCache;
    signal?: AbortSignal;
  },
) => Promise<LandingResponse>;

export interface LandingTarget {
  addEventListener(
    type: string,
    listener: (ev: { readonly persisted?: boolean; readonly key?: string | null }) => void,
    options?: { passive?: boolean },
  ): void;
  removeEventListener(
    type: string,
    listener: (ev: { readonly persisted?: boolean; readonly key?: string | null }) => void,
  ): void;
}

export interface SafeStore {
  keys(store: 'localStorage' | 'sessionStorage', prefix: string): string[];
  get(store: 'localStorage' | 'sessionStorage', key: string): string | null;
  set(store: 'localStorage' | 'sessionStorage', key: string, value: string): void;
  remove(store: 'localStorage' | 'sessionStorage', key: string): void;
}

export interface LandingOptions {
  readonly fetchImpl?: LandingFetch;
  readonly apiOrigin?: string | undefined;
  readonly location?: { readonly origin: string; readonly search: string; readonly href: string };
  readonly navigate?: (url: string) => void;
  readonly storage?: SafeStore;
  readonly deadlineMs?: number;
  readonly pollMs?: number;
  readonly pollHiddenMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly reducedMotion?: boolean;
  readonly pageTarget?: LandingTarget | null;
}

export interface LandingHandle {
  refresh(fresh?: boolean): Promise<void>;
  dispose(): void;
}

export interface JsonAnswer {
  readonly ok: boolean;
  readonly status: number;
  readonly body: JsonValue;
}

export async function fetchJson(
  fetchImpl: LandingFetch,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; cache?: RequestCache },
  deadlineMs: number,
  outer: AbortSignal,
): Promise<JsonAnswer> {
  const ctrl = new AbortController();
  const abort = (): void => ctrl.abort();
  if (outer.aborted) abort();
  outer.addEventListener('abort', abort);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener('abort', () => reject(new Error('request aborted')));
    timer = setTimeout(abort, deadlineMs);
  });
  const work = (async (): Promise<JsonAnswer> => {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    const body = await res.json().catch((): JsonValue => null);
    return { ok: res.ok, status: res.status, body };
  })();
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', abort);
  }
}

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

export interface CreateRoomOptions {
  readonly password?: string | undefined;
  readonly listed?: boolean | undefined;
}

const DEFAULT_CREATE_ROOM_OPTIONS = { listed: true } as const;

export async function createRoom(
  fetchImpl: LandingFetch,
  api: string,
  sfu: SfuChoice | null,
  deadlineMs: number,
  signal: AbortSignal,
  options: CreateRoomOptions = {},
  storage?: SafeStore | null,
): Promise<string> {
  const password = options.password && options.password.length > 0 ? options.password : undefined;
  const listed = password !== undefined ? false : (options.listed ?? DEFAULT_CREATE_ROOM_OPTIONS.listed);
  const captureAllowed = listed;
  const basePayload =
    password !== undefined
      ? { roomName: 'Open room', mode: 'rollback', listed: false, password, captureAllowed: false }
      : { roomName: 'Open room', mode: 'rollback', listed, hasPassword: false, captureAllowed };
  const payload = sfu !== null ? { ...basePayload, sfuProvider: sfu } : basePayload;
  const answer = await fetchJson(
    fetchImpl,
    `${api}/api/v2/rooms`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload) },
    deadlineMs,
    signal,
  );
  const roomId = answer.ok ? parseCreatedRoomResponse(answer.body) : null;
  if (roomId === null) throw new Error('room not created');
  if (password !== undefined) storage?.set('sessionStorage', `kn-room-pw:${roomId}`, password);
  return buildPlayUrl(roomId, { role: 'host', sfu, api });
}

export function createSafeStorage(
  host: { readonly localStorage?: Storage; readonly sessionStorage?: Storage } = globalThis,
): SafeStore {
  const memory = { localStorage: new Map<string, string>(), sessionStorage: new Map<string, string>() };
  const access = (store: 'localStorage' | 'sessionStorage'): Storage | null => {
    try {
      return host[store] ?? null;
    } catch {
      return null;
    }
  };
  return {
    keys(store, prefix) {
      const found = new Set<string>();
      for (const k of memory[store].keys()) if (k.startsWith(prefix)) found.add(k);
      const saved = access(store);
      if (saved) {
        try {
          for (let i = 0; i < saved.length; i++) {
            const k = saved.key(i);
            if (k?.startsWith(prefix)) found.add(k);
          }
        } catch {
          // Storage blocked: fall back to memory keys only.
        }
      }
      return [...found];
    },
    get(store, key) {
      if (memory[store].has(key)) return memory[store].get(key) ?? null;
      const saved = access(store);
      if (!saved) return null;
      try {
        return saved.getItem(key);
      } catch {
        return null;
      }
    },
    set(store, key, value) {
      const saved = access(store);
      if (saved) {
        try {
          saved.setItem(key, value);
          memory[store].delete(key);
          return;
        } catch {
          // Quota or blocked store.
        }
      }
      memory[store].set(key, value);
    },
    remove(store, key) {
      memory[store].delete(key);
      const saved = access(store);
      if (!saved) return;
      try {
        saved.removeItem(key);
      } catch {
        // Storage blocked.
      }
    },
  };
}

export function buildHelloD00dOverlay(doc: LandingDocument): LandingEl {
  const overlay = doc.createElement('div');
  overlay.className = 'hellod00d-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', 'HELLOD00D');
  const hero = doc.createElement('div');
  hero.className = 'hellod00d-hero';
  hero.textContent = 'HELLOD00D';
  overlay.append(hero);
  for (const text of [
    'Server Connection Response — port: 27888',
    'Kaillera (2001) by Christophe Thibault',
    'kaillera-next — continuing the legacy · v0.9 forever',
  ]) {
    const row = doc.createElement('div');
    row.textContent = text;
    overlay.append(row);
  }
  return overlay;
}

export function wrapBrowserDocument(doc: Document): LandingDocument {
  const elToDom = new WeakMap<LandingEl, Element>();
  const domToEl = new WeakMap<Element, LandingEl>();
  const unwrap = (node: LandingEl | string): Element | string =>
    typeof node === 'string' ? node : (elToDom.get(node) ?? doc.createElement('span'));
  const wrap = (el: Element): LandingEl => {
    const cached = domToEl.get(el);
    if (cached) return cached;
    const w: LandingEl = {
      get hidden() {
        return el instanceof HTMLElement ? Boolean(el.hidden) : false;
      },
      set hidden(v: boolean) {
        if (el instanceof HTMLElement) el.hidden = v;
      },
      get textContent() {
        return el.textContent;
      },
      set textContent(v: string | null) {
        el.textContent = v;
      },
      get className() {
        return typeof el.className === 'string' ? el.className : (el.getAttribute('class') ?? '');
      },
      set className(v: string) {
        if (el instanceof SVGElement) el.setAttribute('class', v);
        else el.className = v;
      },
      classList: el.classList,
      get value() {
        return el instanceof HTMLInputElement ? el.value : undefined;
      },
      set value(v: string | undefined) {
        if (el instanceof HTMLInputElement && v !== undefined) el.value = v;
      },
      get checked() {
        return el instanceof HTMLInputElement ? el.checked : undefined;
      },
      set checked(v: boolean | undefined) {
        if (el instanceof HTMLInputElement && v !== undefined) el.checked = v;
      },
      get disabled() {
        return el instanceof HTMLButtonElement || el instanceof HTMLInputElement ? el.disabled : undefined;
      },
      set disabled(v: boolean | undefined) {
        if ((el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && v !== undefined) el.disabled = v;
      },
      set type(v: string | undefined) {
        if ((el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && v !== undefined) el.type = v;
      },
      set placeholder(v: string | undefined) {
        if (el instanceof HTMLInputElement && v !== undefined) el.placeholder = v;
      },
      set maxLength(v: number | undefined) {
        if (el instanceof HTMLInputElement && v !== undefined) el.maxLength = v;
      },
      set autocomplete(v: string | undefined) {
        if (el instanceof HTMLInputElement && v !== undefined) {
          // SAFETY: LandingEl exposes autocomplete as string; the underlying HTMLInputElement accepts AutoFill tokens (e.g. 'new-password').
          el.autocomplete = v as AutoFill;
        }
      },
      get childElementCount() {
        return el.childElementCount;
      },
      get children() {
        return Array.from(el.children, wrap);
      },
      get content() {
        if (!(el instanceof HTMLTemplateElement)) return undefined;
        return {
          querySelector: (s: string) => {
            const n = el.content.querySelector(s);
            return n ? wrap(n) : null;
          },
        };
      },
      get isConnected() {
        return el.isConnected;
      },
      get parentNode() {
        return el.parentElement ? { children: Array.from(el.parentElement.children, wrap) } : null;
      },
      get offsetWidth() {
        return el instanceof HTMLElement ? el.offsetWidth : undefined;
      },
      addEventListener(type, listener, options) {
        el.addEventListener(
          type,
          (ev) => {
            const target = ev.target instanceof Element ? wrap(ev.target) : null;
            const key = 'key' in ev && typeof ev.key === 'string' ? ev.key : undefined;
            const clientX = 'clientX' in ev && typeof ev.clientX === 'number' ? ev.clientX : undefined;
            const clientY = 'clientY' in ev && typeof ev.clientY === 'number' ? ev.clientY : undefined;
            const preventDefault = () => ev.preventDefault();
            listener(
              key !== undefined
                ? { target, key, preventDefault }
                : clientX !== undefined && clientY !== undefined
                  ? { target, clientX, clientY, preventDefault }
                  : { target, preventDefault },
            );
          },
          options,
        );
      },
      setAttribute: (n, v) => el.setAttribute(n, v),
      getAttribute: (n) => el.getAttribute(n),
      removeAttribute: (n) => el.removeAttribute(n),
      append: (...ns) => el.append(...ns.map(unwrap)),
      replaceChildren: (...ns) => el.replaceChildren(...ns.map(unwrap)),
      insertBefore: (n, c) =>
        el.insertBefore(elToDom.get(n) ?? doc.createElement('span'), c ? (elToDom.get(c) ?? null) : null),
      remove: () => el.remove(),
      focus: (o) => {
        if (el instanceof HTMLElement || el instanceof SVGElement) el.focus(o);
      },
      click: () => {
        if (el instanceof HTMLElement) el.click();
      },
      contains: (n) => el.contains(n ? (elToDom.get(n) ?? null) : null),
      closest: (s) => {
        const f = el.closest(s);
        return f ? wrap(f) : null;
      },
      querySelector: (s) => {
        const f = el.querySelector(s);
        return f ? wrap(f) : null;
      },
      querySelectorAll: (s) => Array.from(el.querySelectorAll(s), wrap),
      cloneNode: (deep) => {
        const c = el.cloneNode(deep);
        return c instanceof Element ? wrap(c) : w;
      },
      getBoundingClientRect: () => el.getBoundingClientRect(),
      pauseAnimations: () => {
        if (el instanceof SVGSVGElement && typeof el.pauseAnimations === 'function') el.pauseAnimations();
      },
      setCurrentTime: (s) => {
        if (el instanceof SVGSVGElement && typeof el.setCurrentTime === 'function') el.setCurrentTime(s);
      },
      showModal: () => {
        if (el instanceof HTMLDialogElement && typeof el.showModal === 'function') el.showModal();
      },
      close: () => {
        if (el instanceof HTMLDialogElement && typeof el.close === 'function') el.close();
      },
    };
    domToEl.set(el, w);
    elToDom.set(w, el);
    return w;
  };
  const docListeners = new Map<(ev: LandingEvent) => void, EventListener>();
  return {
    get hidden() {
      return doc.hidden;
    },
    get body() {
      return doc.body ? wrap(doc.body) : null;
    },
    get activeElement() {
      return doc.activeElement ? wrap(doc.activeElement) : null;
    },
    getElementById: (id) => {
      const f = doc.getElementById(id);
      return f ? wrap(f) : null;
    },
    createElement: (tag) => wrap(doc.createElement(tag)),
    querySelector: (s) => {
      const f = doc.querySelector(s);
      return f ? wrap(f) : null;
    },
    querySelectorAll: (s) => Array.from(doc.querySelectorAll(s), wrap),
    addEventListener(type, listener) {
      const fn: EventListener = (ev) => {
        const key = 'key' in ev && typeof ev.key === 'string' ? ev.key : undefined;
        listener(key !== undefined ? { key } : {});
      };
      docListeners.set(listener, fn);
      doc.addEventListener(type, fn);
    },
    removeEventListener(type, listener) {
      const fn = docListeners.get(listener);
      if (fn) doc.removeEventListener(type, fn);
      docListeners.delete(listener);
    },
  };
}

export { REQUEST_DEADLINE_MS };
