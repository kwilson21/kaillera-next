import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { PLAY_IDS } from '../../web/play/play-ids.ts';
import { collectIds, type ParityManifest } from './play-parity.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

const NON_ID_V2_LITERALS = new Set([
  'v2-canvas',
  'v2-canvas-stretch',
  'v2-canvas-pixelated',
  'v2-canvas-int-1x',
  'v2-canvas-int-2x',
  'v2-canvas-int-3x',
  'v2-canvas-int-4x',
  'v2-canvas-int-5x',
  'v2-canvas-int-6x',
  'v2-seat-item',
  'v2-drop-active',
  'v2-fallback',
  'v2-play',
  'v2-lobby',
  'v2-demo-lab',
]);

const SKIP_PLAY_TS = new Set(['play-ids.ts', 'shell-machine.ts']);
const SKIP_V2_TESTS = new Set([
  'v2-play-ids.test.ts',
  'v2-play-parity-manifest.test.ts',
  'v2-play-shell-machine.test.ts',
]);

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function findRawIdLiterals(
  src: string,
  knownPlayIds: ReadonlySet<string>,
  prodManifestIds: ReadonlySet<string>,
): string[] {
  const hits: string[] = [];
  const cleaned = stripComments(src);
  for (const m of cleaned.matchAll(/(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
    const lit = m[2] ?? '';
    if (/^#[a-zA-Z][\w-]*$/.test(lit)) {
      hits.push(lit);
      continue;
    }
    if (knownPlayIds.has(lit) || prodManifestIds.has(lit)) {
      hits.push(lit);
      continue;
    }
    if (/^v2-[a-z0-9-]+$/.test(lit) && !NON_ID_V2_LITERALS.has(lit)) {
      hits.push(lit);
    }
  }
  return hits;
}

test('PLAY_IDS values are unique and every value appears exactly once in web/play/play-v2.html', () => {
  const values = Object.values(PLAY_IDS);
  assert.equal(new Set(values).size, values.length, 'PLAY_IDS values must be unique');
  assert.ok(values.length >= 60);

  const htmlIds = collectIds(readRepo('web/play/play-v2.html'));
  const counts = new Map<string, number>();
  for (const id of htmlIds) counts.set(id, (counts.get(id) ?? 0) + 1);

  for (const [key, id] of Object.entries(PLAY_IDS)) {
    assert.equal(
      counts.get(id),
      1,
      `PLAY_IDS.${key}="${id}" must appear once in play-v2.html (got ${counts.get(id) ?? 0})`,
    );
  }
});

test('no raw DOM ID string literals appear in web/play/*.ts or tests/ts/v2-*.test.ts outside allowlisted files', () => {
  // SAFETY: committed manifest fixture matches ParityManifest shape; asserted in v2-play-parity-manifest.test.ts.
  const manifest = JSON.parse(readRepo('tests/ts/fixtures/play-parity-manifest.json')) as ParityManifest;
  const prodManifestIds = new Set(Object.keys(manifest.ids));
  const knownPlayIds = new Set<string>(Object.values(PLAY_IDS));

  const files = [
    ...readdirSync(new URL('web/play/', REPO_ROOT))
      .filter((f) => f.endsWith('.ts') && !SKIP_PLAY_TS.has(f))
      .map((f) => `web/play/${f}`),
    ...readdirSync(new URL('tests/ts/', REPO_ROOT))
      .filter((f) => f.startsWith('v2-') && f.endsWith('.test.ts') && !SKIP_V2_TESTS.has(f))
      .map((f) => `tests/ts/${f}`),
  ];

  const violations: string[] = [];
  for (const file of files) {
    const hits = findRawIdLiterals(readRepo(file), knownPlayIds, prodManifestIds);
    for (const hit of hits) violations.push(`${file}: "${hit}"`);
  }
  assert.deepEqual(violations, [], `Raw DOM ID literals found:\n${violations.join('\n')}`);
});

test('dom-visibility setShown is the sole visibility writer across web/play/*.ts', () => {
  const playDir = new URL('web/play/', REPO_ROOT);
  const violations: string[] = [];
  const forbidden = /\.(?:hidden\s*=|style\.display\b)|(?:setAttribute|removeAttribute)\(\s*['"]hidden['"]/g;
  for (const file of readdirSync(playDir)) {
    if (!file.endsWith('.ts') || file === 'dom-visibility.ts') continue;
    const cleaned = stripComments(readRepo(`web/play/${file}`));
    for (const m of cleaned.matchAll(forbidden)) {
      violations.push(`web/play/${file}: ${m[0]}`);
    }
  }
  assert.deepEqual(violations, [], `Direct visibility writes outside dom-visibility.ts:\n${violations.join('\n')}`);
});

test('negative controls: duplicate/missing PLAY_IDS and raw ID literals fail the guards', () => {
  const known = new Set<string>(Object.values(PLAY_IDS));
  const prod = new Set(['overlay', 'start-btn']);
  assert.deepEqual(findRawIdLiterals("doc.querySelector('#v2-room-id')", known, prod), ['#v2-room-id']);
  assert.deepEqual(findRawIdLiterals("doc.getElementById('v2-rom-overlay')", known, prod), ['v2-rom-overlay']);
  assert.deepEqual(findRawIdLiterals("doc.getElementById('start-btn')", known, prod), ['start-btn']);
  assert.deepEqual(findRawIdLiterals("doc.getElementById('v2-brand-new')", known, prod), ['v2-brand-new']);
  assert.deepEqual(findRawIdLiterals("el.className = 'v2-canvas'; // #v2-stage", known, prod), []);
});
