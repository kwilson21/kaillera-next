import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it, type TestContext } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { bindSiteMeta, readStorageItem, removeStorageItem, writeStorageItem } from '../../web/site/site-chrome.ts';
import { createFakeSiteDom, flushMicrotasks, makeThrowingStorage } from './site-chrome-test-dom.ts';

const readRepo = (rel: string): string => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

describe('web/site/ modals, storage & CSS cascade safety', () => {
  it('bindSiteMeta opens CSP-clean About and Changelog dialogs with keyboard a11y on #kn-about and #kn-version', async (t: TestContext) => {
    const { doc, body, byId } = createFakeSiteDom();
    const meta = bindSiteMeta({
      doc,
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes('version.json'))
          return new Response(JSON.stringify({ version: '0.21.0' }), { status: 200 });
        return new Response(
          JSON.stringify([
            { version: '0.21.0', date: '2026-12-10', changes: [{ type: 'feat', message: 'v2 chrome' }] },
          ]),
          { status: 200 },
        );
      }) satisfies typeof fetch,
    });
    t.after(() => meta.dispose());

    assert.equal(await meta.loadVersion(), 'v0.21.0');
    assert.equal(byId.get(PLAY_IDS.knVersion)?.hidden, false);
    assert.equal(byId.get(PLAY_IDS.knVersion)?.textContent, 'v0.21.0');

    byId.get(PLAY_IDS.knAbout)?.dispatch('click');
    const aboutDialog = body.children.find((c) => c.tagName === 'dialog');
    assert.ok(aboutDialog && aboutDialog.classList.contains('kn-about-dialog'));
    assert.equal(aboutDialog.modalShown, true);

    // Keyboard Enter and Space open Changelog on #kn-version.
    byId.get(PLAY_IDS.knVersion)?.dispatch('keydown', { key: 'Enter' });
    await flushMicrotasks();
    const clDialog = body.children.find((c) => c.tagName === 'dialog');
    assert.ok(clDialog && clDialog.classList.contains('kn-changelog-dialog'));

    clDialog.dispatch('cancel');
    assert.equal(clDialog.closed, true);

    byId.get(PLAY_IDS.knVersion)?.dispatch('keydown', { key: ' ' });
    await flushMicrotasks();
    assert.ok(body.children.find((c) => c.classList.contains('kn-changelog-dialog')));

    for (const node of body.findAll(() => true)) {
      assert.equal(node.styleWrites.length, 0);
      assert.equal(node.innerHtmlWrites.length, 0);
    }
  });

  it('aborts stalled version/changelog fetches at fetchTimeoutMs and tolerates throwing Storage', async (t: TestContext) => {
    const { doc, body } = createFakeSiteDom();
    const signals: AbortSignal[] = [];
    const meta = bindSiteMeta({
      doc,
      fetchTimeoutMs: 15,
      retryOnFailure: true,
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }) satisfies typeof fetch,
    });
    t.after(() => meta.dispose());

    assert.equal(await meta.loadVersion(), null);
    await meta.openChangelog();
    assert.equal(signals.length, 2);
    assert.equal(
      signals.every((s) => s.aborted),
      true,
    );
    assert.equal(body.children.filter((c) => c.tagName === 'dialog').length, 0);

    const throwing = makeThrowingStorage();
    assert.equal(readStorageItem(throwing, 'k'), null);
    assert.doesNotThrow(() => writeStorageItem(throwing, 'k', 'v'));
    assert.doesNotThrow(() => removeStorageItem(throwing, 'k'));
  });

  it('site-v2.css stays <= 480 LOC and qualifies button selectors against play.css button:hover', () => {
    const css = readRepo('web/site/site-v2.css');
    assert.ok(css.split('\n').length <= 480, `site-v2.css is ${css.split('\n').length} LOC (>480)`);
    for (const sel of [
      'button.kn-site-dialog-close:hover',
      'button.kn-fb-fab:hover',
      'button.kn-fb-close:hover',
      'button.kn-fb-cat:hover',
      'button.kn-fb-submit:not(:disabled):hover',
      'button.kn-fb-prompt-link:hover',
    ]) {
      assert.ok(css.includes(sel), `missing specificity override ${sel}`);
    }
  });
});
