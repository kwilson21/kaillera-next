import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  checkPlayHtmlParity,
  checkStrictCsp,
  collectIds,
  scanTags,
  type ExtraIdCategory,
  type ParityManifest,
} from './play-parity.ts';

const read = (rel: string): string => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
// SAFETY: the committed fixture is the ParityManifest shape; the manifest tests below assert its fields.
const manifest = JSON.parse(read('tests/ts/fixtures/play-parity-manifest.json')) as ParityManifest;
const prodHtml = read('web/play.html');
const v2Html = read('web/play/play-v2.html');
const prodCss = read('web/static/play.css');

/**
 * Stage 1 base (b30d3431): the only prod IDs play-v2.html already has, and the 35 legacy pre-Slice-2 IDs not yet
 * migrated to prod IDs or owner-approved extras. Slice 2B empties both.
 */
const V2_PRESENT_PROD_IDS = ['game', 'opt-diagnostic-images', 'opt-neural-prediction', 'toolbar'];
const V2_MISSING_TODAY_COUNT = 125;
const V2_LEGACY_UNEXPECTED_TODAY = (
  'v2-rom-overlay v2-rom-dropzone v2-room-id v2-copy-invite-btn v2-desync-banner v2-desync-detail ' +
  'v2-manual-resync-btn v2-desync-dismiss-btn v2-match-save-banner v2-match-save-detail v2-match-save-resume-btn ' +
  'v2-match-save-discard-btn v2-phase v2-mode v2-delay-readout v2-attempt-id v2-spectator-count v2-seats-list ' +
  'v2-cached-rom-select v2-cached-rom-load-btn v2-resync-mode v2-delay-select opt-sfu-only v2-start-match-btn ' +
  'v2-status-line v2-audio-mute-btn v2-audio-volume v2-room-btn v2-audio-flush-btn v2-perf-readout v2-leave-btn ' +
  'v2-touch-a v2-touch-b v2-touch-z v2-touch-start'
).split(' ');

/** Minimal compliant document: every required ID/class/stylesheet, no inline code. */
function buildCompliantFixture(m: ParityManifest): string {
  const classes = [...m.requiredClasses];
  const body = Object.entries(m.ids).map(([id, prodTag]) => {
    const tag = m.v2TagOverrides[id] ?? prodTag;
    const cls = classes.shift();
    return `<${tag} id="${id}"${cls === undefined ? '' : ` class="${cls}"`}></${tag}>`;
  });
  const extras = m.allowedExtras.map((e) => `<${e.tag} id="${e.id}"></${e.tag}>`);
  const rest = classes.map((c) => `<div class="${c}"></div>`);
  return [
    '<!doctype html><html><head>',
    ...m.requiredStylesheets.map((s) => `<link rel="stylesheet" href="${s}" />`),
    '</head><body>',
    ...body,
    ...extras,
    ...rest,
    '<script type="module" src="/static/dist/v2-play.js"></script>',
    '</body></html>',
  ].join('\n');
}

const fixture = buildCompliantFixture(manifest);

test('manifest IDs equal the pinned prod play.html IDs minus the removed play IDs', () => {
  const prodIds = collectIds(prodHtml);
  assert.equal(new Set(prodIds).size, prodIds.length, 'prod play.html must not duplicate IDs');
  const removedFromPlay = manifest.removedIds.filter((r) => r.source === 'web/play.html').map((r) => r.id);
  assert.deepEqual([...removedFromPlay].sort(), ['dual-input-hint', 'dual-input-option', 'opt-dual-input']);
  assert.deepEqual(Object.keys(manifest.ids).sort(), prodIds.filter((id) => !removedFromPlay.includes(id)).sort());
  assert.equal(Object.keys(manifest.ids).length, 129);
  assert.equal(manifest.source.commit, '366815627a65c59328e1febf2be22d4b438f1340');
});

test('every removed ID and allowedExtra entry is valid, reasoned, and disjoint', () => {
  for (const r of manifest.removedIds) {
    assert.ok(r.reason.length >= 20, `${r.id}: needs a real one-line reason`);
    assert.ok(!r.reason.includes('\n'), `${r.id}: reason must be one line`);
    assert.ok(collectIds(read(r.source)).includes(r.id), `${r.id} not found in ${r.source}`);
    assert.equal(r.id in manifest.ids, false, `${r.id} is both required and removed`);
  }
  assert.ok(manifest.removedIds.some((r) => r.id.startsWith('dual-input')));
  assert.ok(manifest.removedIds.some((r) => r.id.includes('waking')));
  for (const k of manifest.reviewedAndKept) {
    assert.ok(k.id in manifest.ids, `${k.id}: reviewed-and-kept ID must be required`);
    assert.ok(k.reason.length >= 20);
  }
  const validCategories = new Set<ExtraIdCategory>(['architectural', 'debug-diagnostic', 'owner-gated-product']);
  const removedSet = new Set(manifest.removedIds.map((r) => r.id));
  for (const e of manifest.allowedExtras) {
    assert.ok(validCategories.has(e.category), `${e.id}: invalid category ${e.category}`);
    assert.ok(e.reason.length >= 20 && !e.reason.includes('\n'), `${e.id}: needs one-line reason`);
    assert.equal(e.id in manifest.ids, false, `${e.id} overlaps prod ids`);
    assert.equal(removedSet.has(e.id), false, `${e.id} overlaps removedIds`);
  }
  for (const id of Object.keys(manifest.v2TagOverrides)) assert.ok(id in manifest.ids);
});

