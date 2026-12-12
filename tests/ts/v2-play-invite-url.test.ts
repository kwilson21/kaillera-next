import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bindUnsupportedBrowserOverlay } from '../../web/play/browser-probe.ts';
import {
  copyTextWithDeadline,
  DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS,
  shareOrCopyInvite,
} from '../../web/play/clipboard.ts';
import { buildInviteLinks, buildInviteUrl, navigateToSpectate, tryBuildInviteUrl } from '../../web/play/invite-url.ts';
import { parsePlayLaunchParams } from '../../web/play/launch-params.ts';
import { createNoticesBinder } from '../../web/play/notices-binder.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';
import { reportCopyStatusToast } from '../../web/play/index.ts';

test('buildInviteUrl, tryBuildInviteUrl, navigateToSpectate, and buildInviteLinks target /join', () => {
  const playDefault = buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9' });
  const watchDefault = buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9', spectate: true });
  const playLivekit = buildInviteUrl({
    origin: 'https://kaillera.example',
    roomCode: 'Ab3Z9',
    sfuProvider: 'livekit',
  });
  const watchLivekit = buildInviteUrl({
    origin: 'https://kaillera.example',
    roomCode: 'Ab3Z9',
    spectate: true,
    sfuProvider: 'livekit',
  });

  assert.equal(playDefault, 'https://kaillera.example/join?room=Ab3Z9');
  assert.equal(watchDefault, 'https://kaillera.example/join?room=Ab3Z9&spectate=1');
  assert.equal(playLivekit, 'https://kaillera.example/join?room=Ab3Z9&sfu=livekit');
  assert.equal(watchLivekit, 'https://kaillera.example/join?room=Ab3Z9&spectate=1&sfu=livekit');
  assert.equal(
    buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9', sfuProvider: 'cloudflare-realtime' }),
    playDefault,
  );
  assert.equal(playDefault.includes('spectate='), false);
  assert.equal(playDefault.includes('game='), false);
  assert.equal(tryBuildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9' }), playDefault);
  assert.equal(tryBuildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'bad!' }), null);
  const nav: string[] = [];
  const u = { origin: 'https://kaillera.example', roomCode: 'Ab3Z9', sfuProvider: 'livekit' as const };
  assert.equal(navigateToSpectate({ ...u, navigate: (x) => nav.push(x) }), true);
  assert.deepEqual(nav, ['https://kaillera.example/play/play-v2.html?room=Ab3Z9&role=spectator&sfu=livekit']);

  const parsedPlay = parsePlayLaunchParams(new URL(playDefault).search);
  const parsedWatch = parsePlayLaunchParams(new URL(watchLivekit).search);
  assert.equal(parsedPlay.roomId, 'Ab3Z9');
  assert.equal(parsedPlay.role, 'player');
  assert.equal(parsedPlay.sfuProvider, 'cloudflare-realtime');
  assert.equal(parsedWatch.roomId, 'Ab3Z9');
  assert.equal(parsedWatch.role, 'spectator');
  assert.equal(parsedWatch.sfuProvider, 'livekit');

  const links = buildInviteLinks('https://kaillera.example', 'RM42', 'livekit');
  assert.deepEqual(links, {
    play: {
      url: 'https://kaillera.example/join?room=RM42&sfu=livekit',
      label: 'Play link',
      shareTitle: 'Join my game on Kaillera Next',
    },
    watch: {
      url: 'https://kaillera.example/join?room=RM42&spectate=1&sfu=livekit',
      label: 'Watch link',
      shareTitle: 'Watch my game on Kaillera Next',
    },
  });

  assert.throws(() => buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'ab' }), /Invalid room code/);
  assert.throws(
    () => buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'BAD/CODE' }),
    /Invalid room code/,
  );
});

