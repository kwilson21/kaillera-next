import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import {
  categoryOf,
  detectPage,
  fabHidden,
  FEEDBACK_CONTEXT_MAX_CHARS,
  feedbackPayload,
  gatherContext,
  isGamePage,
  placeholderFor,
  promptInLobby,
  shouldShowIntroCallout,
  submitToast,
  validateFeedbackForm,
} from '../../web/site/feedback-model.ts';
import {
  buildAboutView,
  buildChangelogView,
  dedicationLine,
  formatVersionLabel,
  parseChangelogJson,
  parseVersionJson,
} from '../../web/site/site-model.ts';
import { guardAction, mismatchLine, POLL_INTERVAL_MS, startVersionGuard } from '../../web/site/version-guard.ts';

const flushMicrotasks = async (n = 6): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

describe('web/site/ models & version guard', () => {
  it('formats version labels, dedication lines, About view, and sorts changelog newest-first', () => {
    assert.equal(formatVersionLabel('0.21.0'), 'v0.21.0');
    assert.equal(formatVersionLabel(null), '');
    assert.equal(dedicationLine('0.21.0'), "v0.21.0 — Agent's Version");
    assert.equal(dedicationLine('0.99.0'), null);
    assert.equal(buildAboutView('0.21.0').lineage.length, 12);
    assert.equal(parseVersionJson('{"version":"1.2.3"}')?.version, '1.2.3');
    assert.equal(parseVersionJson('{bad'), null);
    assert.equal(parseChangelogJson('[{"version":"1.0.0"}]'), null);

    const view = buildChangelogView([
      { version: '0.20.0', date: '2026-04-01', changes: [{ type: 'fix', message: 'older' }] },
      { version: '0.21.0', date: '2026-04-02', changes: [{ type: 'feat', message: 'newer' }] },
    ]);
    assert.deepEqual(
      view.map((r) => [r.version, r.expandedByDefault]),
      [
        ['0.21.0', true],
        ['0.20.0', false],
      ],
    );
    assert.equal(view[0]?.changes[0]?.prefix, '+');
    assert.equal(view[1]?.changes[0]?.prefix, '•');
  });

  it('validates feedback form, bounded context (<= 4096 chars), page detection, and toast strings', () => {
    assert.equal(categoryOf('bug'), 'bug');
    assert.equal(categoryOf('invalid'), null);
    assert.match(placeholderFor('feature'), /like to see/);
    assert.equal(detectPage('/play/play-v2.html', '?room=ABC'), PLAY_IDS.game);
    assert.equal(detectPage('/join', '?room=ABC'), 'lobby');
    assert.equal(detectPage('/privacy', ''), 'home');
    assert.equal(isGamePage('/play/play-v2.html'), true);

    assert.equal(validateFeedbackForm({ category: null, message: '   ', email: '', trap: '' }).valid, false);
    const hp = validateFeedbackForm({ category: 'bug', message: 'hi', email: '', trap: 'bot' });
    assert.deepEqual([hp.valid, hp.honeypotTriggered], [true, true]);

    const huge = gatherContext({
      href: 'https://kn.test/play?x=' + 'a'.repeat(600),
      pathname: '/play/play-v2.html',
      search: '?room=RM1&mode=rollback',
      userAgent: 'UA',
      now: 123,
      playerName: 'Fox',
      session: {
        roomCode: 'RM1',
        matchId: 'RM1-2',
        playerSlot: 0,
        peerCount: 1,
        peerStates: { p2: 'connected' },
        sessionStats: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v'.repeat(300)])),
      },
    });
    assert.ok(JSON.stringify(huge).length <= FEEDBACK_CONTEXT_MAX_CHARS);
    assert.equal(huge.roomCode, 'RM1');
    assert.equal(huge.matchId, 'RM1-2');

    const payload = feedbackPayload({ category: 'bug', message: ' desync ', email: '', trap: '' }, huge);
    assert.deepEqual(
      [payload.category, payload.message, payload.email, payload.company_fax],
      ['bug', 'desync', null, ''],
    );
    assert.equal(submitToast(201, true), 'Thanks for your feedback!');
    assert.equal(submitToast(429, false), 'Please wait before submitting again');
    assert.equal(submitToast(500, false), 'Submission failed, please try again');
    assert.equal(fabHidden(true, false, false), true);
    assert.equal(fabHidden(false, true, true), true);
    assert.equal(promptInLobby(true, true), true);
    assert.equal(shouldShowIntroCallout(false, null), true);
  });

  it('version guard polls, checks visibility/focus, defers during active match, and reloads when idle', async (t: TestContext) => {
    assert.equal(POLL_INTERVAL_MS, 60_000);
    assert.equal(guardAction('1.0', '1.0', '', true, false), 'nothing');
    assert.equal(
      mismatchLine('1.0', '2.0', 'waiting-for-idle'),
      'VERSION-MISMATCH page=1.0 server=2.0 action=waiting-for-idle',
    );

    const docListeners = new Map<string, Set<() => void>>();
    const targetListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    const warns: string[] = [];
    const reports: string[] = [];
    let matchActive = true;
    let reloads = 0;

    const guard = startVersionGuard({
      doc: {
        get hidden() {
          return hidden;
        },
        querySelector: (sel) => (sel === 'meta[name="kn-asset-version"]' ? { getAttribute: () => '1.0.0' } : null),
        addEventListener: (type, fn) => {
          const set = docListeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          docListeners.set(type, set);
        },
        removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
      },
      location: { href: 'https://kn.test/', reload: () => (reloads += 1) },
      eventTarget: {
        addEventListener: (type, fn) => {
          const set = targetListeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          targetListeners.set(type, set);
        },
        removeEventListener: (type, fn) => targetListeners.get(type)?.delete(fn),
      },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })) satisfies typeof fetch,
      reloadDelayMs: 5,
      isMatchActive: () => matchActive,
      warn: (m) => warns.push(m),
      onMismatch: (r) => reports.push(r.action),
    });
    t.after(() => guard.dispose());

    await flushMicrotasks();
    assert.equal(reloads, 0);
    assert.deepEqual(reports, ['waiting-for-idle']);
    assert.match(warns[0] ?? '', /VERSION-MISMATCH page=1\.0\.0 server=2\.0\.0 action=waiting-for-idle/);

    for (const fn of targetListeners.get('focus') ?? []) fn();
    await flushMicrotasks();
    assert.equal(reloads, 0);
    assert.equal(reports.length, 1);

    matchActive = false;
    hidden = false;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(reloads, 1);
    assert.deepEqual(reports, ['waiting-for-idle', 'reload-on-idle']);
  });

  it('version guard aborts stalled fetches at fetchTimeoutMs and tolerates throwing callbacks', async (t: TestContext) => {
    const signals: AbortSignal[] = [];
    let reloads = 0;
    const guard = startVersionGuard({
      doc: {
        hidden: false,
        querySelector: () => ({ getAttribute: () => '1.0.0' }),
      },
      location: { href: 'https://kn.test/', reload: () => (reloads += 1) },
      eventTarget: null,
      fetchTimeoutMs: 15,
      reloadDelayMs: 5,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }) satisfies typeof fetch,
    });
    t.after(() => guard.dispose());

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(signals.length >= 1 && signals.every((s) => s.aborted));
    assert.equal(reloads, 0);

    // Throwing isMatchActive & throwing onMismatch never block reload recovery.
    let safeReloads = 0;
    const resilient = startVersionGuard({
      doc: { hidden: false, querySelector: () => ({ getAttribute: () => '1.0.0' }) },
      location: { href: 'https://kn.test/', reload: () => (safeReloads += 1) },
      eventTarget: null,
      reloadDelayMs: 5,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 })) satisfies typeof fetch,
      isMatchActive: () => {
        throw new Error('boom');
      },
      onMismatch: () => {
        throw new Error('report boom');
      },
      warn: () => {},
    });
    t.after(() => resilient.dispose());
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(safeReloads, 1);

    // Missing meta tag is a clean no-op.
    const noop = startVersionGuard({ doc: { querySelector: () => null }, eventTarget: null });
    assert.equal(await noop.checkNow(), 'nothing');
    noop.dispose();
  });

  it('checks kn-asset-commit mismatches/fallbacks and PR5B HTML meta/markup contracts', async (t: TestContext) => {
    const runVg = async (c: string | null, srv: { version: string; commit?: string }) => {
      let [reloads, act] = [0, 'nothing'];
      const qs = (s: string) =>
        s.includes('version') ? { getAttribute: () => '1.0.0' } : c !== null ? { getAttribute: () => c } : null;
      const fetchImpl = (async () => new Response(JSON.stringify(srv), { status: 200 })) satisfies typeof fetch;
      const doc = { hidden: false, querySelector: qs };
      const location = { href: 'https://kn.test/', reload: () => (reloads += 1) };
      const o = { doc, location, eventTarget: null, reloadDelayMs: 5, fetchImpl };
      const g = startVersionGuard({ ...o, onMismatch: (r) => (act = r.action), warn: () => {} });
      t.after(() => g.dispose());
      await new Promise((r) => setTimeout(r, 15));
      return [act, reloads] as const;
    };
    assert.deepEqual(await runVg('aaa111', { version: '1.0.0', commit: 'bbb222' }), ['reload', 1]);
    assert.deepEqual(await runVg('aaa111', { version: '1.0.0', commit: 'aaa111' }), ['nothing', 0]);
    assert.deepEqual(await runVg(null, { version: '1.0.0', commit: 'bbb222' }), ['nothing', 0]);
    assert.deepEqual(await runVg('__KN_ASSET_COMMIT__', { version: '2.0.0', commit: 'bbb222' }), ['reload', 1]);

    const rd = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
    for (const rel of ['landing/landing', 'join/join', 'play/play', 'site/privacy', 'admin/admin']) {
      const h = rd(`web/${rel}-v2.html`);
      assert.match(h, /<meta name="viewport"[^>]*viewport-fit=cover/, rel);
      assert.match(h, /<meta name="kn-asset-commit" content="__KN_ASSET_COMMIT__" \/>/, rel);
    }
    for (const p of ['play/play', 'admin/admin'])
      assert.match(rd(`web/${p}-v2.html`), /<meta name="theme-color" content="#0e1218" \/>/);
    const joinHtml = rd('web/join/join-v2.html');
    const [rIdx, lIdx] = [joinHtml.indexOf('id="room-returns"'), joinHtml.indexOf('id="inv-loading"')];
    assert.ok(rIdx > 0 && rIdx < lIdx && joinHtml.includes('id="closed-timer"'));
    assert.match(rd('web/site/privacy-v2.html'), /Cloudflare Realtime \(SFU\)[\s\S]*LiveKit \(SFU\)/);
  });
});
