/**
 * CSP-clean Feedback FAB, Play toolbar menu entry, modal, and "How was your session?" prompt.
 *
 * Zero `innerHTML`, zero inline `style=`, zero `.style.*` writes, zero `window.*`, zero `any`.
 */
import {
  categoryOf,
  detectPage,
  fabHidden,
  FEEDBACK_CATEGORIES,
  FEEDBACK_PROMPT_KEY,
  FEEDBACK_SEEN_KEY,
  feedbackPayload,
  gatherContext,
  isGamePage,
  placeholderFor,
  PLAYER_NAME_KEY,
  promptInLobby,
  shouldShowIntroCallout,
  submitToast,
  validateFeedbackForm,
  type Category,
  type SessionReportView,
} from './feedback-model.ts';
import {
  appendChildren,
  defaultStorage,
  fetchTextBounded,
  hasClass,
  makeEl,
  readStorageItem,
  removeStorageItem,
  setElementShown,
  toggleClass,
  writeStorageItem,
  type SafeStorageLike,
} from './site-dom.ts';

const FEEDBACK_SUBMIT_TIMEOUT_MS = 8_000;

export interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: () => void): void;
  removeEventListener?(type: 'change', listener: () => void): void;
}

export interface FeedbackChromeOptions {
  readonly doc: Document;
  readonly location?: { readonly href: string; readonly pathname: string; readonly search: string } | undefined;
  readonly userAgent?: string | undefined;
  readonly storage?: SafeStorageLike | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly fetchTimeoutMs?: number | undefined;
  readonly getSessionContext?: (() => SessionReportView | null) | undefined;
  readonly onToast?: ((message: string, tone: 'info' | 'success' | 'error') => void) | undefined;
  readonly onCloseMoreDropdown?: (() => void) | undefined;
  readonly matchMedia?: ((query: string) => MediaQueryListLike) | undefined;
}

export interface FeedbackChromeHandle {
  open(): void;
  close(): void;
  prompt(): void;
  syncVisibility(): void;
  dispose(): void;
}

