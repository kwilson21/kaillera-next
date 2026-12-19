import { fetchJson, type LandingDocument, type LandingEl, type LandingFetch, type SafeStore } from './landing-io.ts';
import {
  BOARD_STATES,
  buildHostReturnLinks,
  buildPlayUrl,
  featuredRoom,
  featuredWhy,
  frameUrl,
  HOST_RETURN_PREFIX,
  isStaleFrame,
  liveText,
  parseReconnectClaims,
  parseSeatLookup,
  PLAYER_RETURN_PREFIX,
  plural,
  roomActions,
  rowSignature,
  statusText,
  weekText,
  type BoardRoom,
  type BoardState,
  type HostReturnSource,
  type PublicStats,
  type SeatLookup,
  type SfuChoice,
} from './landing-model.ts';

interface FocusedAction {
  readonly node: LandingEl;
  readonly code: string;
  readonly act: string;
  readonly index: number;
}

const FADE_OUT_MS = 650;

export interface BoardRendererDeps {
  readonly doc: LandingDocument;
  readonly $: (id: string) => LandingEl;
  readonly api: string;
  readonly frameApi?: string;
  readonly sfu: SfuChoice | null;
  readonly reduce: boolean;
  readonly now: () => number;
  readonly later: (fn: () => void, ms: number) => void;
}

export interface BoardRenderer {
  getState(): BoardState;
  setState(next: BoardState): void;
  render(rooms: readonly BoardRoom[], stats: PublicStats | null): void;
}