test('copyTextWithDeadline invokes writeText synchronously and falls back on timeout, error, or missing API', async () => {
  assert.equal(DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS, 2_000);

  let calledSync = false;
  const copied: string[] = [];
  const pOk = copyTextWithDeadline('https://kaillera.example/join?room=RM42', {
    clipboard: {
      writeText: (txt) => {
        calledSync = txt === 'https://kaillera.example/join?room=RM42';
        return Promise.resolve();
      },
    },
    onCopied: (txt) => copied.push(txt),
  });
  assert.equal(calledSync, true, 'clipboard.writeText must run synchronously before any await');
  assert.equal(await pOk, true);
  assert.deepEqual(copied, ['https://kaillera.example/join?room=RM42']);

  const fallbacks: string[] = [];
  assert.equal(
    await copyTextWithDeadline('u1', { clipboard: null, onFallback: (t) => fallbacks.push(`missing:${t}`) }),
    false,
  );
  assert.equal(
    await copyTextWithDeadline('u2', {
      clipboard: { writeText: () => Promise.reject(new Error('denied')) },
      onFallback: (t) => fallbacks.push(`reject:${t}`),
    }),
    false,
  );
  assert.equal(
    await copyTextWithDeadline('u3', {
      clipboard: { writeText: () => new Promise<void>(() => {}) },
      timeoutMs: 15,
      onFallback: (t) => fallbacks.push(`timeout:${t}`),
    }),
    false,
  );
  assert.deepEqual(fallbacks, ['missing:u1', 'reject:u2', 'timeout:u3']);

  let [execCalls, removed] = [0, false];
  const area = { className: '', value: '', select: () => {}, remove: () => void (removed = true) };
  const copyBtn = Object.assign(new EventTarget(), { hidden: false, textContent: 'Copy link' });
  // SAFETY: minimal stand-in Document for execCommand('copy') and #unsupported-copy feedback tests.
  const fakeDoc = Object.assign(Object.create(null), {
    body: { appendChild: () => {} },
    createElement: () => area,
    execCommand: (c: string) => ((execCalls += c === 'copy' ? 1 : 0), true),
    getElementById: (id: string) => (id === PLAY_IDS.unsupportedCopy ? copyBtn : null),
  }) satisfies object as Document;
  assert.equal(await copyTextWithDeadline('u4', { clipboard: null, doc: fakeDoc }), true);
  assert.deepEqual([execCalls, removed, area.className], [1, true, 'sr-copy-area']);
  const shared: string[] = [];
  const entry = { url: 'https://kaillera.example/join?room=RM42', label: 'Play link', shareTitle: 'Join' };
  assert.equal(await shareOrCopyInvite(entry, { share: async (d) => void shared.push(d.url ?? '') }), true);
  const abort = () => Promise.reject(Object.assign(new Error('c'), { name: 'AbortError' }));
  assert.equal(await shareOrCopyInvite(entry, { share: abort, onShareFailed: () => assert.fail('Abort') }), false);
  assert.deepEqual(shared, [entry.url]);
  const ov = bindUnsupportedBrowserOverlay({ doc: fakeDoc, shareUrl: entry.url, clipboard: null });
  copyBtn.dispatchEvent(new Event('click'));
  await Promise.resolve();
  assert.equal(copyBtn.textContent, 'Copied!');
  ov.dispose();
});

