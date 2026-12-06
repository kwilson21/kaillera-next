/**
 * Stage 1 play-shell parity checker (pure, no I/O).
 *
 * `web/play.html` plus `/static/play.css` is the parity oracle: the v2 play shell must reuse the
 * production element IDs so the production stylesheet applies unchanged. The manifest records the
 * IDs, key classes and IDs deliberately removed; this module checks an HTML string against it and
 * separately enforces the strict-CSP rules (no `style=`, `<style>`, inline `<script>`, `on*=`).
 */

export interface RemovedId {
  readonly id: string;
  readonly source: string;
  readonly reason: string;
}

export interface ParityManifest {
  readonly source: { readonly file: string; readonly commit: string };
  /** Required production IDs mapped to the production element tag name. */
  readonly ids: Readonly<Record<string, string>>;
  /** Tag the v2 shell uses when it intentionally differs from production (owner-approved changes). */
  readonly v2TagOverrides: Readonly<Record<string, string>>;
  readonly removedIds: readonly RemovedId[];
  /** Borderline IDs (EmulatorJS/Socket.IO era) inspected and deliberately kept, with the reason. */
  readonly reviewedAndKept: readonly { readonly id: string; readonly reason: string }[];
  readonly requiredClasses: readonly string[];
  readonly requiredStylesheets: readonly string[];
}

export interface TagInfo {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
}

export type ParityTarget = 'prod' | 'v2';

export interface ParityReport {
  readonly ok: boolean;
  readonly missingIds: readonly string[];
  readonly tagMismatches: readonly string[];
  readonly duplicateIds: readonly string[];
  /** Removed IDs still present (only enforced for the v2 target). */
  readonly presentRemovedIds: readonly string[];
  readonly missingClasses: readonly string[];
  readonly missingStylesheets: readonly string[];
}

export interface CspViolation {
  readonly rule: 'style-attribute' | 'style-element' | 'inline-script' | 'inline-handler' | 'javascript-url';
  readonly detail: string;
}

const RAW_TEXT_TAGS = new Set(['script', 'style']);
const TAG_RE = /<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/y;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Tokenises start tags; skips comments and the raw text of `<script>`/`<style>`. */
export function scanTags(html: string): TagInfo[] {
  const tags: TagInfo[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    TAG_RE.lastIndex = lt;
    const m = TAG_RE.exec(html);
    if (!m) {
      i = lt + 1;
      continue;
    }
    const name = (m[1] ?? '').toLowerCase();
    const attrs = new Map<string, string>();
    for (const a of (m[2] ?? '').matchAll(ATTR_RE)) {
      const key = (a[1] ?? '').toLowerCase();
      if (!attrs.has(key)) attrs.set(key, a[2] ?? a[3] ?? a[4] ?? '');
    }
    tags.push({ name, attrs });
    i = lt + m[0].length;
    if (RAW_TEXT_TAGS.has(name)) {
      const close = html.toLowerCase().indexOf(`</${name}`, i);
      i = close === -1 ? html.length : close;
    }
  }
  return tags;
}

/** Strict-CSP violations: inline style/script/handlers cannot run under `default-src 'self'`. */
export function checkStrictCsp(html: string): CspViolation[] {
  const out: CspViolation[] = [];
  for (const tag of scanTags(html)) {
    const id = tag.attrs.get('id');
    const where = id === undefined ? `<${tag.name}>` : `<${tag.name} id="${id}">`;
    if (tag.name === 'style') out.push({ rule: 'style-element', detail: where });
    if (tag.name === 'script' && !tag.attrs.has('src')) out.push({ rule: 'inline-script', detail: where });
    for (const [key, value] of tag.attrs) {
      if (key === 'style') out.push({ rule: 'style-attribute', detail: where });
      else if (/^on[a-z]+$/.test(key)) out.push({ rule: 'inline-handler', detail: `${where} ${key}` });
      else if ((key === 'href' || key === 'src') && /^\s*javascript:/i.test(value)) {
        out.push({ rule: 'javascript-url', detail: `${where} ${key}` });
      }
    }
  }
  return out;
}

/** Checks an HTML document's IDs, tags, key classes and stylesheets against the manifest. */
export function checkPlayHtmlParity(html: string, manifest: ParityManifest, target: ParityTarget = 'v2'): ParityReport {
  const tags = scanTags(html);
  const tagById = new Map<string, string>();
  const seen = new Set<string>();
  const duplicateIds = new Set<string>();
  const classes = new Set<string>();
  const stylesheets = new Set<string>();
  for (const tag of tags) {
    const id = tag.attrs.get('id');
    if (id !== undefined) {
      if (seen.has(id)) duplicateIds.add(id);
      seen.add(id);
      tagById.set(id, tag.name);
    }
    for (const c of (tag.attrs.get('class') ?? '').split(/\s+/)) if (c !== '') classes.add(c);
    if (tag.name === 'link' && tag.attrs.get('rel') === 'stylesheet') stylesheets.add(tag.attrs.get('href') ?? '');
  }
  const missingIds: string[] = [];
  const tagMismatches: string[] = [];
  for (const [id, prodTag] of Object.entries(manifest.ids)) {
    const actual = tagById.get(id);
    if (actual === undefined) {
      missingIds.push(id);
      continue;
    }
    const expected = target === 'v2' ? (manifest.v2TagOverrides[id] ?? prodTag) : prodTag;
    if (actual !== expected) tagMismatches.push(`${id}: expected <${expected}>, found <${actual}>`);
  }
  const presentRemovedIds = target === 'v2' ? manifest.removedIds.map((r) => r.id).filter((id) => tagById.has(id)) : [];
  const missingClasses = manifest.requiredClasses.filter((c) => !classes.has(c));
  const missingStylesheets = manifest.requiredStylesheets.filter((s) => !stylesheets.has(s));
  const ok =
    missingIds.length === 0 &&
    tagMismatches.length === 0 &&
    duplicateIds.size === 0 &&
    presentRemovedIds.length === 0 &&
    missingClasses.length === 0 &&
    missingStylesheets.length === 0;
  return {
    ok,
    missingIds,
    tagMismatches,
    duplicateIds: [...duplicateIds],
    presentRemovedIds,
    missingClasses,
    missingStylesheets,
  };
}

/** All element IDs in document order (used to prove the manifest matches the pinned oracle). */
export function collectIds(html: string): string[] {
  return scanTags(html).flatMap((t) => {
    const id = t.attrs.get('id');
    return id === undefined ? [] : [id];
  });
}
