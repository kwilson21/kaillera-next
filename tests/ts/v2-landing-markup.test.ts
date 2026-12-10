import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string): string => readFileSync(`${ROOT}${rel}`, 'utf8');

const REQUIRED_IDS = (
  'name hdr-mark marks host-timeout-notice host-returns board board-live board-week ' +
  'st-live featured rooms st-empty empty-week st-error st-loading ' +
  'create-btn code-box room-code join-btn watch-btn code-link how-media shots'
).split(' ');

describe('v2 landing markup & CSS', () => {
  it('landing-v2.html is strictly CSP-clean, omits #st-waking and inline styles, and keeps all required IDs', () => {
    const html = read('web/landing/landing-v2.html');
    const bad = /\sstyle\s*=|<style[\s>]|\son[a-z]+\s*=|javascript:|st-waking|__KN_ORIGIN__|__KN_HOST__|encore/i;
    assert.doesNotMatch(html, bad);
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    assert.deepEqual(scripts, ['<script type="module" src="/static/dist/v2-landing.js"></script>']);
    assert.match(html, /href="\/static\/landing\.css"[\s\S]*href="\/landing\/landing-v2\.css"/);
    for (const id of REQUIRED_IDS) assert.match(html, new RegExp(`id="${id}"`), `#${id}`);
  });

  it('landing-v2.css defines letter nth-child vars, crossfade classes, poster, stick, and HELLOD00D styles', () => {
    const css = read('web/landing/landing-v2.css');
    for (let i = 1; i <= 13; i += 1) assert.match(css, new RegExp(`\\.letters \\.L:nth-child\\(${i}\\)`));
    for (const sel of [
      '.thumb img.entering',
      '.istick.dragging .cap',
      '.lite img.lite-poster',
      '.hellod00d-overlay',
      '.hellod00d-hero',
    ]) {
      assert.equal(css.includes(sel), true, `missing ${sel}`);
    }
    assert.doesNotMatch(css, /\.loaded\b[^}]*opacity\s*:\s*1/, '.loaded must not override .stale opacity: 0.45');
  });
});