test('required classes and stylesheets are real prod oracle surface', () => {
  const prodClasses = new Set(scanTags(prodHtml).flatMap((t) => (t.attrs.get('class') ?? '').split(/\s+/)));
  for (const c of manifest.requiredClasses) {
    assert.ok(prodClasses.has(c), `.${c} not used by prod play.html`);
    assert.ok(new RegExp(`\\.${c}(?![\\w-])`).test(prodCss), `.${c} not styled by play.css`);
  }
  assert.deepEqual(checkPlayHtmlParity(prodHtml, manifest, 'prod').missingStylesheets, []);
});

test('real prod web/play.html passes ID completeness (prod target)', () => {
  assert.deepEqual(checkPlayHtmlParity(prodHtml, manifest, 'prod'), {
    ok: true,
    missingIds: [],
    tagMismatches: [],
    duplicateIds: [],
    presentRemovedIds: [],
    unexpectedIds: [],
    unterminatedTags: [],
    missingClasses: [],
    missingStylesheets: [],
  });
});

test('prod play.html is not CSP-clean, so v2 must restructure rather than copy it', () => {
  const rules = new Set(checkStrictCsp(prodHtml).map((v) => v.rule));
  assert.ok(rules.has('style-attribute'));
  assert.ok(rules.has('inline-script'));
});

test('current play-v2.html is RED on ID parity (recorded) but GREEN on strict CSP', () => {
  const report = checkPlayHtmlParity(v2Html, manifest, 'v2');
  assert.equal(report.ok, false);
  assert.equal(report.missingIds.length, V2_MISSING_TODAY_COUNT);
  assert.deepEqual(
    report.missingIds,
    Object.keys(manifest.ids).filter((id) => !V2_PRESENT_PROD_IDS.includes(id)),
  );
  assert.deepEqual(report.unexpectedIds, V2_LEGACY_UNEXPECTED_TODAY);
  assert.deepEqual(report.presentRemovedIds, []);
  assert.deepEqual(report.duplicateIds, []);
  assert.deepEqual(report.unterminatedTags, []);
  assert.deepEqual(checkStrictCsp(v2Html), []);
});

test('compliant fixture passes ID parity and strict CSP across all allowedExtras categories', () => {
  const extendedManifest: ParityManifest = {
    ...manifest,
    allowedExtras: [
      ...manifest.allowedExtras,
      { id: 'v2-diag-box', tag: 'div', category: 'debug-diagnostic', reason: 'Debug-flag diagnostic panel.' },
      { id: 'v2-audio-mute', tag: 'button', category: 'owner-gated-product', reason: 'Owner-approved audio mute.' },
    ],
  };
  const extendedHtml = fixture.replace(
    '</body>',
    '<div id="v2-diag-box"></div><button id="v2-audio-mute"></button></body>',
  );
  assert.equal(checkPlayHtmlParity(fixture, manifest, 'v2').ok, true);
  assert.equal(checkPlayHtmlParity(extendedHtml, extendedManifest, 'v2').ok, true);
  assert.deepEqual(checkStrictCsp(extendedHtml), []);
});

