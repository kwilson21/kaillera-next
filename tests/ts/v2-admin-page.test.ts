import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import * as io from '../../web/admin/admin-io.ts';
import { loadAllKrecArtifacts } from '../../web/admin/admin-model.ts';
import type * as m from '../../web/admin/admin-model.ts';
import { serializeSessionForCopy } from '../../web/admin/admin-viewer.ts';
import { mountAdminV2Dom } from '../../web/admin/index.ts';

class FakeEl implements io.AdminEl<FakeEl> {
  textContent: string | null = '';
  value = '';
  disabled = false;
  offsetTop = 40;
  offsetHeight = 20;
  clientHeight = 100;
  readonly children: (FakeEl | string)[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ((ev: io.AdminEvent) => void)[]>();
  readonly classes = new Set<string>();
  parent: FakeEl | null = null;
  readonly tag: string;
  readonly namespaceURI: string;

  constructor(tag: string, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    this.tag = tag;
    this.namespaceURI = namespaceURI;
  }
  readonly classList = {
    add: (...t: string[]) => t.forEach((c) => this.classes.add(c)),
    remove: (...t: string[]) => t.forEach((c) => this.classes.delete(c)),
    toggle: (t: string, f?: boolean) => {
      const next = f === undefined ? !this.classes.has(t) : f;
      if (next) this.classes.add(t);
      else this.classes.delete(t);
      return next;
    },
    contains: (t: string) => this.classes.has(t),
  };
  addEventListener(type: string, fn: (ev: io.AdminEvent) => void, opts?: { readonly signal?: AbortSignal }) {
    if (opts?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
    opts?.signal?.addEventListener(
      'abort',
      () => {
        const cur = this.listeners.get(type);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      },
      { once: true },
    );
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
    if (n === 'class') {
      this.classes.clear();
      for (const c of v.split(/\s+/).filter(Boolean)) this.classes.add(c);
    }
  }
  getAttribute(n: string) {
    if (n === 'class') return [...this.classes].join(' ') || null;
    return this.attrs.get(n) ?? null;
  }
  append(...nodes: (FakeEl | string)[]) {
    for (const n of nodes) {
      if (n instanceof FakeEl) n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: (FakeEl | string)[]) {
    this.children.length = 0;
    this.append(...nodes);
  }
  private matches(sel: string): boolean {
    if (sel === '.tab-bar .tab') return this.classes.has('tab');
    return sel.split(/(?=[.#[])/).every((tok) => {
      if (tok.startsWith('#')) return this.getAttribute('id') === tok.slice(1);
      if (tok.startsWith('.')) return this.classes.has(tok.slice(1));
      const attrM = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(tok);
      if (!attrM) return this.tag === tok;
      const got = this.getAttribute(attrM[1]!);
      return attrM[2] === undefined ? got !== null : got === attrM[2];
    });
  }
  closest(sel: string): FakeEl | null {
    return this.matches(sel) ? this : (this.parent?.closest(sel) ?? null);
  }
  private walk(out: FakeEl[]) {
    for (const c of this.children) {
      if (c instanceof FakeEl) {
        out.push(c);
        c.walk(out);
      }
    }
  }
  querySelectorAll(sel: string): FakeEl[] {
    const all: FakeEl[] = [];
    this.walk(all);
    return all.filter((n) => n.matches(sel));
  }
  querySelector(sel: string) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  click() {
    this.dispatch('click');
  }
  dispatch(type: string, extra: { key?: string } = {}) {
    let stopped = false;
    const et = { addEventListener: () => undefined, dispatchEvent: () => true, removeEventListener: () => undefined };
    const ev: io.AdminEvent & EventTarget = {
      ...et,
      key: extra.key,
      target: Object.assign(this, et),
      preventDefault: () => undefined,
      stopPropagation: () => {
        stopped = true;
      },
    };
    const bubble = (node: FakeEl | null) => {
      if (!node || stopped) return;
      for (const fn of node.listeners.get(type) ?? []) fn(ev);
      bubble(node.parent);
    };
    bubble(this);
  }
  textAll(): string {
    const parts: string[] = this.textContent ? [this.textContent] : [];
    for (const c of this.children) parts.push(typeof c === 'string' ? c : c.textAll());
    return parts.join(' ');
  }
}

function createFakeDom() {
  const byId = new Map<string, FakeEl>();
  const imgs: FakeEl[] = [];
  const body = new FakeEl('body');
  const reg = (id: string, tag = 'div', cls?: string, attrs?: Record<string, string>) => {
    const n = new FakeEl(tag);
    n.setAttribute('id', id);
    if (cls) n.setAttribute('class', cls);
    if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    byId.set(id, n);
    body.append(n);
    return n;
  };
  for (const id of io.IDS) reg(id, id.endsWith('-seek') && id === 'captures-seek' ? 'form' : 'div');
  const tabBar = new FakeEl('div');
  tabBar.setAttribute('class', 'tab-bar');
  const tabs = ['logs', 'errors', 'feedback', 'desync'].map((t, i) => {
    const btn = new FakeEl('button');
    btn.setAttribute('class', i === 0 ? 'tab active' : 'tab');
    btn.setAttribute('data-tab', t);
    tabBar.append(btn);
    reg(`tab-${t}`, 'div', i === 0 ? 'tab-panel' : 'tab-panel hidden');
    return btn;
  });
  body.append(tabBar);
  const doc: io.AdminDocument<FakeEl> = {
    body,
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => {
      const n = new FakeEl(tag);
      if (tag === 'img') imgs.push(n);
      return n;
    },
    createElementNS: (ns, tag) => new FakeEl(tag, ns),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => {
      if (sel === '.tab-bar .tab') return tabs;
      if (sel === '[id^="tab-"]') return ['logs', 'errors', 'feedback', 'desync'].map((t) => byId.get(`tab-${t}`)!);
      return body.querySelectorAll(sel);
    },
  };
  return { doc, byId, tabs, imgs };
}

function mkRes(status: number, body: m.JsonValue | Blob): io.AdminResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (body instanceof Blob ? null : body),
    blob: async () => (body instanceof Blob ? body : new Blob([JSON.stringify(body)], { type: 'text/plain' })),
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 10));

describe('v2 /admin DOM controller & viewer', () => {
  it('returns null when required DOM landmarks are missing', () => {
    const empty: io.AdminDocument<FakeEl> = {
      body: null,
      getElementById: () => null,
      createElement: (t) => new FakeEl(t),
      createElementNS: (_n, t) => new FakeEl(t),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    assert.equal(mountAdminV2Dom(empty), null);
  });

  it('handles auth failures, timeout deadline, and full auth success with stats', async () => {
    const { doc, byId } = createFakeDom();
    const store = io.createSafeStorage({});
    store.set('kn-admin-key', 'bad');
    let mode: '401' | '500' | 'hang' | 'ok' = '401';
    const seenHeaders: Record<string, string>[] = [];
    const fetchImpl: io.AdminFetch = (url, init) => {
      if (init.headers) seenHeaders.push(init.headers);
      if (mode === 'hang') return new Promise(() => undefined);
      if (mode === '401') return Promise.resolve(mkRes(401, { error: 'unauth' }));
      if (mode === '500') return Promise.resolve(mkRes(500, { error: 'boom' }));
      if (url === '/admin/api/stats') {
        return Promise.resolve(
          mkRes(200, {
            rooms: 2,
            max_rooms: 10,
            players: 4,
            spectators: 1,
            session_log_count: 9,
            client_event_count: 3,
            feedback_count: 1,
            retention_days: 30,
          }),
        );
      }
      if (url.startsWith('/admin/api/session-logs')) return Promise.resolve(mkRes(200, { entries: [] }));
      if (url.startsWith('/admin/api/client-events')) return Promise.resolve(mkRes(200, { entries: [] }));
      if (url.startsWith('/admin/api/feedback')) return Promise.resolve(mkRes(200, { entries: [] }));
      return Promise.resolve(mkRes(404, {}));
    };
    const h = mountAdminV2Dom(doc, { fetchImpl, storage: store, deadlineMs: 15 });
    assert.ok(h);
    await flush();
    assert.equal(byId.get('auth-prompt')!.classList.contains('hidden'), false);
    assert.equal(byId.get('auth-error')!.classList.contains('hidden'), true);

    byId.get('admin-key-input')!.value = 'wrong';
    byId.get('admin-key-input')!.dispatch('keydown', { key: 'Enter' });
    await flush();
    assert.equal(byId.get('auth-error')!.textContent, 'Invalid key');
    assert.equal(store.get('kn-admin-key'), null);

    mode = '500';
    byId.get('admin-key-input')!.value = 'k';
    byId.get('auth-btn')!.dispatch('click');
    await flush();
    assert.equal(byId.get('auth-error')!.textContent, 'Server error (HTTP 500)');

    mode = 'hang';
    byId.get('auth-btn')!.dispatch('click');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(byId.get('auth-error')!.textContent, 'Could not reach server');

    mode = 'ok';
    byId.get('admin-key-input')!.value = 'secret-admin';
    byId.get('auth-btn')!.dispatch('click');
    await flush();
    assert.equal(byId.get('auth-prompt')!.classList.contains('hidden'), true);
    assert.equal(byId.get('admin-panel')!.classList.contains('hidden'), false);
    assert.equal(seenHeaders.at(-1)?.['X-Admin-Key'], 'secret-admin');
    assert.equal(seenHeaders.at(-1)?.['Authorization'], 'Bearer secret-admin');
    assert.match(byId.get('stats-row')!.textAll(), /Active Rooms 2 \/ 10/);
    h.dispose();
  });

  it('renders session logs, timeline marker jump, copy, raw export, and uses data: screenshot URLs', async () => {
    const { doc, byId, tabs, imgs } = createFakeDom();
    const created: string[] = [],
      revoked = new Set<string>(),
      urls: string[] = [];
    let seq = 0;
    const copied: string[] = [];
    const fetchImpl: io.AdminFetch = async (url) => {
      urls.push(url);
      if (url === '/admin/api/stats')
        return mkRes(200, { rooms: 1, max_rooms: 10, players: 2, spectators: 0, retention_days: 30 });
      if (url.startsWith('/admin/api/session-logs?')) {
        const summary = { duration_sec: 12, gameplayQuality: { version: 1, score: 94 } };
        const entry = {
          id: 42,
          match_id: 'match-abc',
          room: 'RM1',
          mode: 'rollback',
          player_name: 'Alice',
          slot: 0,
          ended_by: 'normal',
          updated_at: '2026-01-01T00:00:10Z',
          gameplay_diagnosis: 'Clean',
          summary,
        };
        return mkRes(200, { entries: [entry] });
      }
      if (url === '/admin/api/session-logs/42/summary')
        return mkRes(200, {
          id: 42,
          match_id: 'match-abc',
          room: 'RM1',
          mode: 'rollback',
          player_name: 'Alice',
          slot: 0,
          ended_by: 'normal',
          created_at: '2026-01-01T00:00:00Z',
          gameplay_diagnosis: 'Clean',
        });
      if (url === '/admin/api/session-logs/42/export') return mkRes(200, new Blob(['{"a":1}\n']));
      if (url.startsWith('/admin/api/session-timeline')) {
        const events = [
          { id: 1, type: 'emulator_booted', created_at: '2026-01-01T00:00:00Z', slot: 0, meta: { frames: 0 } },
          {
            id: 2,
            type: 'desync_detected',
            created_at: '2026-01-01T00:00:05Z',
            slot: 1,
            message: 'hash diff',
            meta: { frame: 300 },
          },
        ];
        return mkRes(200, { events });
      }
      if (url.startsWith('/admin/api/desync-events?compact=true')) {
        return mkRes(200, {
          match_id: 'match-abc',
          events: [{ frame: 300, captured_frame: 300, vision_equal: false, capture_slots: [0, 1] }],
        });
      }
      if (url.startsWith('/admin/api/screenshots/match-abc/frame')) {
        const frame = url.includes('frame=600') ? 600 : 300;
        return mkRes(200, {
          frame,
          previous_frame: frame === 600 ? 300 : null,
          next_frame: frame === 300 ? 600 : null,
          slots: [0, 1],
          screenshots: [
            { id: frame + 1, slot: 0, frame },
            { id: frame + 2, slot: 1, frame },
          ],
        });
      }
      if (url.startsWith('/admin/api/screenshots/img/')) return mkRes(200, new Blob(['png'], { type: 'image/png' }));
      if (url.startsWith('/admin/api/input-audit/')) return mkRes(200, { frames: [1, 2] });
      if (url.startsWith('/admin/api/client-events'))
        return mkRes(200, {
          entries: [
            { id: 7, type: 'desync_detected', created_at: '2026-01-01T00:00:05Z', message: 'mismatch', room: 'RM1' },
          ],
        });
      if (url.startsWith('/admin/api/feedback'))
        return mkRes(200, {
          entries: [
            {
              id: 9,
              category: 'bug',
              created_at: '2026-01-01T00:00:05Z',
              message: 'lag',
              context: { roomCode: 'RM9', peerCount: 2 },
            },
          ],
        });
      if (url.startsWith('/admin/api/desync-events?match_id=match-abc')) {
        return mkRes(200, {
          match_id: 'match-abc',
          events: [{ frame: 300, captured_frame: 300, vision_equal: false, capture_slots: [0, 1] }],
        });
      }
      return mkRes(404, {});
    };
    const store = io.createSafeStorage({});
    store.set('kn-admin-key', 'valid');
    const h = mountAdminV2Dom(doc, {
      fetchImpl,
      storage: store,
      searchDebounceMs: 5,
      objectUrls: {
        createObjectURL: () => {
          const u = `blob:test/${++seq}`;
          created.push(u);
          return u;
        },
        revokeObjectURL: (u) => revoked.add(u),
      },
      clipboard: {
        writeText: async (t) => {
          copied.push(t);
        },
      },
    });
    assert.ok(h);
    await flush();

    // Debounced search
    byId.get('session-search')!.value = 'Alice';
    byId.get('session-search')!.dispatch('input');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(urls.some((u) => u.includes('q=Alice')));

    // Input audit link
    byId.get('session-log-list')!.querySelector('.input-audit-link')!.dispatch('click');
    await flush();
    assert.match(byId.get('viewer-title')!.textContent!, /Input Audit/);

    // Session log + timeline + marker click + copy + download
    byId.get('session-log-list')!.querySelector('tr[data-session-log-id="42"]')!.dispatch('click');
    await flush();
    const marker = byId.get('viewer-extras')!.querySelectorAll('.tl-marker')[1]!;
    assert.equal(marker.namespaceURI, io.SVG_NS, 'SVG marker must be in SVG namespace');
    for (const sTag of ['svg', 'line', 'text', 'circle', 'title']) {
      const found = byId.get('viewer-extras')!.querySelectorAll(sTag);
      assert.ok(found.length > 0 && found.every((n) => n.namespaceURI === io.SVG_NS), `${sTag} must use SVG_NS`);
    }
    marker.dispatch('click');
    assert.ok(byId.get('viewer-extras')!.querySelector('.tl-row.tl-flash'));
    byId.get('viewer-copy')!.dispatch('click');
    await flush();
    assert.match(copied[0] ?? '', /=== TIMELINE ===/);
    const serialized = serializeSessionForCopy({ id: 42 }, []);
    assert.match(serialized, /=== SESSION LOG #42 ===/);
    byId.get('viewer-download')!.dispatch('click');
    await flush();

    // Captures load (data:image/* URLs, zero blob: URLs), image load, frame advance, seek, close, tab switch
    byId.get('captures-show')!.dispatch('click');
    await flush();
    assert.match(byId.get('captures-verdict')!.textContent!, /flagged a mismatch/);
    assert.equal(imgs.length, 2);
    for (const img of imgs) {
      assert.match(img.getAttribute('src') ?? '', /^data:image\/png;base64,/);
      img.dispatch('load');
    }
    assert.equal(byId.get('captures-content')!.querySelectorAll('img').length, 2);
    byId.get('captures-next')!.dispatch('click');
    await flush();
    byId.get('capture-seek')!.value = '300';
    byId.get('captures-seek')!.dispatch('submit');
    await flush();
    tabs[1]!.dispatch('click'); // switching tab closes viewer and revokes all URLs
    assert.equal(byId.get('log-viewer')!.classList.contains('hidden'), true);

    // Client events + filter, feedback filter + room jump, desync Enter + refresh, dispose cancels debounce
    byId.get('error-type-filter')!.value = 'stall';
    byId.get('error-type-filter')!.dispatch('change');
    byId.get('feedback-category-filter')!.value = 'feature';
    byId.get('feedback-category-filter')!.dispatch('change');
    await flush();
    assert.ok(urls.some((u) => u.includes('/client-events?') && u.includes('type=stall')));
    assert.ok(urls.some((u) => u.includes('/feedback?') && u.includes('category=feature')));

    byId.get('error-list')!.querySelector('[data-event-id="7"]')!.dispatch('click');
    assert.match(byId.get('viewer-title')!.textContent!, /Event #7/);
    byId.get('feedback-list')!.querySelector('.feedback-session-link')!.dispatch('click');
    await flush();
    assert.equal(byId.get('session-search')!.value, 'RM9');
    byId.get('desync-match-id')!.value = 'match-abc';
    byId.get('desync-match-id')!.dispatch('keydown', { key: 'Enter' });
    await flush();
    assert.match(byId.get('desync-event-list')!.textAll(), /mismatch flagged in captures tagged frame 300/);

    const beforeDispose = urls.length;
    byId.get('session-search')!.value = 'after-dispose';
    byId.get('session-search')!.dispatch('input');
    h.dispose();
    byId.get('refresh-btn')!.dispatch('click');
    doc.querySelectorAll('.tab-bar .tab')[1]!.dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(urls.length, beforeDispose, 'dispose must remove DOM listeners and cancel pending debounce');
    assert.equal(created.length, 1);
    assert.equal(revoked.size, 1, 'download blob objectURL must be revoked');
  });

  it('clears Loading text on invalid schema decode or mismatched match_id', async () => {
    const { doc, byId } = createFakeDom();
    let scenario: 'bad-summary' | 'bad-extras' = 'bad-summary';
    const fetchImpl: io.AdminFetch = async (url) => {
      if (url === '/admin/api/stats')
        return mkRes(200, { rooms: 0, max_rooms: 10, players: 0, spectators: 0, retention_days: 30 });
      if (url.startsWith('/admin/api/session-logs?'))
        return mkRes(200, {
          entries: [
            { id: 1, match_id: 'm1', room: 'R1', mode: 'rollback' },
            { id: 2, match_id: 'm2', room: 'R2', mode: 'rollback' },
          ],
        });
      if (url.startsWith('/admin/api/client-events') || url.startsWith('/admin/api/feedback'))
        return mkRes(200, { entries: [] });
      if (url === '/admin/api/session-logs/1/summary')
        return mkRes(200, scenario === 'bad-summary' ? { bad: true } : { id: 1, match_id: 'm1', room: 'R1' });
      if (url === '/admin/api/session-logs/2/summary') return mkRes(200, { id: 2, match_id: 'm2', room: 'R2' });
      if (url.startsWith('/admin/api/session-timeline')) return mkRes(200, { bad: true });
      if (url.startsWith('/admin/api/desync-events')) return mkRes(200, { match_id: 'wrong-match', events: [] });
      if (url.startsWith('/admin/api/screenshots/')) return mkRes(200, null);
      return mkRes(404, {});
    };
    const store = io.createSafeStorage({});
    store.set('kn-admin-key', 'k');
    const h = mountAdminV2Dom(doc, { fetchImpl, storage: store });
    assert.ok(h);
    await flush();

    byId.get('session-log-list')!.querySelector('tr[data-session-log-id="1"]')!.dispatch('click');
    await flush();
    assert.equal(byId.get('viewer-content')!.textContent, 'Could not load the session summary.');

    scenario = 'bad-extras';
    byId.get('session-log-list')!.querySelector('tr[data-session-log-id="2"]')!.dispatch('click');
    await flush();
    const extrasText = byId.get('viewer-extras')!.textAll();
    assert.match(extrasText, /Could not load the session timeline\./);
    assert.match(extrasText, /Verdicts returned for another match\./);
    byId.get('captures-show')!.dispatch('click');
    await flush();
    assert.equal(byId.get('captures-status')!.textContent, 'Could not load screenshot metadata.');
    assert.equal(byId.get('captures-show')!.classList.contains('hidden'), false);
    const tables = byId.get('session-log-list')!.querySelectorAll('table');
    assert.equal(tables.length, 2);
    for (const tbl of tables) assert.equal(tbl.querySelectorAll('th').length, 7);
    h.dispose();
    assert.equal(byId.get('refresh-btn')!.listeners.get('click')?.length ?? 0, 0);
    assert.equal(doc.querySelectorAll('.tab-bar .tab')[0]!.listeners.get('click')?.length ?? 0, 0);
  });

  it('enforces strict CSP, no v1 globals, and <= 480 LOC on all Batch B non-test files', () => {
    const bads = 'window.|innerHTML|outerHTML|insertAdjacentHTML|.style.|eval(|new Function|: any|as any'.split('|');
    for (const name of ['admin-io.ts', 'admin-viewer.ts', 'index.ts']) {
      const src = fs.readFileSync(new URL(`../../web/admin/${name}`, import.meta.url), 'utf8');
      assert.ok(src.split('\n').length <= 480, `${name} exceeds 480 LOC`);
      for (const bad of bads) assert.equal(src.includes(bad), false, `${name} must not contain ${bad}`);
    }
  });

  it('loadAllKrecArtifacts paginates across multiple pages until total entries are collected', async () => {
    const mkEntry = (i: number) => ({
      artifact_id: `art-${i}`,
      match_id: 'M-PAGE',
      attempt_id: i + 1,
      lifecycle: 'shared' as const,
      object_key: `shared/M-PAGE/${i + 1}/krec.gz`,
      size_bytes: 512,
      cold_boot: true,
      all_players_consented: true,
    });
    const all = Array.from({ length: 205 }, (_, i) => mkEntry(i));
    const urls: string[] = [];
    const got = await loadAllKrecArtifacts('M-PAGE', async (url) => {
      urls.push(url);
      if (url === '/admin/api/krec-artifacts?match_id=M-PAGE') {
        return { total: 205, entries: all.slice(0, 50) };
      }
      if (url === '/admin/api/krec-artifacts?match_id=M-PAGE&limit=200&offset=50') {
        return { total: 205, entries: all.slice(50, 205) };
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    assert.equal(got.length, 205);
    assert.equal(got[0]?.artifact_id, 'art-0');
    assert.equal(got[204]?.artifact_id, 'art-204');
    assert.deepEqual(urls, [
      '/admin/api/krec-artifacts?match_id=M-PAGE',
      '/admin/api/krec-artifacts?match_id=M-PAGE&limit=200&offset=50',
    ]);
  });
});
