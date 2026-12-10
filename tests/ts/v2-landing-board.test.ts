import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBoardRenderer, createHostReturnController } from '../../web/landing/landing-board.ts';
import * as io from '../../web/landing/landing-io.ts';
import * as lm from '../../web/landing/landing-model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const room = (over: Partial<lm.BoardRoom> = {}): lm.BoardRoom => ({
  room_code: 'R1',
  status: 'lobby',
  player_count: 2,
  max_players: 4,
  spectator_count: 0,
  max_spectators: 16,
  host_name: 'Alice',
  game: 'Super Smash Bros. 64',
  started_at: null,
  frame_url: null,
  frame_age_s: null,
  ...over,
});
const clsSet = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
const matchEl = (el: FakeEl, sel: string): boolean => {
  if (sel.startsWith('#')) return el.attrs.get('id') === sel.slice(1);
  if (sel.startsWith('.')) return clsSet(el.className).has(sel.slice(1));
  if (sel === 'img[data-loaded]') return el.tag === 'img' && el.attrs.has('data-loaded');
  if (sel === 'img:not([data-loaded])') return el.tag === 'img' && !el.attrs.has('data-loaded');
  if (/^\[([^=\]]+)="([^"]*)"\]$/.test(sel))
    return el.attrs.get(sel.slice(1, sel.indexOf('='))) === sel.slice(sel.indexOf('"') + 1, -2);
  return el.tag === sel;
};
const clsToggle = (el: FakeEl, add: string[], rem: string[]) => {
  const s = clsSet(el.className);
  add.forEach((t) => s.add(t));
  rem.forEach((t) => s.delete(t));
  el.className = [...s].join(' ');
};

class FakeEl implements io.LandingEl {
  hidden = false;
  textContent: string | null = '';
  className = '';
  isConnected = true;
  readonly attrs = new Map<string, string>();
  readonly children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  private readonly ls = new Map<string, ((ev: io.LandingEvent) => void)[]>();
  readonly classList = {
    add: (...ts: string[]) => clsToggle(this, ts, []),
    remove: (...ts: string[]) => clsToggle(this, [], ts),
    toggle: (t: string, f?: boolean) =>
      (f ?? !clsSet(this.className).has(t)) ? (clsToggle(this, [t], []), true) : (clsToggle(this, [], [t]), false),
  };
  readonly doc: FakeDoc;
  readonly tag: string;
  constructor(doc: FakeDoc, tag = 'div') {
    this.doc = doc;
    this.tag = tag;
  }
  get childElementCount() {
    return this.children.length;
  }
  addEventListener = (t: string, fn: (ev: io.LandingEvent) => void) => this.ls.set(t, [...(this.ls.get(t) ?? []), fn]);
  emit = (t: string, ev: io.LandingEvent = {}) => (this.ls.get(t) ?? []).forEach((fn) => fn({ target: this, ...ev }));
  focus = () => {
    this.doc.activeElement = this;
  };
  setAttribute = (k: string, v: string) => void this.attrs.set(k, v);
  getAttribute = (k: string) => this.attrs.get(k) ?? null;
  removeAttribute = (k: string) => void this.attrs.delete(k);
  append = (...ns: (io.LandingEl | string)[]) => ns.forEach((n) => n instanceof FakeEl && this.insertBefore(n, null));
  replaceChildren = (...ns: (io.LandingEl | string)[]) => {
    this.children.forEach((c) => ((c.parentNode = null), (c.isConnected = false)));
    this.children.length = 0;
    this.append(...ns);
  };
  insertBefore = (n: io.LandingEl, ref: io.LandingEl | null) => {
    if (!(n instanceof FakeEl)) return;
    const old = this.children.indexOf(n);
    if (old >= 0) this.children.splice(old, 1);
    const idx = ref instanceof FakeEl ? this.children.indexOf(ref) : -1;
    this.children.splice(idx >= 0 ? idx : this.children.length, 0, n);
    n.parentNode = this;
    n.isConnected = true;
  };
  remove = () => {
    const i = this.parentNode?.children.indexOf(this) ?? -1;
    if (i >= 0) this.parentNode?.children.splice(i, 1);
    this.parentNode = null;
    this.isConnected = false;
  };
  contains = (n: io.LandingEl | null): boolean => n === this || this.children.some((c) => c.contains(n));
  closest = (s: string): FakeEl | null =>
    s.split(',').some((p) => matchEl(this, p.trim())) ? this : (this.parentNode?.closest(s) ?? null);
  querySelector = (s: string): FakeEl | null => this.querySelectorAll(s)[0] ?? null;
  querySelectorAll = (s: string): FakeEl[] =>
    this.children.flatMap((c) =>
      s.split(',').some((p) => matchEl(c, p.trim())) ? [c, ...c.querySelectorAll(s)] : c.querySelectorAll(s),
    );
  cloneNode = () => this;
  getBoundingClientRect = () => ({ left: 0, top: 0, width: 32 });
}

