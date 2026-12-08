import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { copyTextWithDeadline, DEFAULT_CLIPBOARD_COPY_TIMEOUT_MS } from '../../web/play/clipboard.ts';
import { buildInviteLinks, buildInviteUrl } from '../../web/play/invite-url.ts';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { createShellBinder } from '../../web/play/shell-binder.ts';

test('buildInviteUrl and buildInviteLinks match /join?room=CODE[&spectate=1] with no game param', () => {
  assert.equal(
    buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9' }),
    'https://kaillera.example/join?room=Ab3Z9',
  );
  assert.equal(
    buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9', spectate: true }),
    'https://kaillera.example/join?room=Ab3Z9&spectate=1',
  );
  assert.equal(
    buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9', spectate: false }).includes('spectate'),
    false,
  );
  assert.equal(buildInviteUrl({ origin: 'https://kaillera.example', roomCode: 'Ab3Z9' }).includes('game='), false);

  const links = buildInviteLinks('https://kaillera.example', 'RM42');
  assert.deepEqual(links, {
    play: {
      url: 'https://kaillera.example/join?room=RM42',
      label: 'Play link',
      shareTitle: 'Join my game on Kaillera Next',
    },
    watch: {
      url: 'https://kaillera.example/join?room=RM42&spectate=1',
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

  // Copy link + Share Play/Watch invoke synchronous clipboard with /join URLs and close dropdown.
  els.get(PLAY_IDS.copyLink)?.dispatch('click');
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  els.get(PLAY_IDS.sharePlay)?.dispatch('click');
  assert.equal(els.get(PLAY_IDS.moreDropdown)?.hidden, true);
  els.get(PLAY_IDS.toolbarMore)?.dispatch('click');
  els.get(PLAY_IDS.shareWatch)?.dispatch('click');
  assert.deepEqual(copied, [
    'https://kaillera.example/join?room=RM42',
    'https://kaillera.example/join?room=RM42',
    'https://kaillera.example/join?room=RM42&spectate=1',
  ]);
  await Promise.resolve();
  assert.equal(statuses.length, 3);

  // Leave transitions back to lobby.
  els.get(PLAY_IDS.toolbarLeave)?.dispatch('click');
  assert.equal(left, 1);
  assert.equal(binder.getState().screen, 'lobby');
  binder.dispose();

  const css = readFileSync(new URL('../../web/play/play-v2.css', import.meta.url), 'utf8');
  assert.match(css, /#toolbar\s*\{[^}]*z-index:\s*110;/);
});
