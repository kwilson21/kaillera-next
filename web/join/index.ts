import { createDeferredRuntimeFetch } from '../site/runtime-config.ts';
import { mountSiteChrome } from '../site/site-chrome.ts';
import {
  parseCreatedRoom,
  parseRoomLookup,
  requestJson,
  IDS,
  POLL_INTERVAL_MS,
  REQUEST_DEADLINE_MS,
  type JoinDocument,
  type JoinEl,
  type JoinFetch,
  type JoinHandle,
  type JoinOptions,
  type JoinStorage,
  type RoomLookup,
} from './join-io.ts';

import {
  buildPlayLink,
  detectInAppBrowser,
  evaluateJoinState,
  findValidReturnTokens,
  formatReturnDuration,
  hostReturnClock,
  hostReturnSeconds,
  inAppBannerText,
  parseInviteParams,
  type JoinState,
  type ReturnTokenEntry,
} from './join-model.ts';

const COPY_LABEL_MS = 2_000;
const HOLD_TICK_MS = 1_000;
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };
const OPEN_OWN_BODY = JSON.stringify({
  roomName: 'Open room',
  mode: 'rollback',
  listed: false,
  hasPassword: false,
  captureAllowed: false,
});

const browserSupported = (): boolean =>
  typeof globalThis.RTCPeerConnection === 'function' && typeof globalThis.WebAssembly === 'object';

