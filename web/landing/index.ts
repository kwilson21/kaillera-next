import { createRuntimeFetch, loadOptionalRuntimeConfig } from '../site/runtime-config.ts';
import { mountSiteChrome } from '../site/site-chrome.ts';
import { openCreateRoomDialog } from './create-room-dialog.ts';
import { createBoardRenderer, createHostReturnController } from './landing-board.ts';
import {
  buildHelloD00dOverlay,
  createRoom,
  createSafeStorage,
  fetchJson,
  IDS,
  wrapBrowserDocument,
  type LandingDocument,
  type LandingEl,
  type LandingEvent,
  type LandingFetch,
  type LandingHandle,
  type LandingOptions,
  type SafeStore,
} from './landing-io.ts';
import {
  asksForStats,
  buildPlayUrl,
  codeFromInput,
  decodeBoardRooms,
  decodePublicStats,
  HOST_RETURN_PREFIX,
  isVideoId,
  MARKS,
  markIndexFor,
  newVisitor,
  nextMarkIndex,
  parseSfuChoice,
  PLAYER_RETURN_PREFIX,
  pollDelay,
  refreshesOnReturn,
  REQUEST_DEADLINE_MS,
  savedVisitor,
  SHOTS,
  stateAfterFailedList,
  stickPose,
  stillAt,
  stopsPollingForIdle,
  type BoardRoom,
  type PublicStats,
} from './landing-model.ts';

const MARK_FADE_MS = 300;
const HELLO_KEY_DELAY_MS = 100;
const CREATE_ERROR_TOAST_MS = 4_000;
const CREATE_ERROR_MESSAGE = "Couldn't open a room just now. Try again in a moment.";

