import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mountLandingV2Dom } from '../../web/landing/index.ts';
import * as io from '../../web/landing/landing-io.ts';
import * as lm from '../../web/landing/landing-model.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const clsSet = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
const clsOp = (el: FakeEl, add: string[], rem: string[]) => {
  const s = clsSet(el.className);
  add.forEach((t) => s.add(t));
  rem.forEach((t) => s.delete(t));
  el.className = [...s].join(' ');
};
const mk = (tag: string, cls = '', attrs: readonly (readonly [string, string])[] = []): FakeEl => {
  const el = new FakeEl(tag);
  el.className = cls;
  attrs.forEach(([k, v]) => el.setAttribute(k, v));
  return el;
};
const matchEl = (el: FakeEl, s: string): boolean =>
  s.startsWith('.')
    ? clsSet(el.className).has(s.slice(1))
    : s.startsWith('[')
      ? el.attrs.get(s.slice(1, s.indexOf('='))) === s.slice(s.indexOf('"') + 1, -2)
      : el.tag === s;

class FakeEl implements io.LandingEl {
  hidden = false;
  textContent: string | null = '';
  className = '';
  value: string | undefined = undefined;
  checked: boolean | undefined = false;
  disabled = false;
  type: string | undefined = '';
  placeholder: string | undefined = '';
  maxLength: number | undefined = 0;
  autocomplete: string | undefined = '';
  isConnected = true;
  offsetWidth = 10;
  readonly attrs = new Map<string, string>();
  readonly children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  content: { querySelector: (s: string) => FakeEl | null } | undefined = undefined;
  private readonly ls = new Map<string, ((ev: io.LandingEvent) => void)[]>();
  readonly classList = {
    add: (...ts: string[]) => clsOp(this, ts, []),
    remove: (...ts: string[]) => clsOp(this, [], ts),
    toggle: (t: string, f?: boolean) =>
      (f ?? !clsSet(this.className).has(t)) ? (clsOp(this, [t], []), true) : (clsOp(this, [], [t]), false),
  };
  readonly tag: string;
  constructor(tag = 'div') {
    this.tag = tag;
  }
  get childElementCount() {
    return this.children.length;
  }
  addEventListener = (t: string, fn: (ev: io.LandingEvent) => void) => this.ls.set(t, [...(this.ls.get(t) ?? []), fn]);
  emit = (t: string, ev: io.LandingEvent = {}) =>
    (this.ls.get(t) ?? []).forEach((fn) => fn({ target: this, preventDefault: () => undefined, ...ev }));
  click = () => this.emit('click');
  focus = () => undefined;
  showModal = () => this.setAttribute('open', 'true');
  close = () => this.removeAttribute('open');
  setAttribute = (k: string, v: string) => void this.attrs.set(k, v);
  getAttribute = (k: string) => this.attrs.get(k) ?? null;
  removeAttribute = (k: string) => void this.attrs.delete(k);
  append = (...ns: (io.LandingEl | string)[]) =>
    ns.forEach((n) => n instanceof FakeEl && ((n.parentNode = this), this.children.push(n)));
  replaceChildren = (...ns: (io.LandingEl | string)[]) => {
    this.children.length = 0;
    this.append(...ns);
  };
  insertBefore = (n: io.LandingEl) => this.append(n);
  remove = () => (
    this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1),
    (this.parentNode = null)
  );
  contains = () => false;
  closest = (s: string): FakeEl | null => (matchEl(this, s) ? this : (this.parentNode?.closest(s) ?? null));
  querySelector = (s: string): FakeEl | null => this.querySelectorAll(s)[0] ?? null;
  querySelectorAll = (s: string): FakeEl[] =>
    this.children.flatMap((c) => (matchEl(c, s) ? [c, ...c.querySelectorAll(s)] : c.querySelectorAll(s)));
  cloneNode = () => this;
  getBoundingClientRect = () => ({ left: 0, top: 0, width: 32 });
}

