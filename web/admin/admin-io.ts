/** Bounded request helper, narrow DOM/fetch abstractions, and CSP-clean SVG/DOM timeline builder (Stage 9). */
import * as m from './admin-model.ts';

export const REQUEST_DEADLINE_MS = 8_000;
export const SVG_NS = 'http://www.w3.org/2000/svg';
export const IDS: readonly string[] = (
  'auth-prompt admin-key-input auth-btn auth-error admin-panel refresh-btn stats-row ' +
  'session-search session-log-list no-session-logs error-type-filter error-list no-errors ' +
  'feedback-category-filter feedback-list no-feedback desync-match-id desync-load-btn ' +
  'desync-event-list no-desync-events log-viewer viewer-title viewer-meta viewer-copy ' +
  'viewer-download viewer-close viewer-content viewer-captures captures-show capture-controls ' +
  'captures-prev captures-next captures-seek capture-seek captures-status captures-verdict ' +
  'captures-content viewer-extras'
).split(' ');

export interface AdminEvent {
  readonly key?: string | undefined;
  readonly target?:
    | (EventTarget & {
        readonly closest?:
          | ((sel: string) => { getAttribute(n: string): string | null; click?(): void } | null)
          | undefined;
      })
    | null
    | undefined;
  preventDefault(): void;
  stopPropagation(): void;
}
export interface AdminEl<E = unknown> {
  textContent: string | null;
  readonly classList: {
    add(...t: string[]): void;
    remove(...t: string[]): void;
    toggle(t: string, f?: boolean): boolean;
    contains(t: string): boolean;
  };
  value?: string | undefined;
  disabled?: boolean | undefined;
  readonly offsetTop?: number | undefined;
  readonly offsetHeight?: number | undefined;
  readonly clientHeight?: number | undefined;
  addEventListener(type: string, listener: (ev: AdminEvent) => void, opts?: { readonly signal?: AbortSignal }): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  append(...nodes: (E | string)[]): void;
  replaceChildren(...nodes: (E | string)[]): void;
  closest?(selector: string): E | null;
  querySelector(selector: string): E | null;
  querySelectorAll(selector: string): ArrayLike<E>;
  click?(): void;
  scrollIntoView?(opts?: { behavior?: 'smooth' | 'auto'; block?: 'start' | 'center' | 'end' }): void;
  scrollTo?(opts: { top: number; behavior?: 'smooth' | 'auto' }): void;
}
export interface AdminDocument<E extends AdminEl<E> = AdminEl<never>> {
  readonly body: E | null;
  getElementById(id: string): E | null;
  createElement(tag: string): E;
  createElementNS(ns: string, tag: string): E;
  querySelector(selector: string): E | null;
  querySelectorAll(selector: string): ArrayLike<E>;
}
export interface AdminResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<m.JsonValue>;
  blob(): Promise<Blob>;
}
export type AdminFetch = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<AdminResponse>;
export interface SafeStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}
export interface AdminOptions {
  readonly fetchImpl?: AdminFetch | undefined;
  readonly storage?: SafeStore | undefined;
  readonly objectUrls?: { createObjectURL(blob: Blob): string; revokeObjectURL(url: string): void } | undefined;
  readonly clipboard?: { writeText(text: string): Promise<void> } | undefined;
  readonly deadlineMs?: number | undefined;
  readonly searchDebounceMs?: number | undefined;
  readonly viewportWidth?: number | undefined;
}
export interface AdminHandle {
  refresh(): Promise<void>;
  dispose(): void;
}

