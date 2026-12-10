import { PLAY_IDS } from '../../web/play/play-ids.ts';
import type { SafeStorageLike } from '../../web/site/site-chrome.ts';

export const flushMicrotasks = async (n = 6): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

export class FakeNode {
  id = '';
  className = '';
  hidden = false;
  disabled = false;
  type = '';
  name = '';
  tabIndex = 0;
  placeholder = '';
  value = '';
  textContent = '';
  href = '';
  target = '';
  rel = '';
  parentElement: FakeNode | null = null;
  readonly children: FakeNode[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  readonly styleWrites: string[] = [];
  readonly innerHtmlWrites: string[] = [];
  focused = false;
  closed = false;
  modalShown = false;
  readonly classList = {
    toggle: (cls: string, force?: boolean): boolean => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force ?? !set.has(cls);
      if (next) set.add(cls);
      else set.delete(cls);
      this.className = [...set].join(' ');
      return next;
    },
    contains: (cls: string): boolean => this.className.split(/\s+/).includes(cls),
  };
  get style(): Record<string, string> {
    this.styleWrites.push('style-accessed');
    return {};
  }
  set innerHTML(val: string) {
    this.innerHtmlWrites.push(val);
  }
  readonly tagName: string;
  constructor(tag = 'div') {
    this.tagName = tag.toLowerCase();
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, fn: (ev: Event) => void, opts?: { once?: boolean }): void {
    const wrapped = opts?.once
      ? (ev: Event) => {
          this.removeEventListener(type, wrapped);
          fn(ev);
        }
      : fn;
    const set = this.listeners.get(type) ?? new Set<(ev: Event) => void>();
    set.add(wrapped);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, extra: { readonly key?: string } = {}): void {
    // SAFETY: synthetic Event for unit testing DOM listeners.
    const ev = Object.assign(Object.create(null), {
      type,
      target: this,
      preventDefault() {},
      ...extra,
    }) satisfies object as Event;
    for (const fn of Array.from(this.listeners.get(type) ?? [])) fn(ev);
  }
  append(...nodes: FakeNode[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  appendChild(node: FakeNode): FakeNode {
    node.remove();
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node: FakeNode, ref: FakeNode): FakeNode {
    node.remove();
    const idx = this.children.indexOf(ref);
    if (idx < 0) return this.appendChild(node);
    node.parentElement = this;
    this.children.splice(idx, 0, node);
    return node;
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  focus(): void {
    this.focused = true;
  }
  showModal(): void {
    this.modalShown = true;
  }
  close(): void {
    this.closed = true;
  }
  findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (n: FakeNode) => {
      if (pred(n)) out.push(n);
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
}

export function createFakeSiteDom(opts: { metaVersion?: string | null; gameIds?: boolean } = {}) {
  const body = new FakeNode('body');
  const byId = new Map<string, FakeNode>();
  const reg = (id: string, tag = 'div'): FakeNode => {
    const el = new FakeNode(tag);
    el.id = id;
    byId.set(id, el);
    body.appendChild(el);
    return el;
  };
  reg(PLAY_IDS.knAbout, 'button');
  const ver = reg(PLAY_IDS.knVersion, 'button');
  ver.hidden = true;
  if (opts.gameIds) {
    const overlay = reg(PLAY_IDS.overlay);
    overlay.hidden = false;
    const toolbar = reg(PLAY_IDS.toolbar);
    toolbar.hidden = true;
    toolbar.className = 'hidden';
    const dd = reg(PLAY_IDS.moreDropdown);
    const end = new FakeNode('button');
    end.id = PLAY_IDS.toolbarEnd;
    byId.set(PLAY_IDS.toolbarEnd, end);
    dd.appendChild(end);
  }
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  let hidden = false;
  const rawDoc = {
    get hidden() {
      return hidden;
    },
    set hidden(v: boolean) {
      hidden = v;
    },
    body,
    createElement: (tag: string) => new FakeNode(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: (sel: string) => {
      if (sel.startsWith('#')) {
        const el = byId.get(sel.slice(1));
        return el ? [el] : [];
      }
      return [];
    },
    querySelector: (sel: string) => {
      if (sel === 'meta[name="kn-asset-version"]' && opts.metaVersion) {
        return { getAttribute: (name: string) => (name === 'content' ? opts.metaVersion! : null) };
      }
      return null;
    },
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      const set = listeners.get(type) ?? new Set<(ev: Event) => void>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatch: (type: string, extra: { readonly key?: string } = {}) => {
      // SAFETY: synthetic Event for document keydown/visibilitychange tests.
      const ev = Object.assign(Object.create(null), { type, ...extra }) satisfies object as Event;
      for (const fn of Array.from(listeners.get(type) ?? [])) fn(ev);
    },
  };
  // SAFETY: fake Document supplies every DOM API exercised by web/site/ binders.
  return { doc: Object.assign(Object.create(null), rawDoc) satisfies object as Document, rawDoc, body, byId };
}

export function makeMemoryStorage(): SafeStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

export function makeThrowingStorage(): SafeStorageLike {
  return {
    getItem: () => {
      throw new Error('storage blocked');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
    removeItem: () => {
      throw new Error('storage blocked');
    },
  };
}