class FakeDoc implements io.LandingDocument {
  hidden = false;
  body = new FakeEl('body');
  activeElement = null;
  readonly els = new Map<string, FakeEl>();
  readonly lites: FakeEl[] = [];
  constructor(ids: readonly string[] = io.IDS) {
    ids.forEach((id) => {
      const el = new FakeEl(id === 'marks' ? 'template' : 'div');
      el.setAttribute('id', id);
      this.els.set(id, el);
      this.body.append(el);
    });
    const tpl = this.els.get('marks');
    if (tpl) {
      const stick = mk('svg', '', [['data-mark', 'stick']]);
      stick.append(mk('g', 'cap'), mk('circle', 'ring'), mk('circle', 'cd', [['data-dir', 'n']]));
      const seats = mk('svg', '', [['data-mark', 'seats']]);
      tpl.content = {
        querySelector: (s: string) =>
          [seats, stick].find((m) => `[data-mark="${m.getAttribute('data-mark')}"]` === s) ?? null,
      };
    }
    const lite = mk('div', 'lite', [
      ['data-video', 'dQw4w9WgXcQ'],
      ['data-poster', '/static/og/home.png'],
      ['data-title', 'Intro'],
      ['data-length', '0:50'],
    ]);
    lite.hidden = true;
    this.lites.push(lite);
    this.els.get('how-media')?.append(lite);
  }
  el = (id: string) => this.els.get(id) ?? assert.fail(`#${id}`);
  getElementById = (id: string) => this.els.get(id) ?? null;
  createElement = (tag: string) => new FakeEl(tag);
  querySelector = (s: string) => this.body.querySelector(s);
  querySelectorAll = (s: string) => (s === '.lite' ? this.lites : this.body.querySelectorAll(s));
  addEventListener = () => undefined;
  removeEventListener = () => undefined;
}

