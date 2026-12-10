import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindFeedbackChrome } from '../../web/site/feedback-chrome.ts';
import { FEEDBACK_PROMPT_KEY, FEEDBACK_SEEN_KEY, PLAYER_NAME_KEY } from '../../web/site/feedback-model.ts';
import { mountSiteChrome } from '../../web/site/site-chrome.ts';
import { createFakeSiteDom, flushMicrotasks, makeMemoryStorage, makeThrowingStorage } from './site-chrome-test-dom.ts';

describe('web/site/ feedback chrome', () => {
  it('submits POST /api/feedback, handles 429, Escape/backdrop close, narrow FAB hiding, and Play toolbar', async (t: TestContext) => {
    const storage = makeMemoryStorage();
    storage.setItem(PLAYER_NAME_KEY, 'Agent21');
    const { doc, rawDoc, body, byId } = createFakeSiteDom({ gameIds: true });
    const sent: Array<{ body: string }> = [];
    const toasts: string[] = [];
    let status = 429;
    let closedDropdown = 0;
    let narrow = false;

    const fb = bindFeedbackChrome({
      doc,
      location: {
        href: 'https://kn.test/play/play-v2.html?room=RM9',
        pathname: '/play/play-v2.html',
        search: '?room=RM9',
      },
      userAgent: 'TestAgent',
      storage,
      matchMedia: () => ({
        get matches() {
          return narrow;
        },
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sent.push({ body: String(init?.body ?? '') });
        return new Response('{}', { status });
      }) satisfies typeof fetch,
      getSessionContext: () => ({ roomCode: 'RM9', matchId: 'RM9-3', playerSlot: 0 }),
      onToast: (m) => toasts.push(m),
      onCloseMoreDropdown: () => (closedDropdown += 1),
    });
    t.after(() => fb.dispose());

    const fab = body.children.find((c) => c.classList.contains('kn-fb-fab'))!;
    const toolbarItem = byId.get(PLAY_IDS.moreDropdown)!.children[0]!;
    assert.equal(fab.hidden, false);
    assert.equal(toolbarItem.hidden, true);

    // Narrow viewport while lobby overlay is open hides FAB.
    narrow = true;
    fb.syncVisibility();
    assert.equal(fab.hidden, true);
    narrow = false;

    // Game starts -> toolbar visible, overlay hidden -> FAB hides, toolbar item shows.
    byId.get(PLAY_IDS.overlay)!.hidden = true;
    byId.get(PLAY_IDS.toolbar)!.hidden = false;
    byId.get(PLAY_IDS.toolbar)!.className = '';
    fb.syncVisibility();
    assert.equal(fab.hidden, true);
    assert.equal(toolbarItem.hidden, false);

    // Clicking toolbar item closes dropdown and opens modal; Escape and backdrop close it.
    toolbarItem.dispatch('click');
    assert.equal(closedDropdown, 1);
    const backdrop = body.children.find((c) => c.classList.contains('kn-fb-backdrop'))!;
    assert.equal(backdrop.hidden, false);
    rawDoc.dispatch('keydown', { key: 'Escape' });
    assert.equal(backdrop.hidden, true);

    toolbarItem.dispatch('click');
    assert.equal(backdrop.hidden, false);
    backdrop.dispatch('click');
    assert.equal(backdrop.hidden, true);

    toolbarItem.dispatch('click');
    const catBug = backdrop.findAll((n) => n.getAttribute('data-cat') === 'bug')[0]!;
    const textarea = backdrop.findAll((n) => n.tagName === 'textarea')[0]!;
    const sendBtn = backdrop.findAll((n) => n.classList.contains('kn-fb-submit'))[0]!;
    catBug.dispatch('click');
    textarea.value = 'Audio popped';
    textarea.dispatch('input');
    assert.equal(sendBtn.disabled, false);

    sendBtn.dispatch('click');
    await flushMicrotasks();
    assert.equal(toasts.at(-1), 'Please wait before submitting again');
    assert.equal(textarea.value, 'Audio popped');
    assert.equal(backdrop.hidden, false);

    status = 201;
    sendBtn.dispatch('click');
    await flushMicrotasks();
    assert.equal(toasts.at(-1), 'Thanks for your feedback!');
    assert.equal(backdrop.hidden, true);
    assert.equal(textarea.value, '');
    const parsed = JSON.parse(sent.at(-1)!.body);
    assert.deepEqual(
      [parsed.category, parsed.company_fax, parsed.context.matchId, parsed.context.playerName],
      ['bug', '', 'RM9-3', 'Agent21'],
    );
  });

  it('suppresses post-dispose in-flight submit toast/DOM writes, handles throwing storage, intro callout, and auto-prompt', async (t: TestContext) => {
    const { doc, body } = createFakeSiteDom();
    let resolveFetch: (res: Response) => void = () => {};
    const toasts: string[] = [];
    const fb = bindFeedbackChrome({
      doc,
      storage: makeThrowingStorage(),
      onToast: (m) => toasts.push(m),
      fetchImpl: (() =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })) satisfies typeof fetch,
    });

    const backdrop = body.children.find((c) => c.classList.contains('kn-fb-backdrop'))!;
    const textarea = backdrop.findAll((n) => n.tagName === 'textarea')[0]!;
    const sendBtn = backdrop.findAll((n) => n.classList.contains('kn-fb-submit'))[0]!;
    textarea.value = 'In-flight test';
    textarea.dispatch('input');
    sendBtn.dispatch('click');
    fb.dispose();
    resolveFetch(new Response('{}', { status: 201 }));
    await flushMicrotasks();
    assert.equal(toasts.length, 0);
    assert.equal(body.findAll((n) => n.classList.contains('kn-site-toast')).length, 0);

    // Auto-prompt when FEEDBACK_PROMPT_KEY is set on mount + intro callout on standalone page.
    const s = makeMemoryStorage();
    s.setItem(FEEDBACK_PROMPT_KEY, '1');
    const standalone = createFakeSiteDom();
    const chrome = mountSiteChrome({
      doc: standalone.doc,
      storage: s,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ version: '0.21.0' }), { status: 200 })) satisfies typeof fetch,
    });
    assert.ok(chrome);
    t.after(() => chrome.dispose());
    assert.equal(s.getItem(FEEDBACK_PROMPT_KEY), null);
    const callout = standalone.body.findAll((n) => n.classList.contains('kn-fb-callout'))[0];
    assert.ok(callout && callout.textContent === 'Got feedback? Let us know!');
    standalone.body.findAll((n) => n.classList.contains('kn-fb-fab'))[0]!.dispatch('click');
    assert.equal(s.getItem(FEEDBACK_SEEN_KEY), '1');

    await new Promise((r) => setTimeout(r, 1050));
    const promptBanner = standalone.body.children.find((c) => c.classList.contains('kn-fb-session-prompt'));
    assert.ok(promptBanner && /How was your session/.test(promptBanner.textContent));
    promptBanner.findAll((n) => n.classList.contains('kn-fb-prompt-link'))[0]!.dispatch('click');
    assert.equal(standalone.body.children.find((c) => c.classList.contains('kn-fb-backdrop'))?.hidden, false);
  });
});