const safeLocalStorage = (): JoinStorage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export function mountJoinV2Dom<E extends JoinEl<E>>(doc: JoinDocument<E>, opts: JoinOptions = {}): JoinHandle | null {
  const els = new Map<string, E>();
  for (const id of IDS) {
    const el = doc.getElementById(id);
    if (el === null) return null;
    els.set(id, el);
  }
  const $ = (id: string): E => {
    const el = els.get(id);
    if (el === undefined) throw new Error(`missing #${id}`);
    return el;
  };
  const loc = opts.location ?? globalThis.location;
  const nav = opts.navigator ?? globalThis.navigator;
  const fetchImpl: JoinFetch = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const navigate = opts.navigate ?? ((url: string): void => globalThis.location.assign(url));
  const storage = opts.storage === undefined ? safeLocalStorage() : opts.storage;
  const now = opts.now ?? (() => Date.now());
  const perfNow = opts.perfNow ?? (() => performance.now());
  const deadlineMs = opts.deadlineMs ?? REQUEST_DEADLINE_MS;
  const holdTickMs = opts.holdTickMs ?? HOLD_TICK_MS;
  const invite = parseInviteParams(loc.search);
  const supported = opts.supported ?? browserSupported();
  let life = new AbortController();
  const labelTimers = new Set<ReturnType<typeof setTimeout>>();
  let poll: ReturnType<typeof setInterval> | null = null;
  let holdTimer: ReturnType<typeof setInterval> | null = null;
  let holdClock: number | null = null;
  let holdRoom: RoomLookup | null = null;
  let seatClock: number | null = null;
  let renderedReturnSig = '';
  let renderedReturnTimers: { role: 'host' | 'player'; timer: E }[] = [];
  let seq = 0;
  let shown = false;
  let shouldPoll = false;
  let disposed = false;

  const stopPolling = (): void => {
    if (poll !== null) clearInterval(poll);
    poll = null;
  };

  const stopHoldTimer = (): void => {
    if (holdTimer !== null) clearInterval(holdTimer);
    holdTimer = null;
  };

  const renderReturnLinks = (tokens: readonly ReturnTokenEntry[], seconds: number): void => {
    const returns = $('room-returns');
    if (seconds <= 0 || tokens.length === 0) {
      returns.hidden = true;
      if (renderedReturnSig !== '') {
        returns.replaceChildren();
        renderedReturnSig = '';
        renderedReturnTimers = [];
      }
      return;
    }
    const timerLabel = (role: 'host' | 'player'): string =>
      `${role === 'host' ? 'Room closes in ' : 'Seat reserved for '}${formatReturnDuration(seconds)}`;
    const sig = tokens.map((entry) => `${entry.key}|${entry.href}`).join('\n');
    if (sig === renderedReturnSig) {
      for (const item of renderedReturnTimers) item.timer.textContent = timerLabel(item.role);
      returns.hidden = false;
      return;
    }
    const rows: E[] = [];
    const timers: { role: 'host' | 'player'; timer: E }[] = [];
    for (const entry of tokens) {
      const row = doc.createElement('div');
      row.className = 'host-return';
      if (tokens.length >= 2) {
        const label = doc.createElement('span');
        label.textContent = entry.role === 'host' ? 'Host' : 'Player';
        row.append(label);
      }
      const link = doc.createElement('a');
      link.className = 'btn primary big';
      link.textContent = 'Return to room';
      link.href = entry.href;
      link.setAttribute('href', entry.href);
      const timer = doc.createElement('span');
      timer.setAttribute('role', 'timer');
      timer.textContent = timerLabel(entry.role);
      row.append(link, timer);
      rows.push(row);
      timers.push({ role: entry.role, timer });
    }
    renderedReturnSig = sig;
    renderedReturnTimers = timers;
    returns.hidden = false;
    returns.replaceChildren(...rows);
  };

  const slots = (count: number, max: number): E => {
    const wrap = doc.createElement('span');
    wrap.className = 'slots fill-in';
    wrap.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < max; i++) {
      const slot = doc.createElement('i');
      slot.className = i < count ? `slot p${(i % 4) + 1} on` : 'slot';
      wrap.append(slot);
    }
    return wrap;
  };

  const render = (state: JoinState): void => {
    $('inv-loading').hidden = true;
    $('inv-main').hidden = state.section !== 'inv-main';
    $('inv-closed').hidden = state.section !== 'inv-closed';
    $('inv-unsupported').hidden = state.section !== 'inv-unsupported';
    if (state.section === 'inv-closed') {
      $('closed-title').textContent = state.title;
      $('closed-line').textContent = state.line;
      const timerEl = $('closed-timer');
      timerEl.textContent = state.timerText;
      timerEl.hidden = state.timerHidden;
      $('open-own').className = state.returning ? 'btn big' : 'btn primary big';
    }
    if (state.section !== 'inv-main') return;
    $('inv-kicker').textContent = state.kicker;
    $('inv-title').textContent = state.title;
    const facts = doc.createElement('span');
    facts.textContent = state.facts;
    $('inv-facts').replaceChildren(slots(state.playerCount, state.maxPlayers), facts);
    $('inv-fullline').hidden = state.fullLineHidden;
    const join = $('inv-join');
    join.textContent = state.joinLabel;
    join.href = state.joinHref;
    join.className = state.watchFirst ? 'btn big' : 'btn primary big';
    $('inv-join-hint').textContent = state.joinHint;
    const watch = $('inv-watch');
    watch.textContent = state.watchLabel;
    watch.href = state.watchHref;
    watch.className = state.watchFirst ? 'btn primary big' : 'btn big';
    const stack = $('inv-stack');
    const first = state.watchFirst ? watch : join;
    if (stack.firstElementChild !== first) {
      // Moving a node drops focus, so only reorder when needed and restore focus if inside the stack.
      const focused = doc.activeElement === join ? join : doc.activeElement === watch ? watch : null;
      const pair = state.watchFirst
        ? [watch, $('inv-watch-hint'), join, $('inv-join-hint')]
        : [join, $('inv-join-hint'), watch, $('inv-watch-hint')];
      stack.replaceChildren(...pair);
      focused?.focus?.({ preventScroll: true });
    }
    $('inv-next').textContent = state.next;
  };

  const getTokens = (): ReturnTokenEntry[] =>
    findValidReturnTokens(invite.code, { storage, sfu: invite.sfu, spectate: invite.spectate, nowMs: now() });
  const resumeClock = (clock: number | null, tick: () => void): void => {
    if (clock === null) return;
    tick();
    if (!doc.hidden && (holdClock !== null || seatClock !== null) && hostReturnSeconds(clock, perfNow()) > 0)
      holdTimer = setInterval(tick, holdTickMs);
  };
  const renderSeatReturn = (): void => {
    if (disposed || seatClock === null) return;
    const [seconds, tokens] = [hostReturnSeconds(seatClock, perfNow()), getTokens()];
    renderReturnLinks(tokens, seconds);
    if (seconds <= 0 || tokens.length === 0) {
      seatClock = null;
      stopHoldTimer();
    }
  };

  const renderHold = (): void => {
    if (disposed || holdClock === null) return;
    const seconds = hostReturnSeconds(holdClock, perfNow());
    const tokens = getTokens();
    const state = evaluateJoinState({
      invite,
      room: holdRoom,
      supported,
      lookupFailed: false,
      holdSeconds: seconds,
      hasReturnToken: tokens.length > 0,
    });
    renderReturnLinks(tokens, state.returning ? seconds : 0);
    render(state);
    if (seconds <= 0) stopHoldTimer();
  };

  const refresh = async (): Promise<void> => {
    const mine = ++seq;
    const signal = life.signal;
    const savedTokens = getTokens();
    let room: RoomLookup | null = null;
    let failed = false;
    try {
      const init = savedTokens[0] ? { headers: { Authorization: `Bearer ${savedTokens[0].token}` } } : {};
      const answer = await requestJson(fetchImpl, `/room/${invite.code}`, init, deadlineMs, signal);
      if (answer.status !== 404) {
        room = answer.ok ? parseRoomLookup(answer.body) : null;
        failed = room === null;
      }
    } catch {
      failed = true;
    }
    if (signal.aborted || disposed || mine !== seq) return;
    if (failed && shown) return; // keep what the visitor already sees until the server answers again
    const wasHoldExpired = holdClock !== null && hostReturnSeconds(holdClock, perfNow()) === 0;
    const nextHoldClock = room !== null && room.status !== 'closed' ? hostReturnClock(room, perfNow()) : null;
    stopHoldTimer();
    if (nextHoldClock !== null) {
      seatClock = null;
      holdClock = nextHoldClock;
      holdRoom = room;
      resumeClock(holdClock, renderHold);
      shown = true;
      return;
    }
    holdClock = null;
    holdRoom = null;
    const seatRoom = room !== null && room.status !== 'closed' && savedTokens.length > 0 ? room : null;
    const end = seatRoom?.returnDeadline ?? null;
    seatClock =
      end !== null
        ? hostReturnClock({ hostReturnDeadline: end, serverTime: seatRoom?.serverTime ?? null }, perfNow())
        : null;
    if (seatClock !== null) resumeClock(seatClock, renderSeatReturn);
    else renderReturnLinks(typeof seatRoom?.slot === 'number' ? savedTokens : [], 0);
    const state = evaluateJoinState({
      invite,
      room,
      supported,
      lookupFailed: failed,
      holdExpired: wasHoldExpired && room === null,
    });
    render(state);
    shown = !failed;
    if (!state.polling) {
      shouldPoll = false;
      stopPolling();
    }
  };

  const wireCopy = (button: E): void =>
    button.addEventListener('click', () => {
      const original = button.textContent;
      const flash = (label: string): void => {
        button.textContent = label;
        const t = setTimeout(() => (labelTimers.delete(t), (button.textContent = original)), COPY_LABEL_MS);
        labelTimers.add(t);
      };
      if (nav.clipboard === undefined) return flash('Copy failed');
      nav.clipboard
        .writeText(loc.href)
        .then(() => flash('Copied'))
        .catch(() => flash('Copy failed'));
    });

  const openOwn = async (): Promise<void> => {
    const button = $('open-own');
    const signal = life.signal;
    button.disabled = true;
    try {
      const init = { method: 'POST', headers: JSON_HEADERS, body: OPEN_OWN_BODY };
      const answer = await requestJson(fetchImpl, '/api/v2/rooms', init, deadlineMs, signal);
      const roomId = answer.ok ? parseCreatedRoom(answer.body) : null;
      if (roomId === null) throw new Error('room not created');
      if (!signal.aborted && !disposed) navigate(buildPlayLink(roomId, { sfu: invite.sfu }));
    } catch {
      if (signal.aborted || disposed) return;
      button.disabled = false;
      $('closed-line').textContent = "Couldn't open a room just now. Try again in a moment.";
    }
  };

  const pause = (): void => {
    life.abort();
    stopPolling();
    stopHoldTimer();
    for (const timer of labelTimers) clearTimeout(timer);
    labelTimers.clear();
  };
  const startPolling = (): void => {
    if (disposed || invite.code === '' || !supported) return;
    shouldPoll = true;
    stopPolling();
    void refresh();
    if (!doc.hidden) poll = setInterval(() => void refresh(), opts.pollMs ?? POLL_INTERVAL_MS);
  };
  const onVis = (): void => {
    if (disposed) return;
    if (doc.hidden) {
      stopPolling();
      stopHoldTimer();
      return;
    }
    stopHoldTimer();
    resumeClock(holdClock, renderHold);
    resumeClock(seatClock, renderSeatReturn);
    if (!shouldPoll || invite.code === '' || !supported) return;
    startPolling();
  };
  const winTarget = typeof globalThis.addEventListener === 'function' ? globalThis : null;
  const target = opts.pageTarget === undefined ? winTarget : opts.pageTarget;
  const onPageShow = (ev: { readonly persisted?: boolean }): void => {
    if (disposed || ev.persisted !== true) return;
    pause();
    life = new AbortController();
    $('open-own').disabled = false;
    startPolling();
  };
  const handle: JoinHandle = {
    refresh,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      shouldPoll = false;
      pause();
      doc.removeEventListener?.('visibilitychange', onVis);
      target?.removeEventListener('pagehide', pause);
      target?.removeEventListener('pageshow', onPageShow);
    },
  };

  const app = detectInAppBrowser(nav.userAgent);
  if (app !== null) {
    $('inapp-text').textContent = inAppBannerText(app);
    $('inapp').hidden = false;
  }
  wireCopy($('inapp-copy'));
  wireCopy($('unsup-copy'));
  $('open-own').addEventListener('click', () => void openOwn());
  doc.addEventListener?.('visibilitychange', onVis);
  target?.addEventListener('pagehide', pause);
  target?.addEventListener('pageshow', onPageShow);

  if (invite.code === '' || !supported) {
    render(evaluateJoinState({ invite, room: null, supported, lookupFailed: false }));
    return handle;
  }
  startPolling();
  return handle;
}

if (typeof document !== 'undefined') {
  const start = (): void => {
    const fetchImpl = createDeferredRuntimeFetch();
    void mountJoinV2Dom(document, { fetchImpl });
    void mountSiteChrome({ doc: document, fetchImpl });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