test('negative controls: parity mutants and closed-world extras fail the checker', () => {
  const noStart = fixture.replace('id="start-btn"', 'id="v2-start-btn"');
  assert.deepEqual(checkPlayHtmlParity(noStart, manifest).missingIds, ['start-btn']);
  assert.deepEqual(checkPlayHtmlParity(noStart, manifest).unexpectedIds, ['v2-start-btn']);
  assert.equal(checkPlayHtmlParity(noStart, manifest).ok, false);

  const unlisted = fixture.replace('</body>', '<div id="v2-unlisted-extra"></div></body>');
  assert.deepEqual(checkPlayHtmlParity(unlisted, manifest).unexpectedIds, ['v2-unlisted-extra']);
  assert.equal(checkPlayHtmlParity(unlisted, manifest).ok, false);

  const protoPropId = fixture.replace('</body>', '<div id="constructor"></div></body>');
  assert.deepEqual(checkPlayHtmlParity(protoPropId, manifest).unexpectedIds, ['constructor']);
  assert.equal(checkPlayHtmlParity(protoPropId, manifest).ok, false);

  const wrongExtraTag = fixture.replace('<canvas id="v2-play-canvas"></canvas>', '<div id="v2-play-canvas"></div>');
  assert.deepEqual(checkPlayHtmlParity(wrongExtraTag, manifest).tagMismatches, [
    'v2-play-canvas: expected <canvas>, found <div>',
  ]);

  const dual = fixture.replace('</body>', '<input id="opt-dual-input" /></body>');
  assert.deepEqual(checkPlayHtmlParity(dual, manifest).presentRemovedIds, ['opt-dual-input']);

  const dup = fixture.replace('</body>', '<div id="overlay"></div></body>');
  assert.deepEqual(checkPlayHtmlParity(dup, manifest).duplicateIds, ['overlay']);

  const wrongTag = fixture.replace('<select id="opt-resync"></select>', '<input id="opt-resync" />');
  assert.deepEqual(checkPlayHtmlParity(wrongTag, manifest).tagMismatches, [
    'opt-resync: expected <select>, found <input>',
  ]);
  assert.equal(checkPlayHtmlParity(wrongTag, manifest, 'prod').ok, true);

  assert.deepEqual(checkPlayHtmlParity(fixture.replace('/static/play.css', '/x.css'), manifest).missingStylesheets, [
    '/static/play.css',
  ]);
  assert.deepEqual(checkPlayHtmlParity(fixture.replaceAll('small-btn', 'btn'), manifest).missingClasses, ['small-btn']);

  const unterminated = fixture.replace('</body>', '<div id="bad" title="unclosed></body>');
  assert.equal(checkPlayHtmlParity(unterminated, manifest).ok, false);
  assert.equal(checkPlayHtmlParity(unterminated, manifest).unterminatedTags.length, 1);
});

test('negative controls: strict-CSP mutants (including URL schemes, entities, srcdoc, unterminated tags) fail', () => {
  const inject = (s: string) => fixture.replace('</body>', `${s}</body>`);
  const cases: [string, string, string][] = [
    ['style attribute', inject('<div style="display:none"></div>'), 'style-attribute'],
    ['single-quoted style attribute', inject("<div STYLE='color:red'></div>"), 'style-attribute'],
    ['style element', inject('<style>.a{color:red}</style>'), 'style-element'],
    ['inline script', inject('<script>window.x = 1</script>'), 'inline-script'],
    ['inline module script', inject('<script type="module">import("x")</script>'), 'inline-script'],
    ['onclick handler', inject('<button onclick="go()">x</button>'), 'inline-handler'],
    ['unquoted onerror handler', inject('<img src=/a.png onerror=boom()>'), 'inline-handler'],
    ['javascript: href', inject('<a href="javascript:void(0)">x</a>'), 'javascript-url'],
    ['javascript: form action', inject('<form action="javascript:go()"></form>'), 'javascript-url'],
    ['javascript: formaction', inject('<button formaction="javascript:go()">x</button>'), 'javascript-url'],
    ['javascript: xlink:href', inject('<svg><a xlink:href="javascript:go()"></a></svg>'), 'javascript-url'],
    ['javascript: object data', inject('<object data="javascript:go()"></object>'), 'javascript-url'],
    ['decimal entity javascript:', inject('<a href="&#106;avascript:go()">x</a>'), 'javascript-url'],
    ['hex entity + tab javascript:', inject('<a href="&#x6a;ava&#x09;script&#58;go()">x</a>'), 'javascript-url'],
    [
      'uppercase hex entity formaction javascript:',
      inject('<button formaction="&#X6a;avascript:alert(1)">go</button>'),
      'javascript-url',
    ],
    ['named colon + tab javascript:', inject('<a href="java\tscript&colon;go()">x</a>'), 'javascript-url'],
    ['iframe srcdoc', inject('<iframe srcdoc="<p>inline</p>"></iframe>'), 'srcdoc-attribute'],
    ['unterminated start tag', inject('<div title="unclosed onclick=boom()>'), 'unterminated-tag'],
    ['svg style attribute', inject('<svg><rect style="fill:red" /></svg>'), 'style-attribute'],
  ];
  for (const [label, html, rule] of cases) {
    const violations = checkStrictCsp(html);
    assert.equal(violations.length, 1, `${label}: ${JSON.stringify(violations)}`);
    assert.equal(violations[0]?.rule, rule, label);
  }
});

test('CSP scanner has no false positives on legal markup', () => {
  const legal = [
    '<!-- <div style="x"> and onclick="y" in a comment -->',
    '<script type="module" src="/a.js"></script>',
    '<p title="a > b" data-style="x" aria-label="onclick">1 < 2 and style=" text"</p>',
    '<a href="/privacy" target="_blank" rel="noopener">p</a>',
    '<button hidden disabled>ok</button>',
  ].join('\n');
  assert.deepEqual(checkStrictCsp(legal), []);
});