test('Slice 4 toolbar enforces mutual exclusion, Escape/outside-click on More only, invite copy, and Leave', async () => {
  type FakeNode = {
    hidden: boolean;
    attrs: Map<string, string>;
    classes: Set<string>;
    classList: { toggle(t: string, f?: boolean): boolean };
    listeners: Map<string, Set<(ev: Event) => void>>;
    setAttribute(k: string, v: string): void;
    addEventListener(t: string, fn: (ev: Event) => void): void;
    removeEventListener(t: string, fn: (ev: Event) => void): void;
    dispatchEvent(ev: Event): boolean;
    dispatch(t: string, ev?: Partial<{ key: string; target: EventTarget }>): void;
  };
  const els = new Map<string, FakeNode>();
  const docListeners = new Map<string, Set<(ev: Event) => void>>();
  const mkEl = (): FakeNode => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const node: FakeNode = {
      hidden: false,
      attrs,
      classes,
      listeners,
      classList: {
        toggle: (t, f) => ((f ?? !classes.has(t)) ? (classes.add(t), true) : (classes.delete(t), false)),
      },
      setAttribute: (k, v) => attrs.set(k, v),
      addEventListener: (t, fn) => {
        const s = listeners.get(t) ?? new Set<(ev: Event) => void>();
        s.add(fn);
        listeners.set(t, s);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatchEvent: () => true,
      dispatch: (t, extra = {}) => {
        // SAFETY: synthetic Event carries target and optional key for unit-test dispatch.
        const ev = Object.assign(Object.create(null), { type: t, target: node, ...extra }) satisfies object as Event;
        for (const fn of listeners.get(t) ?? []) fn(ev);
      },
    };
    return node;
  };
  for (const id of Object.values(PLAY_IDS)) els.set(id, mkEl());
  const outside = mkEl();
  const dispatchDoc = (t: string, extra: Partial<{ key: string; target: EventTarget }>): void => {
    // SAFETY: synthetic Document event carries target/key for dismissal tests.
    const ev = Object.assign(Object.create(null), { type: t, target: outside, ...extra }) satisfies object as Event;
    for (const fn of docListeners.get(t) ?? []) fn(ev);
  };
  // SAFETY: minimal Document implementing getElementById and document-level keydown/click listeners.
  const doc = Object.assign(Object.create(null), {
    getElementById: (id: string) => els.get(id) ?? null,
    addEventListener: (t: string, fn: (ev: Event) => void) => {
      const s = docListeners.get(t) ?? new Set<(ev: Event) => void>();
      s.add(fn);
      docListeners.set(t, s);
    },
    removeEventListener: (t: string, fn: (ev: Event) => void) => docListeners.get(t)?.delete(fn),
  }) satisfies object as Document;

  const copied: string[] = [];
  const statuses: string[] = [];
  let left = 0;
  const binder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    origin: 'https://kaillera.example',
    roomCode: 'RM42',
    clipboard: {
      writeText: (txt) => {
        copied.push(txt);
        return Promise.resolve();
      },
    },
    onCopyStatus: (msg) => statuses.push(msg),
    onLeave: () => {
      left += 1;
    },
  });

  // Start playing (via solo/lobby -> loading -> playing) and verify mutual exclusion across toolbar overlays.
  binder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  binder.dispatch({ type: 'START_CLICK' });
  binder.dispatch({ type: 'CORE_READY' });
  assert.equal(binder.getState().screen, 'playing');

  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  assert.deepEqual(
    [els.get(PLAY_IDS.moreDropdown)?.hidden, els.get(PLAY_IDS.moreDropdown)?.attrs.get('aria-expanded')],
    [false, undefined],
  );
  assert.equal(els.get(PLAY_IDS.toolbarMore)?.attrs.get('aria-expanded'), 'true');

  // Opening #info-overlay automatically closes #more-dropdown (Invariant 5), and Escape does NOT swallow/close Info.
  els.get(PLAY_IDS.toolbarInfo)?.dispatch('click');
  assert.deepEqual([els.get(PLAY_IDS.infoOverlay)?.hidden, els.get(PLAY_IDS.moreDropdown)?.hidden], [false, true]);
  assert.equal(els.get(PLAY_IDS.toolbarMore)?.attrs.get('aria-expanded'), 'false');
  dispatchDoc('keydown', { key: 'Escape' });
  assert.equal(els.get(PLAY_IDS.infoOverlay)?.hidden, false, 'Escape must not close #info-overlay');

  // Re-open #more-dropdown -> closes #info-overlay; Escape and outside-click close #more-dropdown cleanly.
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  assert.deepEqual([els.get(PLAY_IDS.moreDropdown)?.hidden, els.get(PLAY_IDS.infoOverlay)?.hidden], [false, true]);
  dispatchDoc('keydown', { key: 'Escape' });
  assert.equal(els.get(PLAY_IDS.moreDropdown)?.hidden, true);
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  const moreEl = els.get(PLAY_IDS.moreDropdown);
  if (moreEl) dispatchDoc('click', { target: moreEl });
  assert.equal(els.get(PLAY_IDS.moreDropdown)?.hidden, false, 'inside click keeps #more-dropdown open');
  dispatchDoc('click', {});
  assert.equal(els.get(PLAY_IDS.moreDropdown)?.hidden, true, 'outside click closes #more-dropdown');

  // #copy-link toggles #v2-invite-menu; Play/Watch copy /join URLs with clean toasts and close dropdown.
  els.get(PLAY_IDS.copyLink)?.dispatch('click');
  assert.equal(els.get(PLAY_IDS.inviteMenu)?.hidden, false);
  els.get(PLAY_IDS.invitePlay)?.dispatch('click');
  assert.equal(els.get(PLAY_IDS.inviteMenu)?.hidden, true);
  els.get(PLAY_IDS.copyLink)?.dispatch('click');
  els.get(PLAY_IDS.inviteWatch)?.dispatch('click');
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  els.get(PLAY_IDS.sharePlay)?.dispatch('click');
  assert.equal(els.get(PLAY_IDS.moreDropdown)?.hidden, true);
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  els.get(PLAY_IDS.shareWatch)?.dispatch('click');
  assert.deepEqual(copied, [
    'https://kaillera.example/join?room=RM42',
    'https://kaillera.example/join?room=RM42&spectate=1',
    'https://kaillera.example/join?room=RM42',
    'https://kaillera.example/join?room=RM42&spectate=1',
  ]);
  await Promise.resolve();
  assert.deepEqual(statuses, ['Play link copied!', 'Watch link copied!', 'Play link copied!', 'Watch link copied!']);

  // Host Leave opens host-leave-dialog; guest Leave transitions back to lobby immediately.
  els.get(PLAY_IDS.toolbarLeave)?.dispatch('click');
  assert.deepEqual(
    [left, binder.getState().screen, binder.getState().activeDialog],
    [0, 'playing', PLAY_IDS.hostLeaveDialog],
  );
  binder.dispatch({ type: 'CLOSE_DIALOG' });
  binder.dispatch({ type: 'SET_ROLE', role: 'guest' });
  els.get(PLAY_IDS.toolbarLeave)?.dispatch('click');
  assert.equal(left, 1);
  assert.equal(binder.getState().screen, 'lobby');
  binder.dispose();

  const css = readFileSync(new URL('../../web/play/play-v2.css', import.meta.url), 'utf8');
  assert.match(css, /#toolbar\s*\{[^}]*z-index:\s*110;/);
  assert.match(css, /\.toast-message\s*\{[^}]*pointer-events:\s*auto;[^}]*user-select:\s*text;/);
  const html = readFileSync(new URL('../../web/play/play-v2.html', import.meta.url), 'utf8');
  const playCssIdx = html.indexOf('/static/play.css');
  const v2CssIdx = html.indexOf('/play/play-v2.css');
  assert.ok(playCssIdx >= 0 && v2CssIdx > playCssIdx, 'play-v2.html must load play-v2.css after play.css');
});

