/** CSP-clean v2 `/admin` dashboard controller (Stage 9). */
import { createDeferredRuntimeFetch } from '../site/runtime-config.ts';
import * as io from './admin-io.ts';
import * as m from './admin-model.ts';
import { createAdminViewer } from './admin-viewer.ts';

export function mountAdminV2Dom<E extends io.AdminEl<E>>(
  doc: io.AdminDocument<E>,
  opts: io.AdminOptions = {},
): io.AdminHandle | null {
  const els = new Map<string, E>();
  for (const id of io.IDS) {
    const n = doc.getElementById(id);
    if (n === null) return null;
    els.set(id, n);
  }
  const $ = (id: string): E => els.get(id)!;
  const h = (t: string, cls?: string, txt?: string, a?: Record<string, string>) => io.el(doc, t, cls, txt, a);
  const mk = (t: string, cls: string | undefined, kids: (E | string)[], a?: Record<string, string>) => {
    const n = h(t, cls, undefined, a);
    n.append(...kids);
    return n;
  };
  const on = (id: string, ev: string, fn: (e: io.AdminEvent) => void) =>
    $(id).addEventListener(ev, fn, { signal: life.signal });
  const vis = (id: string, show: boolean) => $(id).classList.toggle('hidden', !show);
  const fetchImpl: io.AdminFetch = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const storage = opts.storage ?? io.createSafeStorage();
  const objectUrls = opts.objectUrls ?? globalThis.URL;
  const clipboard = opts.clipboard ?? globalThis.navigator?.clipboard;
  const deadlineMs = opts.deadlineMs ?? io.REQUEST_DEADLINE_MS;
  const searchDebounceMs = opts.searchDebounceMs ?? 250;
  const viewportWidth =
    opts.viewportWidth ?? (typeof globalThis.innerWidth === 'number' ? globalThis.innerWidth : 1200);

  let adminKey = storage.get(m.ADMIN_STORAGE_KEY) ?? '';
  const life = new AbortController();
  const latest = new Map<string, AbortController>();
  let desyncLookup: AbortController | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let clientEvents: m.ClientEventEntry[] = [];
  let feedbackList: m.FeedbackEntry[] = [];

  const getHeaders = () => m.buildAdminHeaders(adminKey);
  const req = (url: string, sig = life.signal) => io.reqJson(fetchImpl, url, getHeaders(), deadlineMs, sig);
  const showToast = (msg: string) => {
    if (disposed) return;
    let toast = doc.getElementById('toast');
    if (!toast) {
      toast = h('div', undefined, undefined, { id: 'toast' });
      doc.body?.append(toast);
    }
    toast.textContent = msg;
    toast.classList.add('show');
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
      toastTimer = null;
    }, 2000);
  };
  const copyText = async (text: string) => {
    try {
      if (!clipboard) throw new Error('no');
      await clipboard.writeText(text);
      return true;
    } catch {
      showToast('Clipboard unavailable');
      return false;
    }
  };
  const viewer = createAdminViewer({
    doc,
    $,
    fetchImpl,
    objectUrls,
    getHeaders,
    deadlineMs,
    viewportWidth,
    showToast,
    copyText,
  });
  const setAuth = (prompt: boolean, err: string, showErr: boolean) => {
    vis('auth-prompt', prompt);
    vis('admin-panel', !prompt);
    $('auth-error').textContent = err;
    vis('auth-error', showErr);
  };

  const checkAuth = async (showErr = false): Promise<boolean> => {
    try {
      const res = await io.requestAdmin(fetchImpl, '/admin/api/stats', getHeaders(), deadlineMs, life.signal);
      if (disposed) return false;
      const v = m.classifyAuthStatus(res.status, res.ok, showErr);
      setAuth(v.showPrompt, v.errorText, v.showError);
      return v.authorized;
    } catch {
      if (!disposed) setAuth(true, 'Could not reach server', true);
      return false;
    }
  };
  const getParsed = async <T>(key: string, url: string, parse: (j: m.JsonValue) => T | null): Promise<T | null> => {
    latest.get(key)?.abort();
    const ctrl = new AbortController();
    latest.set(key, ctrl);
    const onLife = () => ctrl.abort();
    life.signal.addEventListener('abort', onLife);
    try {
      const d = parse(await req(url, ctrl.signal));
      return disposed || latest.get(key) !== ctrl ? null : d;
    } catch {
      return null;
    } finally {
      life.signal.removeEventListener('abort', onLife);
    }
  };
  const loadStats = async () => {
    const s = await getParsed('stats', '/admin/api/stats', m.parseAdminStats);
    if (!s) return;
    const cards: readonly [string, string][] = [
      ['Active Rooms', `${s.rooms} / ${s.max_rooms}`],
      ['Players', String(s.players)],
      ['Spectators', String(s.spectators)],
      ['Session Logs', String(s.session_log_count ?? 0)],
      ['Client Events', String(s.client_event_count ?? 0)],
      ['Feedback', String(s.feedback_count ?? 0)],
      ['Retention', `${s.retention_days}d`],
    ];
    $('stats-row').replaceChildren(
      ...cards.map(([l, v]) => mk('div', 'stat-card', [h('div', 'label', l), h('div', 'value', v)])),
    );
  };

  const loadSessionLogs = async () => {
    const q = ($('session-search').value || '').trim();
    const p = new URLSearchParams({ days: '30', limit: '100' });
    if (q) p.set('q', q);
    const entries = await getParsed('logs', `/admin/api/session-logs?${p}`, m.parseSessionLogsResponse);
    if (!entries) return;
    vis('no-session-logs', entries.length === 0);
    $('session-log-list').replaceChildren(
      ...m.groupSessionLogs(entries).map(({ matchId, room, logs }) => {
        const ths = ['Slot', 'Player', 'Duration', 'GQI v1', 'Issues', 'Ended', 'Updated'].map((l) =>
          h('th', undefined, l, l === 'GQI v1' ? { title: 'Gameplay Quality Index, version 1' } : undefined),
        );
        const meta = h(
          'span',
          'room-meta',
          `${logs.length} player${logs.length > 1 ? 's' : ''} · ${m.sessionModeLabel(logs[0]!) || 'unknown'}`,
        );
        if (matchId && matchId !== 'unknown')
          meta.append(
            ' · ',
            h('a', 'input-audit-link', 'input audit', {
              href: '#',
              'data-match-id': matchId,
              title: 'View raw input audit JSON',
            }),
          );
        const group = mk('div', 'room-group', [
          mk('div', 'room-header', [mk('div', 'room-info', [h('span', 'room-code', room), meta])]),
        ]);
        if (logs[0]?.gameplay_diagnosis) group.append(h('p', 'match-diagnosis', logs[0].gameplay_diagnosis));
        const tbody = h('tbody');
        for (const l of logs) {
          const s = l.summary,
            gq = s?.gameplayQuality;
          const gqi =
            gq?.version === 1 && typeof gq.score === 'number' && Number.isFinite(gq.score)
              ? String(Math.round(gq.score))
              : '—';
          const tdEnd = mk('td', undefined, [
            h('span', `ended ${m.endedToneClass(l.ended_by)}`, l.ended_by || 'active'),
          ]);
          const upd = h(
            'td',
            undefined,
            l.updated_at ? m.timeAgo(m.parseUtcMs(l.updated_at) / 1000) : '-',
            l.updated_at ? { title: l.updated_at } : undefined,
          );
          const cells = [
            `P${l.slot ?? '?'}`,
            l.player_name || '-',
            m.formatDuration(s?.duration_sec),
            gqi,
            m.formatIssuesList(s).join(', ') || 'No issues recorded',
            tdEnd,
            upd,
          ];
          tbody.append(io.row(doc, '', cells, { 'data-session-log-id': String(l.id) }));
        }
        group.append(mk('table', undefined, [mk('thead', undefined, [io.row(doc, '', ths)]), tbody]));
        return group;
      }),
    );
  };

  const loadClientEvents = async () => {
    const t = $('error-type-filter').value || '',
      p = new URLSearchParams({ days: '30', limit: '100' });
    if (t) p.set('type', t);
    const entries = await getParsed('events', `/admin/api/client-events?${p}`, m.parseClientEventsResponse);
    if (!entries) return;
    clientEvents = entries;
    vis('no-errors', entries.length === 0);
    $('error-list').replaceChildren(
      ...entries.map((e) => {
        const ago = e.created_at ? m.timeAgo(m.parseUtcMs(e.created_at) / 1000) : '';
        const hdr = mk('div', 'feedback-header', [
          h('span', `source-badge ${m.clientEventToneClass(e.type)}`, e.type),
          h('span', 'feedback-date', ago),
        ]);
        const kids = [
          hdr,
          h('div', 'feedback-message', e.message || ''),
          ...(e.room ? [h('div', 'feedback-meta', `Room: ${e.room}`)] : []),
        ];
        return mk('div', 'feedback-card', kids, { 'data-event-id': String(e.id) });
      }),
    );
  };

  const loadFeedback = async () => {
    const cat = $('feedback-category-filter').value || '',
      p = new URLSearchParams({ days: '90', limit: '100' });
    if (cat) p.set('category', cat);
    const entries = await getParsed('feedback', `/admin/api/feedback?${p}`, m.parseFeedbackResponse);
    if (!entries) return;
    feedbackList = entries;
    vis('no-feedback', entries.length === 0);
    $('feedback-list').replaceChildren(
      ...entries.map((fb) => {
        const st = m.feedbackCategoryStyle(fb.category);
        const created = fb.created_at
          ? new Date(fb.created_at.endsWith('Z') ? fb.created_at : `${fb.created_at}Z`).toLocaleString()
          : '';
        const dateEl = h(
          'span',
          'feedback-date',
          created ? m.timeAgo(m.parseUtcMs(fb.created_at) / 1000) : '',
          created ? { title: created } : undefined,
        );
        const hdr = mk('div', 'feedback-header', [
          h('span', `source-badge ${st.toneClass}`, `${st.emoji} ${fb.category}`.trim()),
          dateEl,
        ]);
        const card = mk('div', 'feedback-card', [hdr, h('div', 'feedback-message', fb.message || '')], {
          'data-feedback-id': String(fb.id),
        });
        if (fb.email) card.append(h('div', 'feedback-email', fb.email));
        const ctx = fb.context;
        if (ctx) {
          const roomEl = ctx.roomCode
            ? mk('span', undefined, [
                'Room: ',
                h('a', 'feedback-session-link', ctx.roomCode, { href: '#', 'data-session-search': ctx.roomCode }),
              ])
            : null;
          const peerTxt = ctx.peerCount != null ? `${ctx.peerCount} peer${ctx.peerCount !== 1 ? 's' : ''}` : null;
          const parts: (E | string)[] = [];
          for (const x of [
            ctx.playerName,
            ctx.page,
            roomEl,
            ctx.mode,
            peerTxt,
            ctx.userAgent ? m.formatUserAgent(ctx.userAgent) : null,
          ]) {
            if (x) {
              if (parts.length) parts.push(' · ');
              parts.push(x);
            }
          }
          if (parts.length) card.append(mk('div', 'feedback-meta', parts));
          const stats = m.formatIssuesList(ctx.sessionStats);
          if (stats.length) card.append(h('div', 'feedback-stats', stats.join(' · ')));
        }
        return card;
      }),
    );
  };

  const loadDesyncEvents = async () => {
    const matchId = ($('desync-match-id').value || '').trim();
    if (!matchId) return;
    desyncLookup?.abort();
    const ctrl = new AbortController();
    desyncLookup = ctrl;
    const list = $('desync-event-list'),
      empty = $('no-desync-events');
    list.replaceChildren();
    empty.textContent = 'Loading desync results…';
    vis('no-desync-events', true);
    try {
      const body = m.parseDesyncEventsResponse(
        await req(`/admin/api/desync-events?match_id=${encodeURIComponent(matchId)}`, ctrl.signal),
      );
      if (disposed || desyncLookup !== ctrl) return;
      if (!body || body.matchId !== matchId) {
        empty.textContent = 'Could not verify desync results for this match.';
        return;
      }
      const rows = body.events.filter(m.hasVisionCaptureEvidence);
      if (!rows.length) {
        empty.textContent = body.events.length
          ? 'No captures could be verified for this match.'
          : 'No desync events recorded for this match.';
        return;
      }
      vis('no-desync-events', false);
      list.replaceChildren(
        ...rows.map((e) =>
          h(
            'li',
            undefined,
            `Separate vision comparison: ${e.vision_equal ? 'no mismatch found' : 'mismatch flagged'} in captures tagged frame ${e.captured_frame}.`,
          ),
        ),
      );
    } catch {
      if (!disposed && desyncLookup === ctrl) empty.textContent = 'Could not load desync results.';
    }
  };

  const loadAll = () => Promise.allSettled([loadStats(), loadSessionLogs(), loadClientEvents(), loadFeedback()]);
  const submitAuth = async () => {
    adminKey = ($('admin-key-input').value || '').trim();
    storage.set(m.ADMIN_STORAGE_KEY, adminKey);
    if (!(await checkAuth(true))) {
      storage.remove(m.ADMIN_STORAGE_KEY);
      adminKey = '';
    } else await loadAll();
  };

  const tabs = Array.from(doc.querySelectorAll('.tab-bar .tab')),
    tabPanels = Array.from(doc.querySelectorAll('[id^="tab-"]'));
  for (const tab of tabs)
    tab.addEventListener(
      'click',
      () => {
        for (const t of tabs) t.classList.remove('active');
        tab.classList.add('active');
        const target = tab.getAttribute('data-tab');
        for (const p of tabPanels) p.classList.toggle('hidden', p.getAttribute('id') !== `tab-${target}`);
        if (!$('log-viewer').classList.contains('hidden')) viewer.closeViewer();
      },
      { signal: life.signal },
    );

  on('auth-btn', 'click', () => void submitAuth());
  on('admin-key-input', 'keydown', (e) => {
    if (e.key === 'Enter') void submitAuth();
  });
  on('refresh-btn', 'click', () => void loadAll());
  on('session-search', 'input', () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void loadSessionLogs();
    }, searchDebounceMs);
  });
  on('session-log-list', 'click', (e) => {
    const mid = io.closestAttr(e.target, '.input-audit-link', 'data-match-id');
    if (mid) {
      e.preventDefault();
      e.stopPropagation();
      void viewer.openInputAudit(mid);
      return;
    }
    const id = io.closestAttr(e.target, 'tr[data-session-log-id]', 'data-session-log-id');
    if (id) void viewer.openSessionLog(id);
  });
  on('error-type-filter', 'change', () => void loadClientEvents());
  on('error-list', 'click', (e) => {
    const id = io.closestAttr(e.target, '[data-event-id]', 'data-event-id');
    const evt = id ? clientEvents.find((ev) => String(ev.id) === id) : undefined;
    if (evt) viewer.openSimpleJson(`Event #${id} — ${evt.type}`, [], evt);
  });
  on('feedback-category-filter', 'change', () => void loadFeedback());
  on('feedback-list', 'click', (e) => {
    const q = io.closestAttr(e.target, '.feedback-session-link', 'data-session-search');
    if (q) {
      e.preventDefault();
      e.stopPropagation();
      doc.querySelector('.tab-bar .tab[data-tab="logs"]')?.click?.();
      $('session-search').value = q;
      void loadSessionLogs();
      return;
    }
    const id = io.closestAttr(e.target, '[data-feedback-id]', 'data-feedback-id');
    const fb = id ? feedbackList.find((f) => String(f.id) === id) : undefined;
    if (fb) viewer.openSimpleJson(`Feedback #${fb.id} — ${fb.category}`, fb.email ? [fb.email] : [], fb);
  });
  on('desync-load-btn', 'click', () => void loadDesyncEvents());
  on('desync-match-id', 'keydown', (e) => {
    if (e.key === 'Enter') void loadDesyncEvents();
  });
  on('viewer-close', 'click', viewer.closeViewer);
  on('viewer-copy', 'click', () => void viewer.copyCurrent());
  on('viewer-download', 'click', () => void viewer.downloadCurrent());
  on('captures-show', 'click', viewer.showCaptures);
  on('captures-prev', 'click', viewer.prevCapture);
  on('captures-next', 'click', viewer.nextCapture);
  on('captures-seek', 'submit', (e) => {
    e.preventDefault();
    const f = Number($('capture-seek').value);
    if (Number.isSafeInteger(f) && f >= 0) viewer.seekCapture(f);
  });

  const refresh = async (): Promise<void> => {
    if (await checkAuth()) await loadAll();
  };
  void refresh();
  return {
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      life.abort();
      for (const c of latest.values()) c.abort();
      latest.clear();
      desyncLookup?.abort();
      if (searchTimer !== null) clearTimeout(searchTimer);
      if (toastTimer !== null) clearTimeout(toastTimer);
      viewer.dispose();
    },
  };
}

if (typeof document !== 'undefined') {
  const start = () => void mountAdminV2Dom(document, { fetchImpl: createDeferredRuntimeFetch() });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
