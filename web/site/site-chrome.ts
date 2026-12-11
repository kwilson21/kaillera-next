/**
 * CSP-clean v2 Site Chrome DOM binders: About modal (`#kn-about`), Version/Changelog modal
 * (`#kn-version`), Version Guard, and Feedback orchestration.
 *
 * Zero `innerHTML`, zero inline `style=`, zero `.style.*` writes, zero `window.*`, zero `any`.
 */
import type { SessionReportView } from './feedback-model.ts';
import { bindFeedbackChrome, type FeedbackChromeHandle, type FeedbackChromeOptions } from './feedback-chrome.ts';
import {
  buildAboutView,
  buildChangelogView,
  formatVersionLabel,
  parseChangelogJson,
  parseVersionJson,
  VERSION_ATTEMPTS,
  VERSION_RETRY_MS,
  type ChangelogRelease,
} from './site-model.ts';
import { startVersionGuard, type MismatchReport, type VersionGuardHandle } from './version-guard.ts';
import {
  appendChildren,
  defaultStorage,
  fetchTextBounded,
  makeEl,
  readStorageItem,
  removeStorageItem,
  setElementShown,
  toggleClass,
  writeStorageItem,
  type SafeStorageLike,
} from './site-dom.ts';

export { bindFeedbackChrome, type FeedbackChromeHandle, type FeedbackChromeOptions };
export {
  appendChildren,
  defaultStorage,
  fetchTextBounded,
  makeEl,
  readStorageItem,
  removeStorageItem,
  setElementShown,
  toggleClass,
  writeStorageItem,
  type SafeStorageLike,
};
export { hasClass } from './site-dom.ts';
export const DEFAULT_SITE_FETCH_TIMEOUT_MS = 5_000;

function queryAllById(doc: Document, id: string): HTMLElement[] {
  if (typeof doc.querySelectorAll === 'function') {
    const found = Array.from(doc.querySelectorAll(`#${id}`)).filter(
      (n): n is HTMLElement => n !== null && typeof n === 'object',
    );
    if (found.length > 0) return found;
  }
  const single = doc.getElementById(id);
  return single ? [single] : [];
}

export interface SiteMetaOptions {
  readonly doc: Document;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly fetchTimeoutMs?: number | undefined;
  readonly retryOnFailure?: boolean | undefined;
}

export interface SiteMetaHandle {
  loadVersion(): Promise<string | null>;
  openAbout(): void;
  openChangelog(): Promise<void>;
  dispose(): void;
}

interface DialogCard {
  readonly dialog: HTMLDialogElement;
  readonly card: HTMLDivElement;
}

