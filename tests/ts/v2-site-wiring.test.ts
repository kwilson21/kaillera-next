import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { mountPlaySiteChrome } from '../../web/play/s3b-binders.ts';
import { buildPlaySessionContext } from '../../web/play/site-meta-binder.ts';
import { checkStrictCsp } from './play-parity.ts';
import { createFakeSiteDom } from './site-chrome-test-dom.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

describe('CSP, Play site-chrome integration, architecture boundaries, and <=500 LOC', () => {
  it('mounts Play site chrome and builds bounded Play session context', () => {
    const { doc } = createFakeSiteDom({ gameIds: true });
    const helper = mountPlaySiteChrome({
      doc,
      fetchImpl: (async () => new Response('{}', { status: 200 })) satisfies typeof fetch,
      localPid: 'p0',
      getShellBinder: () => null,
      getLatestView: () => null,
      notices: { showToast: () => true },
    });
    helper.dispose();

    const ctx = buildPlaySessionContext(
      {
        roomId: 'RM9',
        roomVersion: 1,
        engineVersion: 'v2',
        mode: 'rollback',
        listed: false,
        hasPassword: false,
        captureAllowed: false,
        roomOwnerId: 'p0',
        matchHostSlot: 0,
        attemptId: 2,
        delay: 2,
        gameId: 'ssb64',
        romSha256: null,
        sessionSaveHash: null,
        spectatorCount: 0,
        state: 'playing',
        seats: [
          {
            slot: 0,
            pid: 'p0',
            name: 'Host',
            connected: true,
            romReady: true,
            seatGeneration: 1,
            disconnectedAtMs: null,
            sfuOnlyPreferred: false,
            sealedAtFrame: null,
          },
        ],
      },
      'p0',
    );
    assert.deepEqual(ctx, { roomCode: 'RM9', matchId: 'RM9-2', playerSlot: 0, peerCount: 0, peerStates: null });
  });

  it('enforces zero window.*, innerHTML, .style.*, explicit any, <=500 LOC, a11y, and strict CSP on Play page', () => {
    for (const file of readdirSync(new URL('../../web/site/', import.meta.url))) {
      if (!file.endsWith('.ts')) continue;
      const src = readRepo(`web/site/${file}`);
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
      assert.ok(src.split('\n').length <= 500, `web/site/${file} exceeds 500 LOC`);
      assert.doesNotMatch(code, /\bwindow\.[A-Za-z_$]/, `window.* in ${file}`);
      assert.doesNotMatch(code, /\.innerHTML\b/, `innerHTML in ${file}`);
      assert.doesNotMatch(code, /\.style\./, `.style.* in ${file}`);
      assert.doesNotMatch(code, /(?::\s*any\b|\bas\s+any\b|<any>)/, `explicit any in ${file}`);
    }

    for (const file of [
      'web/play/index.ts',
      'web/play/s3b-binders.ts',
      'web/play/site-meta-binder.ts',
      'web/play/site-meta.ts',
    ]) {
      const src = readRepo(file);
      assert.ok(src.split('\n').length <= 500, `${file} exceeds 500 LOC`);
    }

    const playHtml = readRepo('web/play/play-v2.html');
    assert.deepEqual(checkStrictCsp(playHtml), [], 'web/play/play-v2.html CSP violations');
    assert.match(playHtml, /<meta\s+name="kn-asset-version"\s+content="__KN_ASSET_VERSION__"\s*\/>/);
    assert.match(playHtml, /href="\/site\/site-v2\.css"/);
    assert.match(playHtml, new RegExp(`id="${PLAY_IDS.knVersion}"[\\s\\S]*?role="button"[\\s\\S]*?tabindex="0"`));
    assert.match(readRepo('web/play/index.ts'), /mountPlaySiteChrome\s*\(/);
  });

  it('negative controls: CSP mutant on play-v2.html fails checkStrictCsp', () => {
    const playHtml = readRepo('web/play/play-v2.html');
    assert.ok(checkStrictCsp(playHtml.replace('</body>', '<div style="color:red"></div></body>')).length > 0);
    assert.ok(checkStrictCsp(playHtml.replace('</body>', '<script>alert(1)</script></body>')).length > 0);
  });
});
