/**
 * Pure site chrome models: About modal, version label formatting, dedication line,
 * lineage, story, `/static/version.json`, and newest-first `/static/changelog.json`.
 *
 * Zero DOM, zero `window.*`, zero `web/src/` imports, zero Zod.
 */

export const VERSION_RETRY_MS = 3000;
export const VERSION_ATTEMPTS = 40;

export interface VersionInfo {
  readonly version: string;
  readonly commit?: string;
}

export interface ChangelogChange {
  readonly type: string;
  readonly message: string;
}

export interface ChangelogRelease {
  readonly version: string;
  readonly date: string;
  readonly changes: readonly ChangelogChange[];
}

type JsonScalar = string | number | boolean | null;
interface UncheckedSiteFields {
  readonly version?: JsonScalar | UncheckedSiteFields | JsonScalar[];
  readonly commit?: JsonScalar | UncheckedSiteFields | JsonScalar[];
  readonly date?: JsonScalar | UncheckedSiteFields | JsonScalar[];
  readonly changes?: JsonScalar | UncheckedSiteFields | UncheckedSiteFields[];
  readonly type?: JsonScalar | UncheckedSiteFields | JsonScalar[];
  readonly message?: JsonScalar | UncheckedSiteFields | JsonScalar[];
}
type SiteJsonValue = JsonScalar | UncheckedSiteFields | (JsonScalar | UncheckedSiteFields)[];

function asObject(val: SiteJsonValue | undefined): UncheckedSiteFields | null {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return null;
  return val;
}

export interface FooterActionItem {
  readonly kind: 'github' | 'support' | 'about' | 'version';
  readonly label: string;
  readonly href: string | null;
  readonly title: string;
}

export const FOOTER_ITEMS: readonly FooterActionItem[] = [
  { kind: 'github', label: 'GitHub', href: 'https://github.com/kwilson21/kaillera-next', title: 'View on GitHub' },
  { kind: 'support', label: 'Support', href: 'https://ko-fi.com/kazonwilson', title: 'Support on Ko-fi' },
  { kind: 'about', label: 'About', href: null, title: 'About kaillera-next' },
  { kind: 'version', label: '', href: null, title: 'View changelog' },
] as const;

export interface LineageEntry {
  readonly project: string;
  readonly author: string;
}

export const LINEAGE: readonly LineageEntry[] = [
  { project: 'Kaillera (2001)', author: 'Christophe Thibault' },
  { project: 'EmuLinker', author: 'Moosehead' },
  { project: 'EmuLinker SF', author: 'Suprafast' },
  { project: 'SupraClient', author: 'Suprafast' },
  { project: 'n02 p2p', author: 'Jugoso, Killer Civilian' },
  { project: 'Project64k', author: 'Hotquik' },
  { project: 'AQZ NetPlay', author: 'CoderTimZ, CEnnis91' },
  { project: 'Ownasaurus Client', author: 'Ownasaurus' },
  { project: 'EmuLinker X', author: 'Near, Firo, Ownasaurus, Agent 21' },
  { project: 'EmuLinker-K', author: 'hopskipnfall' },
  { project: 'Kaillera Reborn', author: 'God-Weapon & community' },
  { project: 'kaillera-next', author: 'Agent 21' },
] as const;

export const ABOUT_LINKS: readonly { readonly label: string; readonly url: string }[] = [
  { label: 'GitHub', url: 'https://github.com/kwilson21/kaillera-next' },
  { label: 'Support (Ko-fi)', url: 'https://ko-fi.com/kazonwilson' },
] as const;

export const STORY_PARAGRAPHS: readonly string[] = [
  `It started at my grandparents' house. I was bored with nothing to do when my grandfather asked if I wanted to play Sonic. There was no Sega in sight — he pointed me to the PC. A data CD on the desk had a Sega emulator and some ROMs. I figured out how to set it up and played Sonic on an emulator for the first time.`,
  `A year or two later, I got curious at home and found the same emulator online. That led me to Project64, where I discovered I could play Super Smash Bros. 64 — a game I'd only played once as a kid and always wanted to play again.`,
  `Then I found the netplay tab. That's how I discovered Kaillera — and started playing SSB64 online with people from all over. I made a lot of friends through that community.`,
  `I always wanted to fix the problems with the emulator, the server, and the clients. But I was only 9 to 12 years old. Learning C++ and Java felt impossible. I got involved with the community efforts to improve things as best I could, eventually moved on, but never forgot about it.`,
  `Now, with the help of AI, I'm finally building what I always wanted Kaillera to be.`,
] as const;

const VERSION_DEDICATIONS = new Map<string, string>([['0.21.0', "Agent's Version"]]);

/** Formats a version string identically to prod (`v0.78.0`, or `''` when absent). */
export function formatVersionLabel(version: string | null | undefined): string {
  const trimmed = (version ?? '').trim();
  return trimmed.length > 0 ? `v${trimmed}` : '';
}