/** Binds `#kn-about` and `#kn-version` controls to CSP-clean `<dialog>` modals (zero `innerHTML`, zero `.style.*`). */
export function bindSiteMeta(opts: SiteMetaOptions): SiteMetaHandle {
  const { doc } = opts;
  const fetchImpl =
    opts.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_SITE_FETCH_TIMEOUT_MS;
  const aboutControls = queryAllById(doc, 'kn-about');
  const versionControls = queryAllById(doc, 'kn-version');

  let disposed = false;
  let currentVersion: string | null = null;
  let cachedChangelog: readonly ChangelogRelease[] | null = null;
  let activeDialog: HTMLDialogElement | null = null;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const controllers = new Set<AbortController>();

  const closeActive = (): void => {
    if (!activeDialog) return;
    activeDialog.close?.();
    setElementShown(activeDialog, false);
    activeDialog.remove?.();
    activeDialog = null;
  };

  const openDialogCard = (title: string, dialogClass: string, titleClass = 'kn-site-dialog-title'): DialogCard => {
    const dialog = makeEl(doc, 'dialog', `kn-site-dialog ${dialogClass}`);
    setElementShown(dialog, false);
    const card = makeEl(doc, 'div', 'kn-site-dialog-card');
    const header = makeEl(doc, 'div', 'kn-site-dialog-header');
    const heading = makeEl(doc, 'h2', titleClass, title);
    const closeBtn = makeEl(doc, 'button', 'kn-site-dialog-close', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.addEventListener('click', closeActive);
    appendChildren(header, heading, closeBtn);
    appendChildren(card, header);
    appendChildren(dialog, card);
    dialog.addEventListener('click', (ev) => {
      if (ev.target === dialog) closeActive();
    });
    dialog.addEventListener('cancel', (ev) => {
      ev.preventDefault();
      closeActive();
    });
    return { dialog, card };
  };

  const showModal = (dialog: HTMLDialogElement): void => {
    if (disposed) return;
    closeActive();
    activeDialog = dialog;
    doc.body?.appendChild(dialog);
    setElementShown(dialog, true);
    dialog.showModal?.();
  };

  const openAbout = (): void => {
    if (disposed) return;
    const view = buildAboutView(currentVersion);
    const { dialog, card } = openDialogCard(view.title, 'kn-about-dialog', 'kn-about-title');
    if (view.dedication) card.appendChild(makeEl(doc, 'p', 'kn-about-dedication', view.dedication));

    const lineage = makeEl(doc, 'div', 'kn-about-lineage');
    for (const entry of view.lineage) {
      const row = makeEl(doc, 'div', 'kn-about-lineage-row');
      appendChildren(
        row,
        makeEl(doc, 'strong', 'kn-about-project', entry.project),
        makeEl(doc, 'span', 'kn-about-author', ` — ${entry.author}`),
      );
      lineage.appendChild(row);
    }
    lineage.appendChild(makeEl(doc, 'div', 'kn-about-footnote', view.lineageFootnote));
    card.appendChild(lineage);

    const linksRow = makeEl(doc, 'div', 'kn-about-links');
    for (const link of view.links) {
      const a = makeEl(doc, 'a', 'kn-about-link', link.label);
      a.href = link.url;
      a.target = '_blank';
      a.rel = 'noopener';
      linksRow.appendChild(a);
    }
    card.appendChild(linksRow);

    const storyDetails = makeEl(doc, 'details', 'kn-about-story');
    storyDetails.appendChild(makeEl(doc, 'summary', 'kn-about-story-summary', view.storyTitle));
    for (const text of view.storyParagraphs) {
      storyDetails.appendChild(makeEl(doc, 'p', 'kn-about-story-p', text));
    }
    card.appendChild(storyDetails);
    showModal(dialog);
  };

  const openChangelog = async (): Promise<void> => {
    if (disposed) return;
    if (!cachedChangelog) {
      const res = await fetchTextBounded(fetchImpl, '/static/changelog.json', fetchTimeoutMs, controllers);
      if (res?.ok) cachedChangelog = parseChangelogJson(res.text);
    }
    if (disposed || !cachedChangelog) return;
    const releases = buildChangelogView(cachedChangelog);
    const { dialog, card } = openDialogCard('Changelog', 'kn-changelog-dialog');
    for (const rel of releases) {
      const details = makeEl(doc, 'details', 'kn-changelog-release');
      if (rel.expandedByDefault) details.setAttribute('open', '');
      const summary = makeEl(doc, 'summary', 'kn-changelog-summary');
      appendChildren(
        summary,
        makeEl(doc, 'strong', 'kn-changelog-version', rel.versionLabel),
        makeEl(doc, 'span', 'kn-changelog-date', rel.date),
      );
      details.appendChild(summary);
      const ul = makeEl(doc, 'ul', 'kn-changelog-list');
      for (const ch of rel.changes) {
        const li = makeEl(doc, 'li', 'kn-changelog-item');
        const badgeCls =
          ch.kind === 'feature'
            ? 'kn-changelog-badge kn-changelog-badge-feat'
            : 'kn-changelog-badge kn-changelog-badge-other';
        appendChildren(
          li,
          makeEl(doc, 'span', badgeCls, ch.prefix),
          makeEl(doc, 'span', 'kn-changelog-msg', ch.message),
        );
        ul.appendChild(li);
      }
      details.appendChild(ul);
      card.appendChild(details);
    }
    showModal(dialog);
  };

  let versionWired = false;
  const onAboutClick = (): void => openAbout();
  const onAboutKey = (ev: Event): void => {
    if ('key' in ev && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      openAbout();
    }
  };
  const onVersionClick = (): void => {
    void openChangelog();
  };
  const onVersionKey = (ev: Event): void => {
    if ('key' in ev && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      void openChangelog();
    }
  };

  const loadVersionAttempt = async (attempt: number): Promise<string | null> => {
    if (disposed) return null;
    const res = await fetchTextBounded(fetchImpl, '/static/version.json', fetchTimeoutMs, controllers);
    if (disposed) return null;
    const parsed = res?.ok ? parseVersionJson(res.text) : null;
    if (!parsed) {
      if (!disposed && opts.retryOnFailure && attempt < VERSION_ATTEMPTS) {
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          void loadVersionAttempt(attempt + 1);
        }, VERSION_RETRY_MS);
      }
      return null;
    }
    currentVersion = parsed.version;
    const label = formatVersionLabel(parsed.version);
    for (const el of versionControls) {
      el.textContent = label;
      setElementShown(el, label.length > 0);
      if (!versionWired) {
        el.addEventListener('click', onVersionClick);
        el.addEventListener('keydown', onVersionKey);
      }
    }
    versionWired = true;
    return label;
  };

  for (const el of aboutControls) {
    el.addEventListener('click', onAboutClick);
    el.addEventListener('keydown', onAboutKey);
  }

  return {
    loadVersion: () => loadVersionAttempt(1),
    openAbout,
    openChangelog,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (retryTimer !== null) {
        globalThis.clearTimeout(retryTimer);
        retryTimer = null;
      }
      for (const c of controllers) c.abort();
      controllers.clear();
      for (const el of aboutControls) {
        el.removeEventListener('click', onAboutClick);
        el.removeEventListener('keydown', onAboutKey);
      }
      if (versionWired) {
        for (const el of versionControls) {
          el.removeEventListener('click', onVersionClick);
          el.removeEventListener('keydown', onVersionKey);
        }
      }
      closeActive();
    },
  };
}

