import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkPlayHtmlParity, checkStrictCsp, collectIds, scanTags, type ParityManifest } from './play-parity.ts';

const read = (rel: string): string => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
// SAFETY: the committed fixture is the ParityManifest shape; the manifest tests below assert its fields.
const manifest = JSON.parse(read('tests/ts/fixtures/play-parity-manifest.json')) as ParityManifest;
const prodHtml = read('web/play.html');
const v2Html = read('web/play/play-v2.html');
const prodCss = read('web/static/play.css');

/**
 * Stage 1 base (23151999): the only prod IDs play-v2.html already has. Everything else is missing (129 - 4).
 * Slice 2 restructures play-v2.html, then flips the 'RED' test below to assert ok === true.
 */
const V2_PRESENT_PROD_IDS = ['game', 'opt-diagnostic-images', 'opt-neural-prediction', 'toolbar'];
const V2_MISSING_TODAY_COUNT = 125;

/** Minimal compliant document: every required ID/class/stylesheet, no inline code. */
function buildCompliantFixture(m: ParityManifest): string {
  const classes = [...m.requiredClasses];
  const body = Object.entries(m.ids).map(([id, prodTag]) => {
    const tag = m.v2TagOverrides[id] ?? prodTag;
    const cls = classes.shift();
    return `<${tag} id="${id}"${cls === undefined ? '' : ` class="${cls}"`}></${tag}>`;
  });
  const rest = classes.map((c) => `<div class="${c}"></div>`);
  return [
    '<!doctype html><html><head>',
    ...m.requiredStylesheets.map((s) => `<link rel="stylesheet" href="${s}" />`),
    '</head><body>',
    ...body,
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

test('every removed ID carries a reason and exists in its declared source file', () => {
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
  for (const id of Object.keys(manifest.v2TagOverrides)) assert.ok(id in manifest.ids);
});

test('required classes and stylesheets are real prod oracle surface', () => {
  const prodClasses = new Set(scanTags(prodHtml).flatMap((t) => (t.attrs.get('class') ?? '').split(/\s+/)));
  for (const c of manifest.requiredClasses) {
    assert.ok(prodClasses.has(c), `.${c} not used by prod play.html`);
    assert.ok(new RegExp(`\\.${c}(?![\\w-])`).test(prodCss), `.${c} not styled by play.css`);
  }
  const prodReport = checkPlayHtmlParity(prodHtml, manifest, 'prod');
  assert.deepEqual(prodReport.missingStylesheets, []);
});

test('real prod web/play.html passes ID completeness (prod target)', () => {
  const report = checkPlayHtmlParity(prodHtml, manifest, 'prod');
  assert.deepEqual(report, {
    ok: true,
    missingIds: [],
    tagMismatches: [],
    duplicateIds: [],
    presentRemovedIds: [],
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
  assert.deepEqual(report.presentRemovedIds, []);
  assert.deepEqual(report.duplicateIds, []);
  assert.deepEqual(checkStrictCsp(v2Html), []);
});

test('compliant fixture passes ID parity and strict CSP', () => {
  assert.deepEqual(checkPlayHtmlParity(fixture, manifest, 'v2').missingIds, []);
  assert.equal(checkPlayHtmlParity(fixture, manifest, 'v2').ok, true);
  assert.deepEqual(checkStrictCsp(fixture), []);
});

test('negative controls: parity mutants of the compliant fixture fail the checker', () => {
  // Mutant 1: drop a required prod ID.
  const noStart = fixture.replace('id="start-btn"', 'id="v2-start-btn"');
  assert.deepEqual(checkPlayHtmlParity(noStart, manifest).missingIds, ['start-btn']);
  assert.equal(checkPlayHtmlParity(noStart, manifest).ok, false);
  // Mutant 2: reintroduce a removed ID (Dual input mode).
  const dual = fixture.replace('</body>', '<input id="opt-dual-input" /></body>');
  assert.deepEqual(checkPlayHtmlParity(dual, manifest).presentRemovedIds, ['opt-dual-input']);
  assert.equal(checkPlayHtmlParity(dual, manifest).ok, false);
  // Mutant 3: duplicate ID.
  const dup = fixture.replace('</body>', '<div id="overlay"></div></body>');
  assert.deepEqual(checkPlayHtmlParity(dup, manifest).duplicateIds, ['overlay']);
  // Mutant 4: wrong element (resync must be a <select> in v2, an <input> in prod).
  const wrongTag = fixture.replace('<select id="opt-resync"></select>', '<input id="opt-resync" />');
  assert.deepEqual(checkPlayHtmlParity(wrongTag, manifest).tagMismatches, [
    'opt-resync: expected <select>, found <input>',
  ]);
  assert.equal(checkPlayHtmlParity(wrongTag, manifest, 'prod').ok, true);
  // Mutant 5: lose the prod stylesheet / a key class.
  assert.deepEqual(checkPlayHtmlParity(fixture.replace('/static/play.css', '/x.css'), manifest).missingStylesheets, [
    '/static/play.css',
  ]);
  assert.deepEqual(checkPlayHtmlParity(fixture.replaceAll('small-btn', 'btn'), manifest).missingClasses, ['small-btn']);
});

test('negative controls: strict-CSP mutants each fail the CSP check', () => {
  const inject = (s: string) => fixture.replace('</body>', `${s}</body>`);
  const cases: [string, string, string][] = [
    ['style attribute', inject('<div style="display:none"></div>'), 'style-attribute'],
    ['single-quoted style attribute', inject("<div STYLE='color:red'></div>"), 'style-attribute'],
    ['style element', inject('<style>.a{color:red}</style>'), 'style-element'],
    ['inline script', inject('<script>window.x = 1</script>'), 'inline-script'],
    ['inline module script', inject('<script type="module">import("x")</script>'), 'inline-script'],
    ['onclick handler', inject('<button onclick="go()">x</button>'), 'inline-handler'],
    ['unquoted onerror handler', inject('<img src=/a.png onerror=boom()>'), 'inline-handler'],
    ['javascript: URL', inject('<a href="javascript:void(0)">x</a>'), 'javascript-url'],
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