export function el<E extends AdminEl<E>>(
  doc: AdminDocument<E>,
  tag: string,
  cls?: string,
  text?: string,
  attrs?: Record<string, string>,
  ns?: string,
): E {
  const n = ns ? doc.createElementNS(ns, tag) : doc.createElement(tag);
  if (cls) n.setAttribute('class', cls);
  if (text != null) n.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
export function row<E extends AdminEl<E>>(
  doc: AdminDocument<E>,
  cls: string,
  cells: (E | string)[],
  attrs?: Record<string, string>,
): E {
  const tr = el(doc, 'tr', cls || undefined, undefined, attrs);
  for (const c of cells) tr.append(typeof c === 'string' ? el(doc, 'td', undefined, c) : c);
  return tr;
}
export const closestAttr = (t: AdminEvent['target'], sel: string, attr: string): string | null =>
  t?.closest?.(sel)?.getAttribute(attr) ?? null;

export async function requestAdminWithBody<T>(
  fetchImpl: AdminFetch,
  url: string,
  headers: Record<string, string>,
  deadlineMs: number,
  outer: AbortSignal,
  consume: (res: AdminResponse) => Promise<T>,
): Promise<T> {
  if (outer.aborted) throw new Error('request aborted');
  const ctrl = new AbortController();
  const abort = (): void => ctrl.abort();
  outer.addEventListener('abort', abort);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener('abort', () => reject(new Error('request aborted')));
    timer = setTimeout(abort, deadlineMs);
  });
  const work = fetchImpl(url, { headers, signal: ctrl.signal }).then(consume);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', abort);
  }
}
export const requestAdmin = (
  fetchImpl: AdminFetch,
  url: string,
  headers: Record<string, string>,
  deadlineMs: number,
  outer: AbortSignal,
): Promise<AdminResponse> => requestAdminWithBody(fetchImpl, url, headers, deadlineMs, outer, async (res) => res);
export const reqJson = (
  fetchImpl: AdminFetch,
  url: string,
  headers: Record<string, string>,
  deadlineMs: number,
  outer: AbortSignal,
): Promise<m.JsonValue> =>
  requestAdminWithBody(fetchImpl, url, headers, deadlineMs, outer, (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });

export function createSafeStorage(host: { readonly sessionStorage?: Storage } = globalThis): SafeStore {
  const mem = new Map<string, string>();
  const run = <T>(fn: () => T): T | null => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const st = (): Storage | null => run(() => host.sessionStorage ?? null);
  return {
    get: (k) => (mem.has(k) ? (mem.get(k) ?? null) : run(() => st()?.getItem(k) ?? null)),
    set: (k, v) => {
      if (
        run(() => {
          st()?.setItem(k, v);
          return st() !== null;
        })
      )
        mem.delete(k);
      else mem.set(k, v);
    },
    remove: (k) => {
      mem.delete(k);
      run(() => st()?.removeItem(k));
    },
  };
}

