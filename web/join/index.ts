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
  type RoomLookup,
} from './join-io.ts';

import {
  buildPlayLink,
  detectInAppBrowser,
  evaluateJoinState,
  inAppBannerText,
  parseInviteParams,
  type JoinState,
} from './join-model.ts';

const COPY_LABEL_MS = 2_000;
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
  const deadlineMs = opts.deadlineMs ?? REQUEST_DEADLINE_MS;
  const invite = parseInviteParams(loc.search);
  const supported = opts.supported ?? browserSupported();
  let life = new AbortController();
  const labelTimers = new Set<ReturnType<typeof setTimeout>>();
  let poll: ReturnType<typeof setInterval> | null = null;
  let seq = 0;
  let shown = false;
  let disposed = false;

  const stopPolling = (): void => {
    if (poll !== null) clearInterval(poll);
    poll = null;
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

  const refresh = async (): Promise<void> => {
    const mine = ++seq;
    const signal = life.signal;
    let room: RoomLookup | null = null;
    let failed = false;
    try {
      const answer = await requestJson(fetchImpl, `/room/${invite.code}`, {}, deadlineMs, signal);
      if (answer.status !== 404) {
        room = answer.ok ? parseRoomLookup(answer.body) : null;
        failed = room === null;
      }
    } catch {
      failed = true;
    }
    if (signal.aborted || disposed || mine !== seq) return;
    if (failed && shown) return; // keep what the visitor already sees until the server answers again
    const state = evaluateJoinState({ invite, room, supported, lookupFailed: failed });
    render(state);
    shown = !failed;
    if (!state.polling) stopPolling();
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
    for (const timer of labelTimers) clearTimeout(timer);
    labelTimers.clear();
  };
  const startPolling = (): void => {
    if (disposed || invite.code === '' || !supported) return;
    stopPolling();
    void refresh();
    poll = setInterval(() => void refresh(), opts.pollMs ?? POLL_INTERVAL_MS);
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
      pause();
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
    void mountJoinV2Dom(document);
    void mountSiteChrome({ doc: document });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
