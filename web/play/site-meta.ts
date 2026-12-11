/**
 * Pure footer, About, version, and changelog view-models for v2 Play.
 * Re-exported from `web/site/site-model.ts` (zero DOM, zero `web/src/` imports, zero Zod).
 */
export {
  ABOUT_LINKS,
  buildAboutView,
  buildChangelogView,
  dedicationLine,
  FOOTER_ITEMS,
  formatVersionLabel,
  LINEAGE,
  parseChangelogJson,
  parseVersionJson,
  STORY_PARAGRAPHS,
  type AboutModalView,
  type ChangelogChange,
  type ChangelogEntryView,
  type ChangelogRelease,
  type ChangelogReleaseView,
  type FooterActionItem,
  type LineageEntry,
  type VersionInfo,
} from '../site/site-model.ts';