export function mountLandingV2Dom(doc: LandingDocument, opts: LandingOptions = {}): LandingHandle | null {
  const els = new Map<string, LandingEl>();
  for (const id of IDS) {
    const found = doc.getElementById(id);
    if (found === null) return null;
    els.set(id, found);
  }
  const $ = (id: string): LandingEl => {
    const found = els.get(id);
    if (found === undefined) throw new Error(`missing #${id}`);
    return found;
  };

  const loc = opts.location ?? globalThis.location ?? { origin: '', search: '', href: '' };
  const fetchImpl: LandingFetch = opts.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const navigate = opts.navigate ?? ((url: string): void => globalThis.location.assign(url));
  const storage: SafeStore = opts.storage ?? createSafeStorage(globalThis);
  const now = opts.now ?? (() => Date.now());
  const random = opts.random ?? (() => Math.random());
  const deadlineMs = opts.deadlineMs ?? REQUEST_DEADLINE_MS;
  const api = doc.querySelector('meta[name="kn-api"]')?.getAttribute('content') ?? '';
  const frameApi = api || opts.apiOrigin || '';
  const sfu = parseSfuChoice(loc.search);
  const reduce =
    opts.reducedMotion ??
    (typeof globalThis.matchMedia === 'function'
      ? globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false);
  const winTarget = typeof globalThis.addEventListener === 'function' ? globalThis : null;
  const pageTarget = opts.pageTarget === undefined ? winTarget : opts.pageTarget;

  let life = new AbortController();
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const extraTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeToasts = new Set<LandingEl>();
  let pollCount = 0;
  let lastStats: PublicStats | null = null;
  let refreshSeq = 0;
  let statsSeq = 0;
  let boardSeq = 0;
  let lastInteraction = now();
  let idleStopped = false;
  let disposed = false;

  const later = (fn: () => void, ms: number): void => {
    const id = setTimeout(() => {
      extraTimers.delete(id);
      if (!disposed) fn();
    }, ms);
    extraTimers.add(id);
  };
  const mk = (tag: string, cls?: string | null, text?: string | null): LandingEl => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const showErrorToast = (message: string): void => {
    if (disposed || !doc.body) return;
    for (const prev of activeToasts) prev.remove();
    activeToasts.clear();
    const toast = mk('div', 'kn-site-toast kn-site-toast-error', message);
    toast.setAttribute('role', 'status');
    doc.body.append(toast);
    activeToasts.add(toast);
    later(() => {
      activeToasts.delete(toast);
      toast.remove();
    }, CREATE_ERROR_TOAST_MS);
  };

  const board = createBoardRenderer({ doc, $, api, frameApi, sfu, reduce, now, later });
  $('host-timeout-notice').hidden = new URLSearchParams(loc.search).get('roomEnded') !== 'host-timeout';
  const hostReturns = createHostReturnController({
    doc,
    container: $('host-returns'),
    storage,
    fetchImpl,
    api,
    sfu,
    originHref: loc.href,
    origin: loc.origin,
    deadlineMs,
    getSignal: () => life.signal,
    isDisposed: () => disposed,
  });

  const stopPollTimer = (): void => {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
  };
  const schedule = (): void => {
    stopPollTimer();
    if (disposed || life.signal.aborted) return;
    const hidden = Boolean(doc.hidden);
    if (stopsPollingForIdle(hidden, now(), lastInteraction)) {
      idleStopped = true;
      return;
    }
    const delay = hidden ? (opts.pollHiddenMs ?? pollDelay(true)) : (opts.pollMs ?? pollDelay(false));
    pollTimer = setTimeout(() => void refresh(false), delay);
  };
  const refresh = async (fresh = false): Promise<void> => {
    if (disposed) return;
    const seq = ++refreshSeq;
    const signal = life.signal;
    if (fresh) pollCount = 0;
    const refreshDetails = asksForStats(pollCount++);
    hostReturns.check();
    const statsReq = refreshDetails
      ? fetchJson(fetchImpl, `${api}/api/stats/public`, { cache: 'no-store' }, deadlineMs, signal)
          .then((ans) => {
            if (seq < statsSeq) return;
            if (!ans.ok) throw new Error(`HTTP ${ans.status}`);
            const parsed = decodePublicStats(ans.body);
            if (!parsed) throw new Error('bad stats');
            statsSeq = seq;
            lastStats = parsed;
          })
          .catch(() => {
            if (seq < statsSeq) return;
            statsSeq = seq;
            pollCount = 0;
            lastStats = null;
          })
      : Promise.resolve();
    let rooms: BoardRoom[];
    try {
      const ans = await fetchJson(fetchImpl, `${api}/list`, { cache: 'no-store' }, deadlineMs, signal);
      if (!ans.ok) throw new Error(`HTTP ${ans.status}`);
      rooms = decodeBoardRooms(ans.body);
    } catch {
      if (signal.aborted || disposed || seq < boardSeq) return;
      const next = stateAfterFailedList(board.getState());
      if (next !== board.getState()) board.setState(next);
      schedule();
      return;
    }
    await statsReq;
    if (signal.aborted || disposed || seq < boardSeq) return;
    boardSeq = seq;
    try {
      board.render(rooms, lastStats);
    } finally {
      schedule();
    }
  };
  const onInteract = (): void => {
    lastInteraction = now();
    if (idleStopped) {
      idleStopped = false;
      void refresh(true);
    }
  };
  const resumeBoard = (restartLoading = false): void => {
    const hidden = Boolean(doc.hidden);
    const state = board.getState();
    if (!refreshesOnReturn(hidden, state) && !(restartLoading && !hidden && state === 'loading')) return;
    lastInteraction = now();
    idleStopped = false;
    stopPollTimer();
    void refresh(true);
  };
  const onVisibilityChange = (): void => resumeBoard();

  const createBtn = $('create-btn');
  const joinBtn = $('join-btn');
  const watchBtn = $('watch-btn');
  const codeInput = $('room-code');
  const codeLink = $('code-link');
  const codeBox = $('code-box');
  const needCode = (): void => {
    codeInput.focus?.();
    codeInput.classList.remove('shake');
    void codeInput.offsetWidth;
    codeInput.classList.add('shake');
  };
  const go = (btn: LandingEl, url: string): void => {
    btn.disabled = true;
    navigate(url);
  };

  let closeCreateDialog: (() => void) | null = null;
  createBtn.addEventListener('click', () => {
    closeCreateDialog?.();
    closeCreateDialog = openCreateRoomDialog(doc, {
      onSubmit: (choice) => {
        closeCreateDialog = null;
        createBtn.disabled = true;
        const signal = life.signal;
        void createRoom(fetchImpl, api, sfu, deadlineMs, signal, choice, storage)
          .then((url) => {
            if (!signal.aborted && !disposed) navigate(url);
          })
          .catch(() => {
            if (signal.aborted || disposed) return;
            createBtn.disabled = false;
            showErrorToast(CREATE_ERROR_MESSAGE);
          });
      },
      onCancel: () => {
        closeCreateDialog = null;
      },
    });
  });
  const submitCode = (btn: LandingEl, spectate: boolean): void => {
    const code = codeFromInput(codeInput.value ?? '');
    if (code) go(btn, `${api}${buildPlayUrl(code, { spectate, sfu })}`);
    else needCode();
  };
  joinBtn.addEventListener('click', () => submitCode(joinBtn, false));
  watchBtn.addEventListener('click', () => submitCode(watchBtn, true));
  codeInput.addEventListener('keydown', (e: LandingEvent) => {
    if (e.key === 'Enter') joinBtn.click?.();
  });
  codeInput.addEventListener('animationend', () => codeInput.classList.remove('shake'));
  codeLink.addEventListener('click', () => {
    codeBox.classList.add('open');
    codeLink.setAttribute('aria-expanded', 'true');
    codeLink.hidden = true;
    codeInput.focus?.();
  });

  let closeHello: (() => void) | null = null;
  codeInput.addEventListener('input', () => {
    if ((codeInput.value ?? '').toUpperCase() !== 'HELLO') return;
    codeInput.value = '';
    const overlay = buildHelloD00dOverlay(doc);
    const close = (): void => {
      overlay.remove();
      doc.removeEventListener('keydown', close);
      closeHello = null;
    };
    closeHello = close;
    overlay.addEventListener('click', close);
    doc.body?.append(overlay);
    later(() => {
      if (closeHello === close) doc.addEventListener('keydown', close);
    }, HELLO_KEY_DELAY_MS);
  });

  const visitorSeed = (): string => {
    try {
      const saved = savedVisitor(storage.get('localStorage', 'kn-visitor'));
      if (saved) return saved;
      const v = newVisitor(random());
      storage.set('localStorage', 'kn-visitor', v);
      return v;
    } catch {
      return 'anon';
    }
  };
  const initStick = (svg: LandingEl): void => {
    const cap = svg.querySelector('.cap');
    const ring = svg.querySelector('.ring');
    const dots = Array.from(svg.querySelectorAll('.cd'));
    if (!cap || !ring) return;
    const move = (e: LandingEvent): void => {
      if (typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return;
      const r = svg.getBoundingClientRect();
      const sc = r.width > 0 ? 32 / r.width : 1;
      const pose = stickPose((e.clientX - r.left) * sc, (e.clientY - r.top) * sc);
      svg.classList.add('dragging');
      cap.setAttribute('transform', `translate(${pose.dx} ${pose.dy})`);
      for (const c of dots) c.setAttribute('stroke-opacity', c.getAttribute('data-dir') === pose.dir ? '1' : '0');
    };
    const leave = (): void => {
      svg.classList.remove('dragging');
      cap.setAttribute('transform', 'translate(0 0)');
      for (const c of dots) c.setAttribute('stroke-opacity', '0');
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerleave', leave);
    svg.addEventListener('pointerup', leave);
    svg.addEventListener('pointerdown', (e: LandingEvent) => {
      move(e);
      ring.classList.remove('fire');
      void ring.getBoundingClientRect();
      ring.classList.add('fire');
    });
  };
  const hdr = $('hdr-mark');
  const tpl = $('marks');
  let markIdx = markIndexFor(now(), visitorSeed());
  const showMark = (i: number): void => {
    const name = MARKS[i] ?? 'letters';
    hdr.replaceChildren();
    hdr.classList.toggle('wide', name === 'ko');
    const src = (tpl.content ?? tpl).querySelector(`[data-mark="${name}"]`);
    if (!src) return;
    const svg = src.cloneNode(true);
    svg.setAttribute('focusable', 'false');
    hdr.append(svg);
    if (name === 'stick') initStick(svg);
    if (reduce) {
      svg.setCurrentTime?.(stillAt(name));
      svg.pauseAnimations?.();
    }
  };
  $('name').addEventListener('click', (e: LandingEvent) => {
    if (e.target?.closest('[data-mark="stick"]')) return;
    markIdx = nextMarkIndex(markIdx);
    if (reduce) {
      showMark(markIdx);
      return;
    }
    hdr.classList.add('fade');
    later(() => {
      showMark(markIdx);
      hdr.classList.remove('fade');
    }, MARK_FADE_MS);
  });
  showMark(markIdx);

  const shots = $('shots');
  for (const shot of SHOTS) {
    const img = mk('img');
    img.setAttribute('src', shot.src);
    img.setAttribute('width', String(shot.w));
    img.setAttribute('height', String(shot.h));
    img.setAttribute('alt', shot.alt);
    if (shot.w > shot.h * 2) img.classList.add('wide');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    shots.append(img);
  }
  for (const box of Array.from(doc.querySelectorAll('.lite'))) {
    const id = box.getAttribute('data-video') ?? undefined;
    if (!isVideoId(id)) continue;
    box.hidden = false;
    const poster = box.getAttribute('data-poster');
    const title = box.getAttribute('data-title') ?? 'Video';
    const length = box.getAttribute('data-length') ?? '';
    const nodes: LandingEl[] = [];
    if (poster) {
      const pImg = mk('img', 'lite-poster');
      pImg.setAttribute('src', poster);
      pImg.setAttribute('alt', '');
      pImg.setAttribute('decoding', 'async');
      pImg.setAttribute('loading', 'lazy');
      nodes.push(pImg);
    }
    const btn = mk('button', null, '▶');
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-label', `Play video: ${title}, ${length}`);
    nodes.push(btn, mk('span', 'cap', `${title} · ${length}`));
    box.append(...nodes);
    btn.addEventListener('click', () => {
      const frame = mk('iframe');
      frame.setAttribute('src', `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&cc_load_policy=1`);
      frame.setAttribute('title', title);
      frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
      frame.setAttribute('allowfullscreen', '');
      box.replaceChildren(frame);
    });
  }
  const media = $('how-media');
  if (media.querySelector('.shots img, .lite:not([hidden])')) media.hidden = false;

  const onPageHide = (): void => {
    life.abort();
    stopPollTimer();
    hostReturns.stopTimer();
    for (const id of extraTimers) clearTimeout(id);
    extraTimers.clear();
    for (const toast of activeToasts) toast.remove();
    activeToasts.clear();
  };
  const onPageShow = (ev: { readonly persisted?: boolean }): void => {
    if (disposed || ev.persisted !== true) return;
    onPageHide();
    life = new AbortController();
    createBtn.disabled = false;
    joinBtn.disabled = false;
    watchBtn.disabled = false;
    codeInput.disabled = false;
    resumeBoard(true);
  };
  const onStorage = (ev: { readonly key?: string | null }): void => {
    if (ev.key == null || ev.key.startsWith(HOST_RETURN_PREFIX) || ev.key.startsWith(PLAYER_RETURN_PREFIX)) {
      hostReturns.check();
    }
  };
  const interactEvents = ['pointerdown', 'keydown', 'scroll', 'touchstart'] as const;
  for (const ev of interactEvents) pageTarget?.addEventListener(ev, onInteract, { passive: true });
  pageTarget?.addEventListener('pagehide', onPageHide);
  pageTarget?.addEventListener('pageshow', onPageShow);
  pageTarget?.addEventListener('storage', onStorage);
  doc.addEventListener('visibilitychange', onVisibilityChange);

  hostReturns.check();
  void refresh(false);

  return {
    refresh,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      onPageHide();
      closeHello?.();
      closeCreateDialog?.();
      for (const ev of interactEvents) pageTarget?.removeEventListener(ev, onInteract);
      pageTarget?.removeEventListener('pagehide', onPageHide);
      pageTarget?.removeEventListener('pageshow', onPageShow);
      pageTarget?.removeEventListener('storage', onStorage);
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}

if (typeof document !== 'undefined') {
  const start = async (): Promise<void> => {
    const baseFetch = globalThis.fetch.bind(globalThis);
    const runtimeConfig = await loadOptionalRuntimeConfig(baseFetch);
    const fetchImpl = createRuntimeFetch(baseFetch, runtimeConfig);
    void mountLandingV2Dom(wrapBrowserDocument(document), {
      fetchImpl,
      apiOrigin: runtimeConfig.apiOrigin,
    });
    void mountSiteChrome({ doc: document, fetchImpl });
  };
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () => void start(), { once: true });
  else void start();
}