describe('mountLandingV2Dom', () => {
  it('handles Create (?sfu=), Join/Watch, HELLO overlay, marks, stick transform, .lite, pageshow, and missing DOM', async (t: TestContext) => {
    const doc = new FakeDoc();
    const navs: string[] = [];
    let createOk = false;
    let statsOk = true;
    const roomJson: io.JsonValue = {
      room_code: 'RM1',
      status: 'lobby',
      player_count: 1,
      max_players: 4,
      spectator_count: 0,
      max_spectators: 16,
    };
    const fetchImpl: io.LandingFetch = async (url) =>
      url === '/api/stats/public'
        ? {
            ok: statsOk,
            status: statsOk ? 200 : 500,
            json: async () => (statsOk ? { matches_this_week: 2, people_playing_now: 1 } : null),
          }
        : url === '/list'
          ? { ok: true, status: 200, json: async () => [roomJson] }
          : url === '/api/v2/rooms'
            ? { ok: createOk, status: createOk ? 201 : 500, json: async () => (createOk ? { roomId: 'NEW99' } : null) }
            : { ok: false, status: 404, json: async () => null };
    type PtEv = { readonly persisted?: boolean; readonly key?: string | null };
    const ls = new Map<string, Set<(ev: PtEv) => void>>();
    const pt = {
      addEventListener: (k: string, fn: (ev: PtEv) => void) => void ls.set(k, new Set([...(ls.get(k) ?? []), fn])),
      removeEventListener: (k: string, fn: (ev: PtEv) => void) => void ls.get(k)?.delete(fn),
      emit: (k: string, ev: PtEv = {}) => ls.get(k)?.forEach((fn) => fn(ev)),
    };
    const mem = new Map<string, string>();
    const loc = {
      origin: 'https://kn.test',
      search: '?sfu=livekit&roomEnded=host-timeout',
      href: 'https://kn.test/?sfu=livekit',
    };
    const h = mountLandingV2Dom(doc, {
      fetchImpl,
      location: loc,
      navigate: (u) => void navs.push(u),
      storage: {
        keys: (_s, p) => [...mem.keys()].filter((k) => k.startsWith(p)),
        get: (_s, k) => mem.get(k) ?? null,
        set: (_s, k, v) => void mem.set(k, v),
        remove: (_s, k) => void mem.delete(k),
      },
      pageTarget: pt,
      pollMs: 60_000,
      now: () => 1_700_000_000_000,
      random: () => 0.5,
      reducedMotion: true,
    });
    assert.ok(h);
    t.after(() => h.dispose());
    await sleep(15);
    assert.equal(`${doc.el('host-timeout-notice').hidden}|${doc.el('board').getAttribute('data-state')}`, 'false|live');
    const submitCreate = async (pw?: string, expectListed = true) => {
      doc.el('create-btn').click();
      const dlg = doc.body.querySelector('.kn-create-room-dialog');
      assert.ok(dlg, 'Create Room modal should open');
      const form = dlg.children[0]!;
      const pwInput = form.children[2]!.children[1]!;
      const listedInput = form.children[3]!.children[0]!;
      assert.equal(listedInput.checked, true);
      if (pw !== undefined) {
        pwInput.value = pw;
        pwInput.emit('input');
        assert.equal(listedInput.checked, !pw);
        assert.equal(listedInput.disabled, Boolean(pw));
      }
      assert.equal(listedInput.checked, expectListed);
      form.emit('submit');
      await sleep(10);
    };

    // Cancel path (button + Escape cancel event) leaves create-btn enabled and does not navigate
    doc.el('create-btn').click();
    const cancelDlg = doc.body.querySelector('.kn-create-room-dialog');
    assert.ok(cancelDlg);
    cancelDlg.children[0]!.children[4]!.children[0]!.click();
    assert.equal(doc.body.querySelector('.kn-create-room-dialog'), null);
    assert.deepEqual(navs, []);

    doc.el('create-btn').click();
    const escDlg = doc.body.querySelector('.kn-create-room-dialog');
    assert.ok(escDlg);
    escDlg.emit('cancel');
    assert.equal(doc.body.querySelector('.kn-create-room-dialog'), null);
    assert.deepEqual(navs, []);

    // Clearing password restores both checked and unchecked listing choices
    doc.el('create-btn').click();
    const toggleDlg = doc.body.querySelector('.kn-create-room-dialog');
    assert.ok(toggleDlg);
    const toggleForm = toggleDlg.children[0]!;
    const togglePw = toggleForm.children[2]!.children[1]!;
    const toggleListed = toggleForm.children[3]!.children[0]!;
    assert.equal(toggleListed.checked, true);
    togglePw.value = 'temp';
    togglePw.emit('input');
    assert.equal(`${toggleListed.checked}|${toggleListed.disabled}`, 'false|true');
    togglePw.value = '';
    togglePw.emit('input');
    assert.equal(`${toggleListed.checked}|${toggleListed.disabled}`, 'true|false');
    toggleListed.checked = false;
    toggleListed.emit('change');
    togglePw.value = 'temp2';
    togglePw.emit('input');
    assert.equal(`${toggleListed.checked}|${toggleListed.disabled}`, 'false|true');
    togglePw.value = '';
    togglePw.emit('input');
    assert.equal(`${toggleListed.checked}|${toggleListed.disabled}`, 'false|false');
    toggleDlg.emit('cancel');
    assert.equal(doc.body.querySelector('.kn-create-room-dialog'), null);

    await submitCreate();
    assert.equal(doc.el('create-btn').disabled, false);
    createOk = true;
    await submitCreate('my-secret', false);
    assert.deepEqual(navs, ['/play/play-v2.html?room=NEW99&role=host&sfu=livekit']);
    assert.equal(mem.get('kn-room-pw:NEW99'), 'my-secret');
    statsOk = false;
    pt.emit('pageshow', { persisted: true });
    await sleep(15);
    assert.equal(`${doc.el('create-btn').disabled}|${doc.el('board-week').textContent}`, 'false|');
    doc.el('room-code').value = 'HELLO';
    doc.el('room-code').emit('input');
    const dialog = doc.body.querySelector('[role="dialog"]');
    assert.equal(dialog?.className, 'hellod00d-overlay');
    dialog?.click();
    doc.el('room-code').value = '';
    doc.el('join-btn').click();
    assert.equal(doc.el('room-code').className.includes('shake'), true);
    doc.el('room-code').value = 'abc12';
    doc.el('watch-btn').click();
    assert.equal(navs.at(-1), '/play/play-v2.html?room=ABC12&role=spectator&sfu=livekit');
    let foundStick = false;
    for (let i = 0; i < lm.MARKS.length; i += 1) {
      const stick = doc.el('hdr-mark').querySelector('[data-mark="stick"]');
      if (stick) {
        foundStick = true;
        stick.emit('pointermove', { clientX: 16, clientY: 4 });
        assert.match(stick.querySelector('.cap')?.getAttribute('transform') ?? '', /^translate\(/);
        assert.equal(stick.querySelector('.cd')?.getAttribute('stroke-opacity'), '1');
        break;
      }
      doc.el('name').click();
    }
    assert.ok(foundStick);
    const lite = doc.lites[0]!;
    assert.equal(lite.querySelector('img')?.className, 'lite-poster');
    lite.querySelector('button')?.click();
    assert.match(lite.querySelector('iframe')?.getAttribute('src') ?? '', /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);
    assert.equal(mountLandingV2Dom(new FakeDoc(io.IDS.filter((id) => id !== 'board')), { pageTarget: null }), null);

    // bfcache pagehide while initial /list fetch is still loading -> persisted pageshow must restart refresh.
    const slowDoc = new FakeDoc(io.IDS);
    slowDoc.el('board').setAttribute('data-state', 'loading');
    const slowLs = new Map<string, Set<(ev: PtEv) => void>>();
    const slowPt = {
      addEventListener: (k: string, fn: (ev: PtEv) => void) =>
        void slowLs.set(k, new Set([...(slowLs.get(k) ?? []), fn])),
      removeEventListener: (k: string, fn: (ev: PtEv) => void) => void slowLs.get(k)?.delete(fn),
      emit: (k: string, ev: PtEv = {}) => slowLs.get(k)?.forEach((fn) => fn(ev)),
    };
    let listCalls = 0;
    const resolvers: ((v: Awaited<ReturnType<io.LandingFetch>>) => void)[] = [];
    const slowFetch: io.LandingFetch = (url) => {
      if (url === '/list') {
        listCalls += 1;
        if (listCalls === 1) {
          return new Promise((r) => {
            resolvers.push(r);
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => [] });
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ matches_this_week: 5 }) });
    };
    const slowMount = mountLandingV2Dom(slowDoc, {
      fetchImpl: slowFetch,
      pageTarget: slowPt,
      pollMs: 60_000,
    });
    assert.ok(slowMount);
    t.after(() => slowMount.dispose());
    assert.equal(slowDoc.el('board').getAttribute('data-state'), 'loading');
    slowPt.emit('pagehide');
    resolvers[0]?.({ ok: true, status: 200, json: async () => [] });
    await sleep(10);
    assert.equal(slowDoc.el('board').getAttribute('data-state'), 'loading');
    slowPt.emit('pageshow', { persisted: true });
    await sleep(15);
    assert.equal(`${listCalls >= 2}|${slowDoc.el('board').getAttribute('data-state')}`, 'true|empty');

    assert.doesNotMatch(
      readFileSync(`${ROOT}web/landing/index.ts`, 'utf8'),
      /\.style\.|\.cssText|\bwindow\.|\binnerHTML\b|:\s*any\b|\bas\s+any\b/,
    );
  });

  it('createRoom rejection shows error toast, removes after 4000ms, and cleans up on dispose', async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const doc = new FakeDoc();
    const fetchImpl: io.LandingFetch = async (u) => ({ ok: u === '/list', status: 500, json: async () => [] });
    const h = mountLandingV2Dom(doc, { fetchImpl, pageTarget: null, pollMs: 60_000, reducedMotion: true });
    assert.ok(h);
    const flush = () => new Promise((r) => setImmediate(r));
    const openAndSubmit = async () => {
      doc.el('create-btn').click();
      const dlg = doc.body.querySelector('.kn-create-room-dialog');
      assert.ok(dlg);
      dlg.children[0]!.emit('submit');
      await flush();
    };
    await flush();
    await openAndSubmit();
    const toast = doc.body.querySelector('.kn-site-toast');
    assert.equal(toast?.className, 'kn-site-toast kn-site-toast-error');
    assert.equal(toast?.getAttribute('role'), 'status');
    assert.equal(toast?.textContent, "Couldn't open a room just now. Try again in a moment.");
    t.mock.timers.tick(3_999);
    assert.ok(doc.body.querySelector('.kn-site-toast'));
    t.mock.timers.tick(1);
    assert.equal(doc.body.querySelector('.kn-site-toast'), null);

    await openAndSubmit();
    await flush();
    assert.ok(doc.body.querySelector('.kn-site-toast'));
    doc.el('create-btn').click();
    assert.ok(doc.body.querySelector('.kn-create-room-dialog'));
    h.dispose();
    assert.equal(doc.body.querySelector('.kn-site-toast'), null);
    assert.equal(doc.body.querySelector('.kn-create-room-dialog'), null);
  });
});