/** Creates CSP-clean feedback FAB, Play toolbar entry, modal, and "How was your session?" prompt. */
export function bindFeedbackChrome(opts: FeedbackChromeOptions): FeedbackChromeHandle {
  const { doc } = opts;
  const rawLoc = opts.location ?? (typeof globalThis.location !== 'undefined' ? globalThis.location : null);
  const loc = {
    href: rawLoc?.href ?? '/',
    pathname: rawLoc?.pathname ?? '/',
    search: rawLoc?.search ?? '',
  };
  const ua = opts.userAgent ?? (typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.userAgent : '');
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const fetchImpl =
    opts.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
  const fetchTimeoutMs = opts.fetchTimeoutMs ?? FEEDBACK_SUBMIT_TIMEOUT_MS;
  const gamePage = isGamePage(loc.pathname);

  let disposed = false;
  let selected: Category | null = null;
  let submitting = false;
  const timers = new Set<ReturnType<typeof globalThis.setTimeout>>();
  const controllers = new Set<AbortController>();
  const observers: MutationObserver[] = [];
  const activeToasts = new Set<HTMLDivElement>();

  const scheduleTimer = (fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> => {
    const id = globalThis.setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const showToast = (message: string, tone: 'info' | 'success' | 'error'): void => {
    if (disposed) return;
    if (opts.onToast) {
      opts.onToast(message, tone);
      return;
    }
    const toast = makeEl(doc, 'div', `kn-site-toast kn-site-toast-${tone}`, message);
    toast.setAttribute('role', 'status');
    doc.body?.appendChild(toast);
    activeToasts.add(toast);
    scheduleTimer(() => {
      activeToasts.delete(toast);
      toast.remove?.();
    }, 3000);
  };

  const fab = makeEl(doc, 'button', gamePage ? 'kn-fb-fab kn-fb-fab-play' : 'kn-fb-fab', '💬');
  fab.type = 'button';
  fab.setAttribute('aria-label', 'Send feedback');
  fab.appendChild(makeEl(doc, 'span', 'kn-fb-fab-tooltip', 'Send Feedback'));

  const backdrop = makeEl(doc, 'div', 'kn-fb-backdrop');
  backdrop.hidden = true;
  const modal = makeEl(doc, 'div', 'kn-fb-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'Send Feedback');
  setElementShown(modal, false);

  const header = makeEl(doc, 'div', 'kn-fb-header');
  const closeBtn = makeEl(doc, 'button', 'kn-fb-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  appendChildren(header, makeEl(doc, 'h3', '', 'Send Feedback'), closeBtn);

  const catRow = makeEl(doc, 'div', 'kn-fb-categories');
  const catButtons: HTMLButtonElement[] = [];
  for (const spec of FEEDBACK_CATEGORIES) {
    const btn = makeEl(doc, 'button', 'kn-fb-cat', `${spec.emoji} ${spec.label}`);
    btn.type = 'button';
    btn.setAttribute('data-cat', spec.key);
    catButtons.push(btn);
    catRow.appendChild(btn);
  }

  const msgLabel = makeEl(doc, 'label', 'kn-fb-label', 'Message');
  msgLabel.setAttribute('for', 'kn-fb-message');
  const messageBox = makeEl(doc, 'textarea', 'kn-fb-textarea');
  messageBox.id = 'kn-fb-message';
  messageBox.placeholder = placeholderFor(null);

  const emailInput = makeEl(doc, 'input', 'kn-fb-email');
  emailInput.id = 'kn-fb-email';
  emailInput.type = 'email';
  emailInput.placeholder = 'Email (optional, for follow-up)';

  const trapInput = makeEl(doc, 'input', 'kn-fb-hp');
  trapInput.name = 'company_fax';
  trapInput.tabIndex = -1;
  trapInput.setAttribute('autocomplete', 'off');
  trapInput.setAttribute('aria-hidden', 'true');

  const hintRow = makeEl(doc, 'div', 'kn-fb-context-hint');
  appendChildren(
    hintRow,
    makeEl(doc, 'span', 'kn-fb-context-dot'),
    makeEl(doc, 'span', 'kn-fb-context-text', 'Session context will be attached automatically'),
  );

  const sendBtn = makeEl(doc, 'button', 'kn-fb-submit', 'Send Feedback');
  sendBtn.type = 'button';
  sendBtn.disabled = true;

  appendChildren(modal, header, catRow, msgLabel, messageBox, emailInput, trapInput, hintRow, sendBtn);
  appendChildren(backdrop, modal);

  let toolbarItem: HTMLButtonElement | null = null;
  if (gamePage) {
    const dropdown = doc.getElementById('more-dropdown');
    if (dropdown) {
      const item = makeEl(doc, 'button', 'more-option kn-fb-toolbar-item', 'Feedback');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      setElementShown(item, false);
      const endBtn = doc.getElementById('toolbar-end');
      const leaveBtn = doc.getElementById('toolbar-leave');
      const bottomBtn =
        endBtn?.parentElement === dropdown ? endBtn : leaveBtn?.parentElement === dropdown ? leaveBtn : null;
      if (bottomBtn) dropdown.insertBefore(item, bottomBtn);
      else dropdown.appendChild(item);
      toolbarItem = item;
    }
  }

  const updateSendState = (): void => {
    const check = validateFeedbackForm({
      category: selected,
      message: messageBox.value,
      email: emailInput.value,
      trap: trapInput.value,
    });
    sendBtn.disabled = submitting || !check.valid;
  };

  const open = (): void => {
    if (disposed) return;
    backdrop.hidden = false;
    toggleClass(backdrop, 'open', true);
    setElementShown(modal, true);
    messageBox.focus?.();
  };

  const close = (): void => {
    toggleClass(backdrop, 'open', false);
    setElementShown(modal, false);
    backdrop.hidden = true;
  };

  const submit = async (): Promise<void> => {
    const values = { category: selected, message: messageBox.value, email: emailInput.value, trap: trapInput.value };
    if (!validateFeedbackForm(values).valid || submitting) return;
    submitting = true;
    sendBtn.textContent = 'Sending...';
    updateSendState();
    const context = gatherContext({
      href: loc.href,
      pathname: loc.pathname,
      search: loc.search,
      userAgent: ua,
      now: Date.now(),
      playerName: readStorageItem(storage, PLAYER_NAME_KEY),
      session: opts.getSessionContext?.() ?? null,
    });
    const payload = feedbackPayload(values, context);
    try {
      const res = await fetchTextBounded(fetchImpl, '/api/feedback', fetchTimeoutMs, controllers, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (disposed) return;
      if (res?.ok) {
        close();
        showToast(submitToast(res.status, true), 'success');
        selected = null;
        messageBox.value = '';
        emailInput.value = '';
        trapInput.value = '';
        for (const btn of catButtons) toggleClass(btn, 'active', false);
        messageBox.placeholder = placeholderFor(null);
      } else {
        showToast(submitToast(res?.status ?? null, false), 'error');
      }
    } finally {
      submitting = false;
      if (!disposed) {
        sendBtn.textContent = 'Send Feedback';
        updateSendState();
      }
    }
  };

  const isShownEl = (id: string): boolean => {
    const el = doc.getElementById(id);
    return el !== null && !el.hidden && !hasClass(el, 'hidden');
  };

  const mm =
    opts.matchMedia ?? (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : null);
  const narrowMql = mm ? mm('(max-width: 600px)') : null;
  const isNarrow = (): boolean => (narrowMql ? narrowMql.matches : false);

  const syncVisibility = (): void => {
    if (!gamePage || disposed) return;
    const gameActive = isShownEl('toolbar');
    const setupActive = isShownEl('overlay');
    fab.hidden = fabHidden(gameActive, setupActive, isNarrow());
    if (toolbarItem) setElementShown(toolbarItem, gameActive);
  };

  let activePrompt: HTMLDivElement | null = null;
  let promptObserver: MutationObserver | null = null;
  const prompt = (): void => {
    if (disposed) return;
    activePrompt?.remove?.();
    promptObserver?.disconnect();
    const banner = makeEl(doc, 'div', 'kn-fb-session-prompt', 'How was your session? ');
    const link = makeEl(doc, 'button', 'kn-fb-prompt-link', 'Share feedback');
    link.type = 'button';
    link.addEventListener('click', () => {
      banner.remove?.();
      promptObserver?.disconnect();
      activePrompt = null;
      open();
    });
    banner.appendChild(link);
    toggleClass(banner, 'kn-fb-session-prompt-lobby', promptInLobby(gamePage, isShownEl('overlay')));
    doc.body?.appendChild(banner);
    activePrompt = banner;
    if (gamePage && typeof MutationObserver === 'function') {
      const overlayEl = doc.getElementById('overlay');
      if (overlayEl) {
        promptObserver = new MutationObserver(() => {
          toggleClass(banner, 'kn-fb-session-prompt-lobby', promptInLobby(gamePage, isShownEl('overlay')));
        });
        promptObserver.observe(overlayEl, { attributes: true, attributeFilter: ['class', 'hidden'] });
      }
    }
    scheduleTimer(() => {
      promptObserver?.disconnect();
      promptObserver = null;
      banner.remove?.();
      if (activePrompt === banner) activePrompt = null;
    }, 8000);
  };

  const onDocKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape' && !backdrop.hidden) close();
  };
  const onBackdropClick = (ev: MouseEvent): void => {
    if (ev.target === backdrop) close();
  };

  fab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', onBackdropClick);
  messageBox.addEventListener('input', updateSendState);
  emailInput.addEventListener('input', updateSendState);
  sendBtn.addEventListener('click', () => void submit());
  doc.addEventListener?.('keydown', onDocKeyDown);

  for (const btn of catButtons) {
    btn.addEventListener('click', () => {
      selected = categoryOf(btn.getAttribute('data-cat'));
      for (const other of catButtons) toggleClass(other, 'active', other === btn);
      messageBox.placeholder = placeholderFor(selected);
      updateSendState();
    });
  }

  toolbarItem?.addEventListener('click', () => {
    if (opts.onCloseMoreDropdown) opts.onCloseMoreDropdown();
    else {
      const dd = doc.getElementById('more-dropdown');
      if (dd) setElementShown(dd, false);
    }
    open();
  });

  appendChildren(doc.body, fab, backdrop);

  let viewportBound = false;
  if (gamePage) {
    syncVisibility();
    narrowMql?.addEventListener?.('change', syncVisibility);
    globalThis.addEventListener?.('resize', syncVisibility);
    viewportBound = true;
    if (typeof MutationObserver === 'function') {
      for (const id of ['toolbar', 'overlay']) {
        const el = doc.getElementById(id);
        if (el) {
          const obs = new MutationObserver(syncVisibility);
          obs.observe(el, { attributes: true, attributeFilter: ['class', 'hidden'] });
          observers.push(obs);
        }
      }
    }
  }

  if (readStorageItem(storage, FEEDBACK_PROMPT_KEY)) {
    removeStorageItem(storage, FEEDBACK_PROMPT_KEY);
    scheduleTimer(prompt, 1000);
  }

  if (shouldShowIntroCallout(gamePage, readStorageItem(storage, FEEDBACK_SEEN_KEY))) {
    const callout = makeEl(doc, 'span', 'kn-fb-callout show', 'Got feedback? Let us know!');
    fab.appendChild(callout);
    toggleClass(fab, 'intro', true);
    const dismissIntro = (): void => {
      toggleClass(callout, 'show', false);
      toggleClass(fab, 'intro', false);
      writeStorageItem(storage, FEEDBACK_SEEN_KEY, '1');
      callout.remove?.();
    };
    scheduleTimer(dismissIntro, 6000);
    fab.addEventListener('click', dismissIntro, { once: true });
  }

  void detectPage(loc.pathname, loc.search);

  return {
    open,
    close,
    prompt,
    syncVisibility,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const t of timers) globalThis.clearTimeout(t);
      timers.clear();
      for (const c of controllers) c.abort();
      controllers.clear();
      if (viewportBound) {
        narrowMql?.removeEventListener?.('change', syncVisibility);
        globalThis.removeEventListener?.('resize', syncVisibility);
      }
      for (const o of observers) o.disconnect();
      observers.length = 0;
      promptObserver?.disconnect();
      doc.removeEventListener?.('keydown', onDocKeyDown);
      for (const toast of activeToasts) toast.remove?.();
      activeToasts.clear();
      fab.remove?.();
      backdrop.remove?.();
      toolbarItem?.remove?.();
      activePrompt?.remove?.();
    },
  };
}