class FakeDoc implements io.LandingDocument {
  hidden = false;
  body: FakeEl;
  activeElement: FakeEl | null = null;
  readonly els = new Map<string, FakeEl>();
  constructor() {
    this.body = new FakeEl(this, 'body');
    io.IDS.forEach((id) => {
      const el = new FakeEl(this);
      el.setAttribute('id', id);
      this.els.set(id, el);
      this.body.append(el);
    });
  }
  el = (id: string) => this.els.get(id) ?? assert.fail(`#${id}`);
  getElementById = (id: string) => this.els.get(id) ?? null;
  createElement = (tag: string) => new FakeEl(this, tag);
  querySelector = (s: string) => this.body.querySelector(s);
  querySelectorAll = (s: string) => this.body.querySelectorAll(s);
  addEventListener = () => undefined;
  removeEventListener = () => undefined;
}

describe('v2 landing-board', () => {
  it('renders empty -> live, preserves focus on rowSignature ticks & reorders, and crossfades images via CSS classes', () => {
    const doc = new FakeDoc();
    let nowMs = 1_000_000;
    const renderer = createBoardRenderer({
      doc,
      $: (id) => doc.el(id),
      api: '',
      sfu: 'livekit',
      reduce: false,
      now: () => nowMs,
      later: (fn) => fn(),
    });
    renderer.render([], { matches_this_week: 3, people_playing_now: 0 });
    assert.equal(`${renderer.getState()}|${doc.el('empty-week').children[0]?.textContent}`, 'empty|3 matches');
    const r1 = room({ room_code: 'R1', status: 'playing', started_at: 940, frame_url: '/f1.webp', frame_age_s: 35 });
    const r2 = room({ room_code: 'R2', host_name: 'Bob' });
    renderer.render([r1, r2], { matches_this_week: 3, people_playing_now: 2 });
    assert.equal(`${renderer.getState()}|${doc.el('rooms').children.length}`, 'live|2');
    doc.el('featured').querySelector('img')?.emit('load');
    assert.equal(doc.el('featured').querySelector('.screen-box')?.className.includes('stale'), true);
    renderer.render([{ ...r1, frame_url: '/f2.webp' }, r2], null);
    const img2 = doc.el('featured').querySelectorAll('img')[1];
    assert.equal(img2?.className.includes('entering'), true);
    img2?.emit('load');
    assert.equal(img2?.className.includes('loaded'), true);
    const r2Join = doc.el('rooms').children[1]?.querySelector('[data-act="join"]');
    assert.ok(r2Join);
    r2Join.focus();
    nowMs += 120_000;
    renderer.render([r1, r2], null);
    assert.equal(doc.activeElement, r2Join);
    renderer.render([r2, r1], null);
    assert.equal(doc.activeElement, r2Join);
  });

  it('renders and cleans up host-return links from localStorage', async (t: TestContext) => {
    const doc = new FakeDoc();
    const store = new Map<string, string>();
    const b64 = Buffer.from(
      JSON.stringify({ kind: 'reconnect', roomId: 'RM77', pid: 'p1', exp: 2_000_000_000 }),
    ).toString('base64url');
    store.set(`${lm.HOST_RETURN_PREFIX}RM77`, `${b64}.${'A'.repeat(43)}`);
    const ctrl = createHostReturnController({
      doc,
      container: doc.el('host-returns'),
      storage: {
        keys: (_s, p) => [...store.keys()].filter((k) => k.startsWith(p)),
        get: (_s, k) => store.get(k) ?? null,
        set: (_s, k, v) => void store.set(k, v),
        remove: (_s, k) => void store.delete(k),
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          role: 'host',
          room_name: 'R77',
          returnDeadline: 1_700_000_060_000,
          serverTime: 1_700_000_000_000,
          player_name: 'H',
          slot: 0,
        }),
      }),
      api: '',
      sfu: 'livekit',
      originHref: 'https://kn.test/',
      origin: 'https://kn.test',
      deadlineMs: 500,
      getSignal: () => new AbortController().signal,
      isDisposed: () => false,
    });
    t.after(() => ctrl.stopTimer());
    ctrl.check();
    await sleep(10);
    assert.equal(doc.el('host-returns').hidden, false);
    assert.match(doc.el('host-returns').querySelector('[role="timer"]')?.textContent ?? '', /Room closes in/);
    const firstAnchor = doc.el('host-returns').querySelector('a');
    assert.equal(firstAnchor?.getAttribute('href'), '/play/play-v2.html?room=RM77&returnHost=1&sfu=livekit');
    firstAnchor?.focus();
    ctrl.check();
    await sleep(10);
    assert.equal(doc.el('host-returns').querySelector('a'), firstAnchor);
    assert.equal(doc.activeElement, firstAnchor);
    assert.doesNotMatch(
      readFileSync(`${ROOT}web/landing/landing-board.ts`, 'utf8'),
      /\.style\.|\.cssText|\bwindow\.|\binnerHTML\b|:\s*any\b|\bas\s+any\b/,
    );
  });
});
