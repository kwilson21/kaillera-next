import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  decodeChangelog as prodDecodeChangelog,
  decodeVersionFile as prodDecodeVersionFile,
  dedicationLine as prodDedicationLine,
  type StaticJson,
} from '../../web/src/site/version.ts';
import {
  buildAboutView,
  buildChangelogView,
  dedicationLine,
  FOOTER_ITEMS,
  formatVersionLabel,
  parseChangelogJson,
  parseVersionJson,
  type ChangelogRelease,
} from '../../web/play/site-meta.ts';

const REPO_ROOT = new URL('../../', import.meta.url);
const readRepo = (rel: string): string => readFileSync(new URL(rel, REPO_ROOT), 'utf8');

function shuffleWithSeed(items: readonly ChangelogRelease[], seedInput: number): ChangelogRelease[] {
  const out = [...items];
  let state = seedInput | 0;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const j = (state >>> 0) % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

test('version and changelog parsing match prod version.ts oracle on static assets', () => {
  const rawVersion = readRepo('web/static/version.json');
  const rawChangelog = readRepo('web/static/changelog.json');

  // SAFETY: JSON files in web/static are repo-owned JSON matching StaticJson shape; asserted below.
  const prodVersion = prodDecodeVersionFile(JSON.parse(rawVersion) as StaticJson);
  const v2Version = parseVersionJson(rawVersion);
  assert.ok(v2Version !== null);
  assert.equal(v2Version.version, prodVersion);
  assert.equal(formatVersionLabel(v2Version.version), `v${prodVersion}`);
  assert.equal(formatVersionLabel(null), '');

  // SAFETY: changelog.json is a repo-owned release array matching StaticJson; asserted below.
  const prodChangelog = prodDecodeChangelog(JSON.parse(rawChangelog) as StaticJson);
  const v2Changelog = parseChangelogJson(rawChangelog);
  assert.ok(prodChangelog !== null && v2Changelog !== null);
  assert.equal(v2Changelog.length, prodChangelog.length);
  assert.equal(v2Changelog[0]?.version, prodChangelog[0]?.version);

  const view = buildChangelogView(v2Changelog);
  assert.equal(view[0]?.expandedByDefault, true);
  assert.equal(view[0]?.versionLabel, `v${prodChangelog[0]!.version}`);
  assert.equal(view[1]?.expandedByDefault, false);
});

test('buildChangelogView always orders entries newest-first regardless of input permutation', () => {
  const sample: readonly ChangelogRelease[] = [
    { version: '0.78.0', date: '2026-12-02', changes: [{ type: 'feat', message: 'newest' }] },
    { version: '0.77.0', date: '2026-12-01', changes: [{ type: 'feat', message: 'same day newer' }] },
    { version: '0.76.3', date: '2026-12-01', changes: [{ type: 'fix', message: 'same day older' }] },
    { version: '0.76.0', date: '2026-11-30', changes: [{ type: 'fix', message: 'nov' }] },
    { version: '0.21.0', date: '2026-04-10', changes: [{ type: 'feat', message: 'agent' }] },
  ];
  const expectedOrder = sample.map((r) => r.version);

  for (let seed = 1; seed <= 50; seed += 1) {
    const view = buildChangelogView(shuffleWithSeed(sample, seed));
    assert.deepEqual(
      view.map((r) => r.version),
      expectedOrder,
    );
    assert.equal(view[0]?.expandedByDefault, true);
    for (let i = 1; i < view.length; i += 1) {
      assert.equal(view[i]?.expandedByDefault, false);
    }
  }

  const formatted = buildChangelogView(sample);
  assert.equal(formatted[0]?.changes[0]?.kind, 'feature');
  assert.equal(formatted[0]?.changes[0]?.prefix, '+');
  assert.equal(formatted[2]?.changes[0]?.kind, 'other');
  assert.equal(formatted[2]?.changes[0]?.prefix, '•');
});

test('about, footer, dedication, and malformed JSON handling match prod contracts', () => {
  assert.deepEqual(
    FOOTER_ITEMS.map((item) => item.kind),
    ['github', 'support', 'about', 'version'],
  );
  assert.equal(dedicationLine('0.21.0'), prodDedicationLine('0.21.0'));
  assert.equal(dedicationLine('0.78.0'), prodDedicationLine('0.78.0'));

  const aboutDedicated = buildAboutView('0.21.0');
  assert.equal(aboutDedicated.dedication, "v0.21.0 — Agent's Version");
  assert.equal(aboutDedicated.lineage.length, 12);
  assert.equal(aboutDedicated.lineage[11]?.project, 'kaillera-next');
  assert.equal(aboutDedicated.storyParagraphs.length, 5);

  assert.equal(parseVersionJson('not json'), null);
  assert.equal(parseVersionJson('{"version":123}'), null);
  assert.equal(parseChangelogJson('not json'), null);
  assert.equal(parseChangelogJson('[{"version":"1.0.0"}]'), null);
});

test('site-meta.ts is pure (zero DOM references, zero web/src imports, zero zod/eval)', () => {
  const raw = readFileSync(new URL('../../web/play/site-meta.ts', import.meta.url), 'utf8');
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /web\/src\//);
  assert.doesNotMatch(code, /from\s+['"]zod['"]/);
  assert.doesNotMatch(code, /\bnew\s+Function\b/);
  assert.doesNotMatch(code, /\b(document|window|navigator|HTMLElement)\b/);
});