/** Returns the special dedication line for a version if one exists, otherwise `null`. */
export function dedicationLine(version: string | null | undefined): string | null {
  const trimmed = (version ?? '').trim();
  if (trimmed.length === 0) return null;
  const dedication = VERSION_DEDICATIONS.get(trimmed);
  return dedication ? `v${trimmed} — ${dedication}` : null;
}

/** Parses `/static/version.json` JSON text; returns `null` on invalid JSON or schema mismatch. */
export function parseVersionJson(rawJson: string): VersionInfo | null {
  let raw: SiteJsonValue;
  try {
    // SAFETY: JSON.parse output is immediately narrowed via typeof and structural field checks below.
    raw = JSON.parse(rawJson) as SiteJsonValue;
  } catch {
    return null;
  }
  const fields = asObject(raw);
  if (fields === null || typeof fields.version !== 'string' || fields.version.length === 0) return null;
  if (fields.commit !== undefined && typeof fields.commit !== 'string') return null;
  return fields.commit !== undefined ? { version: fields.version, commit: fields.commit } : { version: fields.version };
}

/** Parses `/static/changelog.json` JSON text; returns `null` on invalid JSON or schema mismatch. */
export function parseChangelogJson(rawJson: string): readonly ChangelogRelease[] | null {
  let raw: SiteJsonValue;
  try {
    // SAFETY: JSON.parse output is immediately narrowed via Array.isArray and typeof field checks below.
    raw = JSON.parse(rawJson) as SiteJsonValue;
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const releases: ChangelogRelease[] = [];
  for (const entry of raw) {
    const fields = asObject(entry);
    if (fields === null) return null;
    if (typeof fields.version !== 'string' || fields.version.length === 0) return null;
    if (typeof fields.date !== 'string' || fields.date.length === 0) return null;
    if (!Array.isArray(fields.changes)) return null;
    const changes: ChangelogChange[] = [];
    for (const item of fields.changes) {
      const changeFields = asObject(item);
      if (changeFields === null) return null;
      if (typeof changeFields.type !== 'string' || typeof changeFields.message !== 'string') return null;
      changes.push({ type: changeFields.type, message: changeFields.message });
    }
    releases.push({ version: fields.version, date: fields.date, changes });
  }
  return releases;
}

export interface AboutModalView {
  readonly title: string;
  readonly dedication: string | null;
  readonly lineage: readonly LineageEntry[];
  readonly lineageFootnote: string;
  readonly links: readonly { readonly label: string; readonly url: string }[];
  readonly storyTitle: string;
  readonly storyParagraphs: readonly string[];
}

export function buildAboutView(version: string | null | undefined): AboutModalView {
  return {
    title: 'kaillera-next',
    dedication: dedicationLine(version),
    lineage: LINEAGE,
    lineageFootnote: '...and the countless others who kept Kaillera alive',
    links: ABOUT_LINKS,
    storyTitle: 'The Story',
    storyParagraphs: STORY_PARAGRAPHS,
  };
}

export interface ChangelogEntryView {
  readonly kind: 'feature' | 'other';
  readonly prefix: '+' | '•';
  readonly message: string;
}

export interface ChangelogReleaseView {
  readonly version: string;
  readonly versionLabel: string;
  readonly date: string;
  readonly expandedByDefault: boolean;
  readonly changes: readonly ChangelogEntryView[];
}

function parseSemverParts(version: string): readonly [number, number, number] {
  const parts = version.split('.');
  const major = Number.parseInt(parts[0] ?? '0', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);
  const patch = Number.parseInt(parts[2] ?? '0', 10);
  return [Number.isFinite(major) ? major : 0, Number.isFinite(minor) ? minor : 0, Number.isFinite(patch) ? patch : 0];
}

function compareReleasesNewestFirst(a: ChangelogRelease, b: ChangelogRelease): number {
  if (a.date !== b.date) return a.date > b.date ? -1 : 1;
  const pa = parseSemverParts(a.version);
  const pb = parseSemverParts(b.version);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return (pb[i] ?? 0) - (pa[i] ?? 0);
  }
  return 0;
}

/** Builds the changelog view sorted newest-first with prod version labels and feature/other prefixes. */
export function buildChangelogView(releases: readonly ChangelogRelease[]): readonly ChangelogReleaseView[] {
  const sorted = [...releases].sort(compareReleasesNewestFirst);
  const out: ChangelogReleaseView[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const release = sorted[i]!;
    const changes: ChangelogEntryView[] = [];
    for (const c of release.changes) {
      const isFeature = c.type === 'feat';
      changes.push({
        kind: isFeature ? 'feature' : 'other',
        prefix: isFeature ? '+' : '•',
        message: c.message,
      });
    }
    out.push({
      version: release.version,
      versionLabel: formatVersionLabel(release.version),
      date: release.date,
      expandedByDefault: i === 0,
      changes,
    });
  }
  return out;
}
