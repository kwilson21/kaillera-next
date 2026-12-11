import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import * as io from '../../web/admin/admin-io.ts';
import type * as m from '../../web/admin/admin-model.ts';
import { createAdminViewer, serializeSessionForCopy } from '../../web/admin/admin-viewer.ts';

interface FakeNode extends io.AdminEl<FakeNode> {
  readonly namespaceURI: string;
  parent: FakeNode | null;
  querySelectorAll(selector: string): FakeNode[];
  dispatch(type: string, ev?: io.AdminEvent, stop?: () => boolean): void;
  textAll(): string;
}

const ET = { addEventListener() {}, dispatchEvent: () => true, removeEventListener() {} };
function mkEl(tag: string, ns = 'http://www.w3.org/1999/xhtml', id?: string): FakeNode {
  const attrs = new Map<string, string>(id ? [['id', id]] : []),
    classes = new Set<string>();
  const listeners = new Map<string, ((ev: io.AdminEvent) => void)[]>(),
    children: (FakeNode | string)[] = [];
  const match = (s: string) =>
    s
      .split(/(?=[.#[])/)
      .every((t) =>
        t[0] === '#'
          ? attrs.get('id') === t.slice(1)
          : t[0] === '.'
            ? classes.has(t.slice(1))
            : t[0] === '['
              ? (([, k, v]) => attrs.get(k!) === v)(/^\[([^=\]]+)="([^"]*)"\]$/.exec(t) ?? [])
              : tag === t,
      );
  const node: FakeNode = {
    namespaceURI: ns,
    textContent: '',
    value: '',
    disabled: false,
    parent: null,
    classList: {
      add: (...t) => t.forEach((c) => classes.add(c)),
      remove: (...t) => t.forEach((c) => classes.delete(c)),
      toggle: (t, f) => ((f ?? !classes.has(t)) ? (classes.add(t), true) : (classes.delete(t), false)),
      contains: (t) => classes.has(t),
    },
    addEventListener: (t, fn) => void listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    setAttribute: (k, v) => {
      attrs.set(k, v);
      if (k === 'class') {
        classes.clear();
        v.split(/\s+/).forEach((c) => c && classes.add(c));
      }
    },
    getAttribute: (k) => (k === 'class' ? [...classes].join(' ') || null : (attrs.get(k) ?? null)),
    append: (...ns2) =>
      ns2.forEach((c) => {
        if (typeof c !== 'string') c.parent = node;
        children.push(c);
      }),
    replaceChildren: (...ns2) => {
      children.length = 0;
      node.append(...ns2);
    },
    closest: (s) => (match(s) ? node : (node.parent?.closest?.(s) ?? null)),
    querySelectorAll: (s) =>
      children.flatMap((c) =>
        typeof c === 'string' ? [] : [...(c.closest?.(s) === c ? [c] : []), ...c.querySelectorAll(s)],
      ),
    querySelector: (s) => node.querySelectorAll(s)[0] ?? null,
    dispatch(t, shared, stop) {
      let stopped = false;
      const ev = shared ?? {
        target: Object.assign(node, ET),
        preventDefault() {},
        stopPropagation: () => (stopped = true),
      };
      const halted = stop ?? (() => stopped);
      if (!halted()) {
        listeners.get(t)?.forEach((fn) => fn(ev));
        node.parent?.dispatch(t, ev, halted);
      }
    },
    textAll: () =>
      [node.textContent, ...children.map((c) => (typeof c === 'string' ? c : c.textAll()))].filter(Boolean).join(' '),
  };
  return node;
}

function makeHarness(fetchImpl: io.AdminFetch) {
  const byId = new Map(io.IDS.map((id) => [id, mkEl('div', undefined, id)] as const));
  const imgs: FakeNode[] = [];
  const doc: io.AdminDocument<FakeNode> = {
    body: null,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (t) => {
      const n = mkEl(t);
      if (t === 'img') imgs.push(n);
      return n;
    },
    createElementNS: (ns, t) => mkEl(t, ns),
  };
  let seq = 0;
  const created: string[] = [];
  const revoked = new Set<string>();
  const copied: string[] = [];
  const createObjectURL = () => (created.push(`blob:v/${++seq}`), created.at(-1)!);
  const viewer = createAdminViewer({
    doc,
    $: (id) => byId.get(id)!,
    fetchImpl,
    deadlineMs: 40,
    viewportWidth: 800,
    objectUrls: { createObjectURL, revokeObjectURL: (u: string) => revoked.add(u) },
    getHeaders: () => ({ 'X-Admin-Key': 'k' }),
    showToast: () => undefined,
    copyText: async (t) => (copied.push(t), true),
  });
  return { byId, viewer, created, revoked, copied, imgs };
}
const res = (status: number, body: m.JsonValue | Blob): io.AdminResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (body instanceof Blob ? null : body),
  blob: async () => (body instanceof Blob ? body : new Blob([JSON.stringify(body)])),
});
const tick = (ms = 12) => new Promise<void>((r) => setTimeout(r, ms));

