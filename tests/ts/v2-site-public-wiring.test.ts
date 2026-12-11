import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { mountSiteChrome } from '../../web/site/site-chrome.ts';
import { checkStrictCsp } from './play-parity.ts';
import { createFakeSiteDom, flushMicrotasks } from './site-chrome-test-dom.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

describe('CSP, Landing/Join/Privacy site-chrome wiring, and build assets', () => {
  it('mounts public site chrome for #kn-about, #kn-version, and feedback FAB without style/innerHTML writes', async () => {
    const { doc, byId, body } = createFakeSiteDom();
    const fetched: string[] = [];
    const chrome = mountSiteChrome({
      doc,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        fetched.push(url);
        if (url === '/static/version.json') return Response.json({ version: '2.4.0' });
        if (url === '/static/changelog.json') {
          return Response.json([
            { version: '2.4.0', date: '2026-12-10', changes: [{ type: 'feature', message: 'Site chrome' }] },
          ]);
        }
        return new Response('{}', { status: 200 });
      }) satisfies typeof fetch,
      retryVersion: false,
    });
    assert.ok(chrome);
    await flushMicrotasks();

    const versionBtn = byId.get(PLAY_IDS.knVersion)!;
    assert.equal(versionBtn.hidden, false);
    assert.equal(versionBtn.textContent, 'v2.4.0');

    byId.get(PLAY_IDS.knAbout)!.dispatch('click');
    assert.ok(body.children.some((n) => n.className.includes('kn-about-dialog')));

    versionBtn.dispatch('click');
    await flushMicrotasks();
    assert.ok(body.children.some((n) => n.className.includes('kn-changelog-dialog')));
    assert.deepEqual(fetched, ['/static/version.json', '/static/changelog.json']);

    for (const node of body.children) {
      assert.deepEqual(node.styleWrites, []);
      assert.deepEqual(node.innerHtmlWrites, []);
    }
    chrome.dispose();
    assert.equal(versionBtn.listeners.get('click')?.size ?? 0, 0);
  });

  it('enforces zero window.*, innerHTML, .style.*, explicit any, <=500 LOC, and strict CSP on Landing/Join/Privacy', () => {
    for (const dir of ['web/site/', 'web/landing/', 'web/join/']) {
      for (const file of readdirSync(new URL(`../../${dir}`, import.meta.url))) {
        if (!file.endsWith('.ts')) continue;
        const src = readRepo(`${dir}${file}`);
        const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
        assert.ok(src.split('\n').length <= 500, `${dir}${file} exceeds 500 LOC`);
        assert.doesNotMatch(code, /\bwindow\.[A-Za-z_$]/, `window.* in ${dir}${file}`);
        assert.doesNotMatch(code, /\.innerHTML\b/, `innerHTML in ${dir}${file}`);
        assert.doesNotMatch(code, /\.style\./, `.style.* in ${dir}${file}`);
        assert.doesNotMatch(code, /(?::\s*any\b|\bas\s+any\b|<any>)/, `explicit any in ${dir}${file}`);
      }
    }

    for (const page of ['web/landing/landing-v2.html', 'web/join/join-v2.html', 'web/site/privacy-v2.html']) {
      const html = readRepo(page);
      assert.deepEqual(checkStrictCsp(html), [], `${page} CSP violations`);
      assert.match(html, /href="\/site\/site-v2\.css"/, `${page} missing site-v2.css`);
      assert.match(html, new RegExp(`id="${PLAY_IDS.knAbout}"`), `${page} missing #kn-about`);
      assert.match(html, new RegExp(`id="${PLAY_IDS.knVersion}"`), `${page} missing #kn-version`);
      assert.match(
        html,
        /<meta\s+name="kn-asset-version"\s+content="__KN_ASSET_VERSION__"/,
        `${page} missing version meta`,
      );
    }

    assert.match(readRepo('web/landing/index.ts'), /mountSiteChrome\s*\(/);
    assert.match(readRepo('web/join/index.ts'), /mountSiteChrome\s*\(/);
    assert.match(readRepo('web/site/privacy-v2.html'), /src="\/static\/dist\/v2-site\.js"/);
    assert.doesNotMatch(
      readRepo('web/privacy.html'),
      /v2-site\.js|site-v2\.css/,
      'v1 web/privacy.html must stay clean',
    );
    assert.match(readRepo('scripts/build-web.mjs'), /web\/site\/index\.ts/);
    assert.match(readRepo('scripts/build-web.mjs'), /web\/site\/privacy-v2\.html/);
    assert.match(readRepo('scripts/build-web.mjs'), /site\/site-v2\.css/);
    assert.match(readRepo('Dockerfile'), /^COPY web\/site web\/site$/m);
  });

  it('negative controls: CSP mutants on landing/join/privacy pages fail checkStrictCsp', () => {
    for (const page of ['web/landing/landing-v2.html', 'web/join/join-v2.html', 'web/site/privacy-v2.html']) {
      const html = readRepo(page);
      assert.ok(checkStrictCsp(html.replace('</body>', '<div style="color:red"></div></body>')).length > 0);
      assert.ok(checkStrictCsp(html.replace('</body>', '<script>alert(1)</script></body>')).length > 0);
    }
  });
});