export function buildTimelineNodes<E extends AdminEl<E>>(
  doc: AdminDocument<E>,
  events: readonly m.ClientEventEntry[],
  vw: number,
): E[] {
  const h = (t: string, cls?: string, txt?: string, a?: Record<string, string>) => el(doc, t, cls, txt, a);
  const sv = (t: string, cls: string, a?: Record<string, string>, txt?: string) => el(doc, t, cls, txt, a, SVG_NS);
  const mk = (t: string, cls: string | undefined, kids: (E | string)[], a?: Record<string, string>) => {
    const n = h(t, cls, undefined, a);
    n.append(...kids);
    return n;
  };
  const sorted = [...events].sort((a, b) => m.parseUtcMs(a.created_at) - m.parseUtcMs(b.created_at));
  const tsList: number[] = [],
    anchors: { ts: number; frame: number }[] = [];
  for (const ev of sorted) {
    const t = m.parseUtcMs(ev.created_at);
    if (!Number.isFinite(t)) continue;
    tsList.push(t);
    if (ev.type === 'emulator_booted' && typeof ev.meta?.frames === 'number')
      anchors.push({ ts: t, frame: ev.meta.frames });
  }
  const min = tsList.length ? Math.min(...tsList) : 0,
    max = tsList.length ? Math.max(...tsList) : 0;
  const span = Math.max(max - min, 1),
    sec = span / 1000,
    pps = Math.min(sec < 30 ? 100 : sec < 120 ? 60 : 40, 60_000 / sec);
  const w = Math.max(1200, Math.ceil(sec * pps) + 200),
    px = (t: number) => String(80 + ((t - min) / 1000) * pps);
  const frameAt = (t: number): number | null => {
    const i = anchors.findIndex((a, idx) => idx > 0 && a.ts >= t);
    if (i <= 0 || t < anchors[0]!.ts) return null;
    const b = anchors[i]!,
      a = anchors[i - 1]!;
    return b.ts === a.ts ? a.frame : Math.round(a.frame + ((b.frame - a.frame) * (t - a.ts)) / (b.ts - a.ts));
  };
  const svg = sv('svg', 'tl-svg', { viewBox: `0 0 ${w} 72`, width: String(w), height: '72' });
  svg.append(sv('line', 'tl-axis', { x1: '0', x2: String(w), y1: '20', y2: '20' }));
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((c) => c >= 250 / pps) ?? 300;
  const tickMs = Math.max(step * 1000, Math.ceil(span / 120 / 1000) * 1000);
  for (let i = 0; tsList.length && (i * tickMs <= span || min + (i - 1) * tickMs < max); i += 1) {
    const t = Math.min(max, min + i * tickMs),
      x = px(t),
      f = frameAt(t);
    svg.append(sv('line', 'tl-gridline', { x1: x, x2: x, y1: '0', y2: '72' }));
    svg.append(sv('line', 'tl-tick-notch', { x1: x, x2: x, y1: '31', y2: '37' }));
    svg.append(sv('text', 'tl-tick', { x, y: '49' }, `${m.formatRelTime(t - min)}${f != null ? ` f${f}` : ''}`));
    if (t >= max) break;
  }
  const thead = mk('thead', undefined, [
    row(
      doc,
      '',
      ['Time', 'Who', 'Event', 'Detail'].map((lbl) => h('th', undefined, lbl)),
    ),
  ]);
  const tbody = h('tbody'),
    firstTs = m.parseUtcMs(sorted[0]?.created_at);
  for (const ev of sorted) {
    const t = m.parseUtcMs(ev.created_at),
      sl = m.attributedSlot(ev),
      sc = m.slotClass(sl);
    const tone = m.categoryToneClass(m.eventCategory(ev.type)),
      meta = m.formatEventMeta(ev.meta);
    if (Number.isFinite(t) && tsList.length) {
      const tip = `${ev.type}${sl != null ? ` (P${sl})` : ''} ${m.formatRelTime(t - min)}${ev.message ? ` — ${ev.message}` : ''}`;
      const marker = sv('circle', `tl-marker ${tone} ${sc}`, { cx: px(t), cy: '20', r: '7', 'data-ts': String(t) });
      marker.append(sv('title', '', {}, tip));
      svg.append(marker);
    }
    const who = sl != null ? mk('td', undefined, [h('span', `tl-slot-badge ${sc}`, `P${sl}`)]) : h('td');
    const det = meta
      ? mk('td', undefined, [ev.message || '', h('span', 'dim tl-meta-inline', meta)])
      : h('td', undefined, ev.message || '');
    const rCls = `tl-row ${m.ERROR_EVENT_TYPES.has(ev.type) ? 'tl-row-err' : sc}`;
    tbody.append(
      row(
        doc,
        rCls,
        [
          h('td', `dim tl-cell-time ${sc}`, m.formatRelTime(t - firstTs)),
          who,
          h('td', `tl-type-cell ${tone}`, ev.type),
          det,
        ],
        { 'data-ts': String(t) },
      ),
    );
  }
  const nodes: E[] = [],
    pl = sorted.length === 1 ? '' : 's';
  if (tsList.length) {
    const hint = `${sorted.length} event${pl} · click a marker to jump to its row below${w > vw - 100 ? ' (scroll horizontally →)' : ''}`;
    nodes.push(
      mk('div', 'tl-card', [
        h('div', 'tl-title', 'Session overview'),
        h('div', 'dim tl-sub', hint),
        mk('div', 'tl-scroll', [svg]),
      ]),
    );
  }
  const sum = m.computeTimelineSummary(sorted);
  const item = (lbl: string, val: string) => mk('div', undefined, [h('strong', undefined, `${lbl}: `), val]);
  const pItem = item('Participants', '');
  if (!sum.participants.length) pItem.append(h('span', 'dim', 'none'));
  else for (const sl of sum.participants) pItem.append(h('span', `tl-slot-badge ${m.slotClass(sl)}`, `P${sl}`));
  const errs = sum.errors.length ? sum.errors.map((e) => `${e.type}×${e.count}`).join(', ') : 'none';
  const sumRow = mk('div', 'tl-summary-row', [
    item('Duration', sum.duration),
    item('Events', String(sum.eventCount)),
    pItem,
    item('Errors', errs),
  ]);
  const box = mk('div', 'tl-scroll', [mk('table', 'tl-table', [thead, tbody])], { id: 'tl-scroll-container' });
  nodes.push(
    mk('div', 'tl-card', [sumRow]),
    mk('div', 'tl-section', [h('div', 'tl-title', `Session timeline (${sorted.length} event${pl})`), box]),
  );
  return nodes;
}