export function createBoardRenderer(deps: BoardRendererDeps): BoardRenderer {
  const { doc, $, api, sfu, reduce, now, later } = deps;
  let state: BoardState = 'loading';
  const rowEls = new Map<string, LandingEl>();
  const thumbs = new Map<LandingEl, LandingEl>();
  let featuredScreen: LandingEl | null = null;
  let featuredInfo: LandingEl | null = null;

  const mk = (tag: string, cls?: string | null, text?: string | null): LandingEl => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const setText = (node: LandingEl | null, text: string): void => {
    if (node && node.textContent !== text) node.textContent = text;
  };

  const setState = (next: BoardState): void => {
    state = next;
    $('board').setAttribute('data-state', next);
    for (const s of BOARD_STATES) $(`st-${s}`).hidden = s !== next;
  };

  const renderHeader = (people: number, matches: number | null | undefined, empty: boolean): void => {
    const live = $('board-live');
    const text = liveText(people, empty);
    if (people > 0) {
      live.classList.add('live');
      if (live.getAttribute('data-text') !== text) {
        live.setAttribute('data-text', text);
        live.textContent = '';
        const dot = mk('span', 'dot');
        dot.setAttribute('aria-hidden', 'true');
        live.append(dot, text);
      }
    } else {
      live.classList.remove('live');
      live.setAttribute('data-text', '');
      setText(live, text);
    }
    setText($('board-week'), weekText(matches));
  };

  const slotsEl = (count: number, max: number): LandingEl => {
    const wrap = mk('span', 'slots');
    wrap.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < max; i += 1) wrap.append(mk('i', i < count ? `slot p${(i % 4) + 1} on` : 'slot'));
    return wrap;
  };

  const actionsEl = (r: BoardRoom, featured: boolean): LandingEl => {
    const acts = mk('div', 'acts');
    for (const action of roomActions(r, featured)) {
      const link = mk('a', action.primary ? 'btn primary' : 'btn', action.label);
      link.setAttribute('href', `${api}${buildPlayUrl(r.room_code, { spectate: action.spectate, sfu })}`);
      link.setAttribute('aria-label', action.ariaLabel);
      link.setAttribute('data-act', action.act);
      acts.append(link);
    }
    if (acts.childElementCount === 0) acts.append(mk('span', 'st', 'Room full'));
    return acts;
  };

  const setFrame = (box: LandingEl, r: BoardRoom, lazy: boolean): void => {
    const url = frameUrl(deps.frameApi ?? deps.api, r);
    const mark = (): void => {
      const has = box.querySelector('img[data-loaded]') !== null;
      box.classList.toggle('live', has);
      box.classList.toggle('stale', has && isStaleFrame(r));
      if (has) box.removeAttribute('aria-hidden');
      else box.setAttribute('aria-hidden', 'true');
    };
    if (!url) {
      for (const img of Array.from(box.querySelectorAll('img'))) img.remove();
      mark();
      return;
    }
    const imgs = box.querySelectorAll('img');
    const latest = imgs[imgs.length - 1];
    if (latest && latest.getAttribute('data-src') === url) {
      mark();
      return;
    }
    for (const img of Array.from(box.querySelectorAll('img:not([data-loaded])'))) img.remove();
    mark();
    if (doc.hidden) return;
    const img = mk('img');
    img.setAttribute('alt', `Live frame from ${r.host_name || 'a player'}'s room`);
    img.setAttribute('data-src', url);
    img.setAttribute('decoding', 'async');
    if (lazy) img.setAttribute('loading', 'lazy');
    img.setAttribute('width', '320');
    img.setAttribute('height', '240');
    if (box.querySelector('img[data-loaded]') && !reduce) img.classList.add('entering');
    img.addEventListener('load', () => {
      img.setAttribute('data-loaded', '');
      img.classList.remove('entering');
      img.classList.add('loaded');
      for (const prev of Array.from(box.querySelectorAll('img[data-loaded]'))) {
        if (prev === img) continue;
        if (reduce) prev.remove();
        else later(() => prev.remove(), FADE_OUT_MS);
      }
      mark();
    });
    img.addEventListener('error', () => {
      img.remove();
      mark();
    });
    img.setAttribute('src', url);
    box.append(img);
  };

  const keepFocus = (container: LandingEl, rebuild: () => void): void => {
    const active = doc.activeElement;
    const had = active && container.contains(active) ? active.getAttribute('data-act') || '' : null;
    rebuild();
    if (had === null) return;
    const next = container.querySelector(`[data-act="${had}"]`) ?? container.querySelector('a, button');
    next?.focus?.({ preventScroll: true });
  };

  const fillRow = (row: LandingEl, r: BoardRoom, index: number): void => {
    let thumb = thumbs.get(row);
    if (!thumb) {
      thumb = mk('div', 'thumb');
      thumbs.set(row, thumb);
    }
    setFrame(thumb, r, index > 1);
    const sig = rowSignature(r);
    const status = statusText(r, now());
    if (row.getAttribute('data-sig') === sig) {
      setText(row.querySelector('.st'), status);
      return;
    }
    const prevSig = row.getAttribute('data-sig');
    const prevStatus = row.getAttribute('data-status');
    const becameLive = Boolean(prevSig) && prevStatus !== 'playing' && r.status === 'playing';
    row.setAttribute('data-sig', sig);
    row.setAttribute('data-status', r.status);
    const sl = mk('div', 'sl');
    const slots = slotsEl(r.player_count, r.max_players);
    if (becameLive && !reduce) slots.classList.add('bounce');
    sl.append(slots, mk('span', 'cnt', `${r.player_count}/${r.max_players}`));
    keepFocus(row, () =>
      row.replaceChildren(
        thumb,
        mk('div', 'g', r.game || 'Unknown game'),
        mk('div', 'h', `hosted by ${r.host_name || 'a player'}`),
        sl,
        mk('div', r.status === 'playing' ? 'st ingame' : 'st', status),
        actionsEl(r, false),
      ),
    );
  };

  const renderFeatured = (rooms: readonly BoardRoom[]): void => {
    const box = $('featured');
    const pick = featuredRoom(rooms);
    if (!pick) {
      box.hidden = true;
      box.setAttribute('data-code', '');
      return;
    }
    box.hidden = false;
    if (box.getAttribute('data-code') !== pick.room_code || !featuredScreen || !featuredInfo) {
      featuredScreen = mk('div', 'screen-box');
      featuredInfo = mk('div', 'info');
      box.replaceChildren(featuredScreen, featuredInfo);
      box.setAttribute('data-code', pick.room_code);
    }
    setFrame(featuredScreen, pick, false);
    const sig = rowSignature(pick);
    const status = statusText(pick, now());
    if (featuredInfo.getAttribute('data-sig') === sig) {
      setText(featuredInfo.querySelector('.st'), status);
      return;
    }
    featuredInfo.setAttribute('data-sig', sig);
    const meta = mk('div', 'meta');
    meta.append(
      mk('span', null, `hosted by ${pick.host_name || 'a player'}`),
      slotsEl(pick.player_count, pick.max_players),
      mk('span', 'cnt', `${pick.player_count}/${pick.max_players}`),
      mk('span', 'st ingame', status),
    );
    const info = featuredInfo;
    keepFocus(info, () =>
      info.replaceChildren(
        mk('div', 'kicker', 'Now playing'),
        mk('h3', null, pick.game || 'Unknown game'),
        meta,
        actionsEl(pick, true),
        mk('p', 'why', featuredWhy(pick)),
      ),
    );
  };

  const focusedAction = (): FocusedAction | null => {
    const active = doc.activeElement;
    const box = active?.closest('#featured, .room') ?? null;
    if (!active || !box) return null;
    const row = active.closest('.room');
    const index = row?.parentNode ? Array.from(row.parentNode.children).indexOf(row) : 0;
    return {
      node: active,
      code: box.getAttribute('data-code') ?? '',
      act: active.getAttribute('data-act') ?? '',
      index: Math.max(0, index),
    };
  };

  const restoreFocus = (f: FocusedAction | null): void => {
    if (!f || (f.node.isConnected && doc.activeElement === f.node)) return;
    if (doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== f.node) return;
    const featured = $('featured');
    const rows = $('rooms').children;
    const box =
      (!featured.hidden && featured.getAttribute('data-code') === f.code ? featured : undefined) ??
      (f.code ? rowEls.get(f.code) : undefined) ??
      rows[Math.min(f.index, rows.length - 1)];
    const next = box?.querySelector(`[data-act="${f.act}"]`) ?? box?.querySelector('a, button');
    next?.focus?.({ preventScroll: true });
  };

  const renderBoard = (rooms: readonly BoardRoom[], stats: PublicStats | null): void => {
    const people = stats?.people_playing_now ?? 0;
    const matches = stats ? stats.matches_this_week : null;
    if (rooms.length === 0) {
      renderHeader(people, matches, true);
      const emptyWeek = $('empty-week');
      emptyWeek.replaceChildren();
      if (matches != null) {
        emptyWeek.append(mk('b', null, plural(matches, 'match', 'matches')), ' were played this week. ');
      }
      if (state !== 'empty') setState('empty');
      return;
    }
    renderHeader(people, matches, false);
    if (state !== 'live') setState('live');
    renderFeatured(rooms);
    const list = $('rooms');
    const seen = new Set<string>();
    for (const r of rooms) seen.add(r.room_code);
    for (const [code, row] of rowEls) {
      if (!seen.has(code)) {
        row.remove();
        thumbs.delete(row);
        rowEls.delete(code);
      }
    }
    rooms.forEach((r, i) => {
      let row = rowEls.get(r.room_code);
      if (!row) {
        row = mk('div', 'room');
        row.setAttribute('data-code', r.room_code);
        rowEls.set(r.room_code, row);
      }
      fillRow(row, r, i);
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
    });
  };

  return {
    getState: () => state,
    setState,
    render: (rooms, stats) => {
      const f = focusedAction();
      renderBoard(rooms, stats);
      restoreFocus(f);
    },
  };
}