describe('v2 /admin IO & viewer', () => {
  it('enforces requestAdminWithBody deadlines across stalled json/blob bodies and aborts cleanly', async () => {
    const pre = new AbortController(),
      mid = new AbortController();
    pre.abort();
    const sig = () => new AbortController().signal;
    const stallJson = (): Promise<io.AdminResponse> =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => undefined),
        blob: async () => new Blob(),
      });
    await assert.rejects(() => io.reqJson(() => Promise.resolve(res(200, {})), '/x', {}, 20, pre.signal), /aborted/);
    await assert.rejects(() => io.reqJson(() => new Promise(() => undefined), '/x', {}, 15, sig()), /aborted/);
    await assert.rejects(() => io.reqJson(stallJson, '/x', {}, 15, sig()), /aborted/);
    const midP = io.reqJson(stallJson, '/x', {}, 500, mid.signal);
    mid.abort();
    await assert.rejects(() => midP, /aborted/);
    await assert.rejects(() => io.reqJson(() => Promise.resolve(res(502, {})), '/x', {}, 50, sig()), /HTTP 502/);
    assert.deepEqual(await io.reqJson(() => Promise.resolve(res(200, { ok: 1 })), '/x', {}, 50, sig()), { ok: 1 });
  });

  it('builds SVG-namespace timeline, serializes copy text, navigates captures, and leaks zero blob URLs', async () => {
    const tl = [
      { id: 1, type: 'emulator_booted', created_at: '2026-01-01T00:00:00Z', slot: 0, meta: { frames: 0 } },
      { id: 2, type: 'desync_detected', created_at: '2026-01-01T00:00:05Z', slot: 1, message: 'diff' },
    ];
    const vEv = { frame: 300, captured_frame: 300, vision_equal: false, capture_slots: [0, 1] };
    const capRes = (f: number) => {
      const p = f === 600 ? 300 : null,
        n = f === 300 ? 600 : null;
      return res(200, {
        frame: f,
        previous_frame: p,
        next_frame: n,
        slots: [0, 1],
        screenshots: [
          { id: f + 1, slot: 0, frame: f },
          { id: f + 2, slot: 1, frame: f },
        ],
      });
    };
    const h = makeHarness(async (url) => {
      if (url === '/admin/api/session-logs/42/summary')
        return res(200, { id: 42, match_id: 'm1', room: 'RM1', mode: 'rollback', player_name: 'Alice', slot: 0 });
      if (url.startsWith('/admin/api/session-timeline')) return res(200, { events: tl });
      if (url.startsWith('/admin/api/desync-events')) return res(200, { match_id: 'm1', events: [vEv] });
      if (url === '/admin/api/session-logs/42/export') return res(200, new Blob(['{}']));
      if (url.startsWith('/admin/api/screenshots/m1/frame')) return capRes(url.includes('frame=600') ? 600 : 300);
      if (url === '/admin/api/screenshots/img/301') return res(404, {});
      if (url === '/admin/api/screenshots/img/601')
        return { ok: true, status: 200, json: async () => null, blob: () => new Promise(() => undefined) };
      if (url.startsWith('/admin/api/screenshots/img/')) return res(200, new Blob(['png'], { type: 'image/png' }));
      return res(url.includes('/input-audit/') ? 200 : 500, { frames: [1] });
    });
    const $ = (id: string) => h.byId.get(id)!;
    await h.viewer.openSessionLog('42');
    await tick();
    for (const sTag of ['svg', 'line', 'text', 'circle', 'title']) {
      const nodes = $('viewer-extras').querySelectorAll(sTag);
      assert.ok(nodes.length > 0 && nodes.every((n) => n.namespaceURI === io.SVG_NS), `${sTag} requires SVG_NS`);
    }
    $('viewer-extras').querySelectorAll('.tl-marker')[1]!.dispatch('click');
    assert.ok($('viewer-extras').querySelector('.tl-row.tl-flash'));
    await h.viewer.copyCurrent();
    await h.viewer.downloadCurrent();
    assert.equal(h.created.length, 1);
    assert.match(h.copied[0] ?? '', /=== TIMELINE ===/);
    assert.match(serializeSessionForCopy({ id: 42 }, []), /=== SESSION LOG #42 ===/);
    h.viewer.showCaptures();
    await tick();
    assert.match($('captures-verdict').textContent!, /flagged a mismatch/);
    assert.match($('captures-content').textAll(), /Stored screenshot is missing/);
    assert.ok(h.imgs.length === 1 && h.imgs[0]!.getAttribute('src')?.startsWith('data:image/png;base64,'));
    h.imgs[0]!.dispatch('load');
    assert.equal($('captures-content').querySelectorAll('img').length, 1);
    h.viewer.nextCapture();
    await tick(55);
    assert.match($('captures-content').textAll(), /Could not load the screenshot\./);
    h.viewer.prevCapture();
    await tick();
    h.viewer.seekCapture(600);
    await tick();
    await h.viewer.openInputAudit('match-12345678');
    assert.match($('viewer-content').textContent!, /"frames"/);
    h.viewer.openSimpleJson('Evt #1', ['tag'], { id: 1, type: 'stall', message: 'hi' });
    assert.equal($('viewer-title').textContent, 'Evt #1');
    h.viewer.closeViewer();
    h.viewer.dispose();
    assert.equal(h.created.length, 1);
    assert.equal(h.revoked.size, 1, 'download blob objectURL must be revoked');
  });

  it('aborts superseded openSessionLog calls and clears Loading text on bad payloads or mismatched match_id', async () => {
    let releaseSlow!: (r: io.AdminResponse) => void;
    const h = makeHarness((url, init) => {
      if (url === '/admin/api/session-logs/1/summary')
        return new Promise((r) => {
          releaseSlow = r;
          init.signal?.addEventListener('abort', () => r(res(200, { id: 1, room: 'OLD' })));
        });
      if (url === '/admin/api/session-logs/2/summary')
        return Promise.resolve(res(200, { id: 2, match_id: 'm2', room: 'NEW' }));
      if (url.startsWith('/admin/api/session-timeline')) return Promise.resolve(res(200, { bad: true }));
      if (url.startsWith('/admin/api/desync-events'))
        return Promise.resolve(res(200, { match_id: 'other', events: [] }));
      return Promise.resolve(res(200, null));
    });
    const slowP = h.viewer.openSessionLog('1');
    await h.viewer.openSessionLog('2');
    releaseSlow(res(200, { id: 1, room: 'OLD' }));
    await slowP;
    await tick();
    assert.equal(h.byId.get('viewer-title')!.textContent, 'Session Log #2');
    assert.match(h.byId.get('viewer-extras')!.textAll(), /Could not load the session timeline\./);
    assert.match(h.byId.get('viewer-extras')!.textAll(), /Verdicts returned for another match\./);
    h.viewer.showCaptures();
    await tick();
    assert.equal(h.byId.get('captures-status')!.textContent, 'Could not load screenshot metadata.');
    assert.equal(h.byId.get('captures-show')!.classList.contains('hidden'), false);
    await h.viewer.openSessionLog('3');
    assert.equal(h.byId.get('viewer-content')!.textContent, 'Could not load the session summary.');
    h.viewer.dispose();
  });

  it('keeps admin-io.ts and admin-viewer.ts CSP-clean and <= 500 LOC', () => {
    const bads = 'window.|innerHTML|outerHTML|insertAdjacentHTML|.style.|eval(|new Function|: any|as any'.split('|');
    for (const name of ['admin-io.ts', 'admin-viewer.ts']) {
      const src = fs.readFileSync(new URL(`../../web/admin/${name}`, import.meta.url), 'utf8');
      assert.ok(src.split('\n').length <= 500, `${name} exceeds 500 LOC`);
      for (const b of bads) assert.equal(src.includes(b), false, `${name} contains ${b}`);
    }
  });
});