export interface SiteChromeOptions {
  readonly doc?: Document | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly retryVersion?: boolean | undefined;
  readonly isMatchActive?: (() => boolean) | undefined;
  readonly onMismatch?: ((report: MismatchReport, line: string) => void) | undefined;
  readonly getSessionContext?: (() => SessionReportView | null) | undefined;
  readonly onToast?: ((message: string, tone: 'info' | 'success' | 'error') => void) | undefined;
  readonly onCloseMoreDropdown?: (() => void) | undefined;
  readonly storage?: SafeStorageLike | null | undefined;
}

export interface SiteChromeHandle {
  readonly siteMeta: SiteMetaHandle;
  readonly versionGuard: VersionGuardHandle;
  readonly feedback: FeedbackChromeHandle;
  dispose(): void;
}

/** Mounts About, Version/Changelog, Version Guard, and Feedback chrome on any v2 page. */
export function mountSiteChrome(opts: SiteChromeOptions = {}): SiteChromeHandle | null {
  const doc = opts.doc ?? (typeof globalThis.document !== 'undefined' ? globalThis.document : undefined);
  if (!doc) return null;
  const siteMeta = bindSiteMeta({
    doc,
    fetchImpl: opts.fetchImpl,
    retryOnFailure: opts.retryVersion ?? true,
  });
  void siteMeta.loadVersion();
  const versionGuard = startVersionGuard({
    doc,
    fetchImpl: opts.fetchImpl,
    isMatchActive: opts.isMatchActive,
    onMismatch: opts.onMismatch,
  });
  const feedback = bindFeedbackChrome({
    doc,
    fetchImpl: opts.fetchImpl,
    storage: opts.storage,
    getSessionContext: opts.getSessionContext,
    onToast: opts.onToast,
    onCloseMoreDropdown: opts.onCloseMoreDropdown,
  });
  return {
    siteMeta,
    versionGuard,
    feedback,
    dispose(): void {
      siteMeta.dispose();
      versionGuard.dispose();
      feedback.dispose();
    },
  };
}