interface ReturnEntry {
  readonly key: string;
  readonly code: string;
  readonly pid: string;
  readonly token: string;
  room: SeatLookup;
  deadlinePerfMs: number;
}

export interface HostReturnsDeps {
  readonly doc: LandingDocument;
  readonly container: LandingEl;
  readonly storage: SafeStore;
  readonly fetchImpl: LandingFetch;
  readonly api: string;
  readonly sfu: SfuChoice | null;
  readonly originHref: string;
  readonly origin: string;
  readonly deadlineMs: number;
  readonly getSignal: () => AbortSignal;
  readonly isDisposed: () => boolean;
}

export interface HostReturnController {
  check(): void;
  stopTimer(): void;
}

interface RenderedReturn {
  readonly row: LandingEl;
  readonly label: LandingEl;
  readonly anchor: LandingEl;
  readonly clock: LandingEl;
}

export function createHostReturnController(deps: HostReturnsDeps): HostReturnController {
  const entries = new Map<string, ReturnEntry>();
  const pending = new Map<string, string>();
  const rendered = new Map<string, RenderedReturn>();
  let nextIdx = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stopTimer = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const render = (): void => {
    const nowPerf = performance.now();
    const sources: HostReturnSource[] = [];
    for (const entry of entries.values()) {
      const remainingSec = Math.max(0, Math.ceil((entry.deadlinePerfMs - nowPerf) / 1000));
      if (remainingSec <= 0) entries.delete(entry.key);
      else sources.push({ key: entry.key, code: entry.code, pid: entry.pid, room: entry.room, remainingSec });
    }
    const links = buildHostReturnLinks(sources, { api: deps.api, sfu: deps.sfu });
    deps.container.hidden = links.length === 0;
    const seen = new Set(links.map((link) => link.key));
    for (const [key, item] of rendered) {
      if (!seen.has(key)) {
        item.row.remove();
        rendered.delete(key);
      }
    }
    links.forEach((link, i) => {
      let item = rendered.get(link.key);
      if (!item) {
        const seatId = `return-seat-${++nextIdx}`;
        const row = deps.doc.createElement('div');
        row.className = 'host-return';
        const label = deps.doc.createElement('span');
        label.setAttribute('id', seatId);
        const anchor = deps.doc.createElement('a');
        anchor.className = 'btn primary big';
        anchor.textContent = 'Return to room';
        anchor.setAttribute('aria-describedby', seatId);
        const clock = deps.doc.createElement('span');
        clock.setAttribute('role', 'timer');
        row.append(label, anchor, clock);
        item = { row, label, anchor, clock };
        rendered.set(link.key, item);
      }
      if (item.label.textContent !== link.caption) item.label.textContent = link.caption;
      item.label.hidden = !link.caption;
      if (item.anchor.getAttribute('href') !== link.href) item.anchor.setAttribute('href', link.href);
      if (item.clock.textContent !== link.timerText) item.clock.textContent = link.timerText;
      if (deps.container.children[i] !== item.row) {
        deps.container.insertBefore(item.row, deps.container.children[i] ?? null);
      }
    });
    if (deps.container.hidden) stopTimer();
    else if (timer === null) timer = setInterval(render, 1000);
  };
  const check = (): void => {
    if (deps.api && new URL(deps.api, deps.originHref).origin !== deps.origin) return;
    const active = new Set<string>();
    for (const prefix of [HOST_RETURN_PREFIX, PLAYER_RETURN_PREFIX]) {
      for (const key of deps.storage.keys('localStorage', prefix)) {
        const code = key.slice(prefix.length).split(':', 1)[0] ?? '';
        const token = deps.storage.get('localStorage', key);
        const claims = parseReconnectClaims(code, token, 0);
        if (!token || !claims || !/^[A-Za-z0-9]{3,16}$/.test(code)) {
          if (deps.storage.get('localStorage', key) === token) deps.storage.remove('localStorage', key);
          continue;
        }
        active.add(key);
        if (pending.get(key) === token) continue;
        pending.set(key, token);
        void fetchJson(
          deps.fetchImpl,
          `${deps.api}/room/${encodeURIComponent(code)}`,
          { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' },
          deps.deadlineMs,
          deps.getSignal(),
        )
          .then((ans) => {
            if (deps.isDisposed() || deps.storage.get('localStorage', key) !== token) return;
            const seat = ans.ok ? parseSeatLookup(ans.body) : null;
            if (!seat || !parseReconnectClaims(code, token, seat.serverTime) || seat.returnDeadline === null) {
              if (ans.status === 404 || (seat && seat.returnDeadline === null))
                deps.storage.remove('localStorage', key);
              entries.delete(key);
            } else {
              entries.set(key, {
                key,
                code,
                pid: claims.persistentId,
                token,
                room: seat,
                deadlinePerfMs: performance.now() + (seat.returnDeadline - seat.serverTime),
              });
            }
            render();
          })
          .catch(() => undefined)
          .finally(() => {
            if (pending.get(key) === token) pending.delete(key);
          });
      }
    }
    for (const key of entries.keys()) if (!active.has(key)) entries.delete(key);
    render();
  };
  return { check, stopTimer };
}