test('clipboard confirmation and fallback render visible toasts outside hidden #overlay during active play', async () => {
  interface DomNode {
    hidden: boolean;
    className: string;
    type: string;
    textContent: string;
    parentElement: DomNode | null;
    children: DomNode[];
    dataset: Record<string, string>;
    attrs: Map<string, string>;
    listeners: Map<string, Set<(ev: Event) => void>>;
    classList: { toggle(t: string, f?: boolean): boolean };
    setAttribute(k: string, v: string): void;
    append(...nodes: DomNode[]): void;
    appendChild(node: DomNode): DomNode;
    remove(): void;
    contains(other: DomNode | Node | null): boolean;
    addEventListener(t: string, fn: (ev: Event) => void): void;
    removeEventListener(t: string, fn: (ev: Event) => void): void;
    dispatch(t: string): void;
  }
  const els = new Map<string, DomNode>();
  const mkNode = (): DomNode => {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const node: DomNode = {
      hidden: false,
      className: '',
      type: '',
      textContent: '',
      parentElement: null,
      children: [],
      dataset: {},
      attrs,
      listeners,
      classList: { toggle: (t, f) => ((f ?? !classes.has(t)) ? (classes.add(t), true) : (classes.delete(t), false)) },
      setAttribute: (k, v) => attrs.set(k, v),
      append: (...nodes) => {
        for (const child of nodes) node.appendChild(child);
      },
      appendChild: (child) => {
        child.remove();
        child.parentElement = node;
        node.children.push(child);
        return child;
      },
      remove: () => {
        if (!node.parentElement) return;
        const idx = node.parentElement.children.indexOf(node);
        if (idx >= 0) node.parentElement.children.splice(idx, 1);
        node.parentElement = null;
      },
      contains: (other) => node === other || node.children.some((c) => c.contains(other)),
      addEventListener: (t, fn) => {
        const s = listeners.get(t) ?? new Set<(ev: Event) => void>();
        s.add(fn);
        listeners.set(t, s);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatch: (t) => {
        // SAFETY: synthetic click Event for toast/toolbar trigger verification.
        const ev = Object.assign(Object.create(null), { type: t, target: node }) satisfies object as Event;
        for (const fn of listeners.get(t) ?? []) fn(ev);
      },
    };
    return node;
  };
  for (const id of Object.values(PLAY_IDS)) els.set(id, mkNode());
  const overlayEl = els.get(PLAY_IDS.overlay);
  const roomNoticesEl = els.get(PLAY_IDS.roomNotices);
  const floatingNoticesEl = els.get(PLAY_IDS.floatingNotices);
  const toastStackEl = els.get(PLAY_IDS.toastContainer);
  assert.ok(overlayEl && roomNoticesEl && floatingNoticesEl && toastStackEl);
  overlayEl.appendChild(roomNoticesEl);
  roomNoticesEl.appendChild(toastStackEl);

  // SAFETY: synthetic Document backing noticesBinder + shellBinder DOM integration test.
  const doc = Object.assign(Object.create(null), {
    body: mkNode(),
    activeElement: null,
    fullscreenElement: null,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: () => mkNode(),
    addEventListener: () => {},
    removeEventListener: () => {},
  }) satisfies object as Document;

  const noticesBinder = createNoticesBinder({ doc, toastDurationMs: () => 5_000 });
  noticesBinder.placeNotices(true);
  assert.equal(toastStackEl.parentElement, roomNoticesEl);

  const statusMessages: string[] = [];
  const okBinder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    origin: 'https://kaillera.example',
    roomCode: 'RM42',
    sfuProvider: 'livekit',
    clipboard: { writeText: () => Promise.resolve() },
    onCopyStatus: (msg) => reportCopyStatusToast(msg, (s) => statusMessages.push(s), noticesBinder),
    onScreenChange: (_screen, inLobby) => noticesBinder.placeNotices(inLobby),
  });

  okBinder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  okBinder.dispatch({ type: 'START_CLICK' });
  okBinder.dispatch({ type: 'CORE_READY' });
  assert.equal(overlayEl.hidden, true, '#overlay must be hidden during active play');
  assert.equal(toastStackEl.parentElement, floatingNoticesEl, '#toast-container must dock outside hidden #overlay');

  els.get(PLAY_IDS.copyLink)?.dispatch('click');
  els.get(PLAY_IDS.invitePlay)?.dispatch('click');
  await Promise.resolve();
  assert.equal(toastStackEl.children.length, 1);
  assert.equal(toastStackEl.children[0]?.dataset.tone, 'info');
  assert.equal(toastStackEl.children[0]?.children[0]?.textContent, 'Play link copied!');

  okBinder.dispose();
  const fallbackBinder = createShellBinder({
    doc,
    localPid: 'p0',
    soloRequested: false,
    debugUi: false,
    origin: 'https://kaillera.example',
    roomCode: 'RM42',
    sfuProvider: 'livekit',
    clipboard: null,
    onCopyStatus: (msg) => reportCopyStatusToast(msg, (s) => statusMessages.push(s), noticesBinder),
    onScreenChange: (_screen, inLobby) => noticesBinder.placeNotices(inLobby),
  });
  fallbackBinder.dispatch({ type: 'SET_ROSTER', playerCount: 1, readyCount: 1, ownRomHashed: true, romSharing: false });
  fallbackBinder.dispatch({ type: 'START_CLICK' });
  fallbackBinder.dispatch({ type: 'CORE_READY' });
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  els.get(PLAY_IDS.shareWatch)?.dispatch('click');
  await Promise.resolve();

  assert.equal(overlayEl.hidden, true);
  assert.equal(toastStackEl.parentElement, floatingNoticesEl);
  assert.equal(toastStackEl.children.length, 1);
  assert.equal(toastStackEl.children[0]?.dataset.tone, 'warn');
  assert.match(
    toastStackEl.children[0]?.children[0]?.textContent ?? '',
    /Copy watch link: https:\/\/kaillera\.example\/join\?room=RM42&spectate=1&sfu=livekit/,
  );
  assert.equal(statusMessages.length, 2);

  fallbackBinder.dispose();
  noticesBinder.dispose();
});
