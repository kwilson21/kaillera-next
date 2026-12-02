import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const controller = readFileSync(new URL('../web/static/admin.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

class Element {
  events = new Map();
  children = [];
  hidden = new Set(['hidden']);
  classList = {
    add: (value) => this.hidden.add(value),
    remove: (value) => this.hidden.delete(value),
    contains: (value) => this.hidden.has(value),
    toggle: (value, condition) => (condition ? this.hidden.add(value) : this.hidden.delete(value)),
  };
  textContent = '';
  innerHTML = '';
  dataset = {};
  value = '';
  disabled = false;
  addEventListener(name, fn) {
    this.events.set(name, fn);
  }
  click(target = this) {
    return this.events.get('click')?.({ target, preventDefault() {}, stopPropagation() {} });
  }
  scrollIntoView() {}
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.textContent = '';
    this.children = children;
  }
}

const bootAdmin = (fetchImpl) => {
  const ui = new Map();
  const get = (id) => {
    if (!ui.has(id)) ui.set(id, new Element());
    return ui.get(id);
  };
  vm.runInNewContext(controller, {
    AbortController,
    Map,
    Set,
    URLSearchParams,
    Object,
    Number,
    Math,
    Date,
    String,
    Array,
    Promise,
    KNStorage: { get: () => 'test-key', set: () => {}, remove: () => {} },
    document: {
      querySelector: get,
      querySelectorAll: () => [],
      getElementById: (id) => get(`#${id}`),
      createElement: () => new Element(),
      body: new Element(),
    },
    window: { innerWidth: 1200 },
    fetch: fetchImpl,
    navigator: { clipboard: { writeText: async () => {} } },
    Blob,
    setTimeout: (fn) => fn(),
    clearTimeout: () => {},
  });
  return { get };
};

test('H1: rejects injected HTML/CSS in session summary counts and timeline peer_slot', async () => {
  const payload = '<form action="https://evil.example"><style>body{display:none}</style><b>X</b></form>';
  const { get } = bootAdmin(async (path) => {
    if (path === '/admin/api/stats') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          rooms: 1,
          max_rooms: 10,
          players: 2,
          spectators: 0,
          session_log_count: 1,
          client_event_count: 0,
          feedback_count: 0,
          retention_days: 30,
        }),
      };
    }
    if (path.startsWith('/admin/api/session-logs?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          entries: [
            {
              id: 42,
              match_id: 'match-xss',
              room: 'ROOM1',
              slot: 0,
              player_name: 'Alice',
              mode: 'rollback',
              ended_by: 'constructor',
              updated_at: '2026-01-01T00:00:00',
              summary: {
                duration_sec: payload,
                desyncs: payload,
                stalls: payload,
                reconnects: payload,
              },
            },
          ],
        }),
      };
    }
    if (path.startsWith('/admin/api/session-logs/42/summary')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 42, match_id: 'match-xss', room: 'ROOM1', player_name: 'Alice', mode: 'rollback' }),
      };
    }
    if (path.startsWith('/admin/api/session-timeline?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          events: [
            {
              type: 'peer_left',
              created_at: '2026-01-01T00:00:01',
              slot: 0,
              message: 'left',
              meta: { peer_slot: payload },
            },
            {
              type: 'desync',
              created_at: '2026-01-01T00:00:02',
              slot: payload,
              message: 'desync',
              meta: {},
            },
          ],
        }),
      };
    }
    if (path.startsWith('/admin/api/desync-events')) {
      return { ok: true, status: 200, json: async () => ({ match_id: 'match-xss', events: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ entries: [] }) };
  });

  await tick();
  await tick();
  const listHtml = get('#session-log-list').innerHTML;
  assert.doesNotMatch(listHtml, /<form|<style|<b>X<\/b>|evil\.example/i);
  assert.match(listHtml, /No issues recorded/);
  assert.match(listHtml, /color:#888/);

  // Open session log 42 to render timeline
  get('#session-log-list').click({
    closest: (sel) => (sel.startsWith('tr') ? { dataset: { sessionLogId: '42' } } : null),
  });
  await tick();
  await tick();
  await tick();
  const timelineEl = get('#viewer-extras').children[1];
  assert.ok(timelineEl, 'expected timeline element');
  assert.doesNotMatch(timelineEl.innerHTML, /<form|<style|<b>X<\/b>/i);
});

test('M16: checkAuth shows auth prompt and error on 500 or network failure instead of blank or authenticated state', async () => {
  for (const fetchImpl of [
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => {
      throw new Error('network down');
    },
  ]) {
    const { get } = bootAdmin(fetchImpl);
    await tick();
    await tick();
    assert.equal(get('#auth-prompt').classList.contains('hidden'), false);
    assert.equal(get('#admin-panel').classList.contains('hidden'), true);
    assert.equal(get('#auth-error').classList.contains('hidden'), false);
    assert.ok(get('#auth-error').textContent.length > 0);
  }
});

test('M16: loadAll loads all dashboard endpoints concurrently even if one rejects', async () => {
  const seen = [];
  const { get } = bootAdmin(async (path) => {
    seen.push(path);
    if (path === '/admin/api/stats') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ rooms: 0, max_rooms: 1, players: 0, spectators: 0, retention_days: 7 }),
      };
    }
    if (path.startsWith('/admin/api/session-logs')) {
      throw new Error('D1 timeout');
    }
    if (path.startsWith('/admin/api/client-events')) {
      return { ok: true, status: 200, json: async () => ({ entries: [{ id: 1, type: 'desync', message: 'ok' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ entries: [] }) };
  });

  await tick();
  await tick();
  await tick();
  assert.ok(seen.some((p) => p.startsWith('/admin/api/client-events')));
  assert.ok(seen.some((p) => p.startsWith('/admin/api/feedback')));
  assert.match(get('#error-list').innerHTML, /desync/);
});
