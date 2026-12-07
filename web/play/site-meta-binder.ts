import { PLAY_IDS } from './play-ids.ts';
import { setShown } from './shell-binder.ts';
import {
  buildAboutView,
  buildChangelogView,
  formatVersionLabel,
  parseChangelogJson,
  parseVersionJson,
  type ChangelogRelease,
} from './site-meta.ts';

export const DEFAULT_SITE_META_FETCH_TIMEOUT_MS = 5_000;

export interface SiteMetaBinderOptions {
  readonly doc: Document;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly fetchTimeoutMs?: number | undefined;
}

export interface SiteMetaBinderHandle {
  loadVersion(): Promise<string | null>;
  openAbout(): void;
  openChangelog(): Promise<void>;
  dispose(): void;
}

interface DialogCard {
  readonly dialog: HTMLDialogElement;
  readonly card: HTMLElement;
}

function createDialogCard(doc: Document, title: string, onClose: () => void): DialogCard {
  const dialog = doc.createElement('dialog');
  dialog.className = 'site-meta-dialog';
  setShown(dialog, false);

  const card = doc.createElement('div');
  card.className = 'overlay-card';

  const header = doc.createElement('div');
  header.className = 'card-header';
  const heading = doc.createElement('h2');
  heading.textContent = title;
  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'small-btn';
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', onClose);
  header.append(heading, closeBtn);
  card.appendChild(header);
  dialog.appendChild(card);

  dialog.addEventListener('click', (ev) => {
    if (ev.target === dialog) onClose();
  });
  return { dialog, card };
}

/** Binds `#kn-about` and `#kn-version` footer controls to pure `site-meta.ts` views without inline styles. */
export function bindSiteMetaDom(opts: SiteMetaBinderOptions): SiteMetaBinderHandle {
  const { doc } = opts;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? DEFAULT_SITE_META_FETCH_TIMEOUT_MS;
  const aboutEl = doc.getElementById(PLAY_IDS.knAbout);
  const versionEl = doc.getElementById(PLAY_IDS.knVersion);

  let currentVersion: string | null = null;
  let cachedChangelog: readonly ChangelogRelease[] | null = null;
  let activeDialog: HTMLDialogElement | null = null;
  const activeControllers = new Set<AbortController>();

  const fetchTextBounded = async (url: string): Promise<string | null> => {
    if (!fetchImpl) return null;
    const controller = new AbortController();
    activeControllers.add(controller);
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('site-meta fetch aborted')), { once: true });
    });
    const timer = globalThis.setTimeout(() => {
      controller.abort();
    }, fetchTimeoutMs);
    try {
      const res = await Promise.race([fetchImpl(url, { signal: controller.signal }), aborted]);
      if (!res.ok) return null;
      return await Promise.race([res.text(), aborted]);
    } catch {
      return null;
    } finally {
      globalThis.clearTimeout(timer);
      activeControllers.delete(controller);
    }
  };

  const closeActive = (): void => {
    if (!activeDialog) return;
    activeDialog.close?.();
    setShown(activeDialog, false);
    activeDialog.remove?.();
    activeDialog = null;
  };

  const openModal = (dialog: HTMLDialogElement): void => {
    closeActive();
    activeDialog = dialog;
    doc.body?.appendChild(dialog);
    setShown(dialog, true);
    dialog.showModal?.();
  };

  const loadVersion = async (): Promise<string | null> => {
    const raw = await fetchTextBounded('/static/version.json');
    if (raw === null) return null;
    const parsed = parseVersionJson(raw);
    if (!parsed) return null;
    currentVersion = parsed.version;
    const label = formatVersionLabel(parsed.version);
    if (versionEl) {
      versionEl.textContent = label;
      setShown(versionEl, label.length > 0);
    }
    return label;
  };

  const openAbout = (): void => {
    const view = buildAboutView(currentVersion);
    const { dialog, card } = createDialogCard(doc, view.title, closeActive);
    if (view.dedication) {
      const ded = doc.createElement('p');
      ded.className = 'opt-hint';
      ded.textContent = view.dedication;
      card.appendChild(ded);
    }
    const list = doc.createElement('ul');
    for (const entry of view.lineage) {
      const li = doc.createElement('li');
      li.textContent = `${entry.project} — ${entry.author}`;
      list.appendChild(li);
    }
    card.appendChild(list);

    const storyHeading = doc.createElement('h3');
    storyHeading.textContent = view.storyTitle;
    card.appendChild(storyHeading);
    for (const paragraph of view.storyParagraphs) {
      const p = doc.createElement('p');
      p.textContent = paragraph;
      card.appendChild(p);
    }
    const linksRow = doc.createElement('div');
    linksRow.className = 'overlay-footer';
    for (const link of view.links) {
      const a = doc.createElement('a');
      a.href = link.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.className = 'footer-link';
      a.textContent = link.label;
      linksRow.appendChild(a);
    }
    card.appendChild(linksRow);
    openModal(dialog);
  };

  const openChangelog = async (): Promise<void> => {
    if (!cachedChangelog) {
      const raw = await fetchTextBounded('/static/changelog.json');
      if (raw !== null) cachedChangelog = parseChangelogJson(raw);
    }
    if (!cachedChangelog) return;
    const releases = buildChangelogView(cachedChangelog);
    const { dialog, card } = createDialogCard(doc, 'Changelog', closeActive);
    for (const rel of releases) {
      const details = doc.createElement('details');
      if (rel.expandedByDefault) details.setAttribute('open', '');
      const summary = doc.createElement('summary');
      summary.textContent = `${rel.versionLabel} (${rel.date})`;
      details.appendChild(summary);
      const ul = doc.createElement('ul');
      for (const ch of rel.changes) {
        const li = doc.createElement('li');
        li.textContent = `${ch.prefix} ${ch.message}`;
        ul.appendChild(li);
      }
      details.appendChild(ul);
      card.appendChild(details);
    }
    openModal(dialog);
  };

  const onAboutClick = (): void => {
    openAbout();
  };
  const onAboutKey = (ev: Event): void => {
    if ('key' in ev && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      openAbout();
    }
  };
  const onVersionClick = (): void => {
    void openChangelog();
  };

  aboutEl?.addEventListener('click', onAboutClick);
  aboutEl?.addEventListener('keydown', onAboutKey);
  versionEl?.addEventListener('click', onVersionClick);

  return {
    loadVersion,
    openAbout,
    openChangelog,
    dispose(): void {
      for (const controller of activeControllers) controller.abort();
      activeControllers.clear();
      aboutEl?.removeEventListener('click', onAboutClick);
      aboutEl?.removeEventListener('keydown', onAboutKey);
      versionEl?.removeEventListener('click', onVersionClick);
      closeActive();
    },
  };
}
