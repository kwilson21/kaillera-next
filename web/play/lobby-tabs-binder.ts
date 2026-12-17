import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';

export type LobbyTabId = 'play' | 'matches' | 'settings';

export interface LobbyTabsHandle {
  setTab(tab: LobbyTabId): void;
  syncRomCompact(): void;
  dispose(): void;
}

function isLobbyTabId(value: string | null): value is LobbyTabId {
  return value === 'play' || value === 'matches' || value === 'settings';
}

/**
 * Coordinates Concept A's 3-tab lobby dock (`Play`, `Matches`, `Settings`) and auto-collapses the
 * ROM dropzone into a compact active-ROM strip once a ROM is ready (with a `Change ROM` toggle).
 */
export function mountLobbyTabs(doc: Document): LobbyTabsHandle {
  if (typeof doc.querySelectorAll !== 'function') {
    return { setTab() {}, syncRomCompact() {}, dispose() {} };
  }
  const tabs = Array.from(doc.querySelectorAll('.kn-lobby-tab[data-lobby-tab]')).filter(
    (el): el is HTMLElement => typeof HTMLElement !== 'undefined' && el instanceof HTMLElement,
  );
  const panels = Array.from(doc.querySelectorAll('.kn-lobby-panel[data-lobby-panel]')).filter(
    (el): el is HTMLElement => typeof HTMLElement !== 'undefined' && el instanceof HTMLElement,
  );
  if (tabs.length === 0 || panels.length === 0) {
    return { setTab() {}, syncRomCompact() {}, dispose() {} };
  }

  let activeTab: LobbyTabId = 'play';
  let disposed = false;

  const setTab = (next: LobbyTabId): void => {
    if (disposed) return;
    activeTab = next;
    for (const tab of tabs) {
      const tabId = tab.getAttribute('data-lobby-tab');
      const selected = tabId === activeTab;
      tab.classList.toggle('is-active', selected);
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    for (const panel of panels) {
      const panelId = panel.getAttribute('data-lobby-panel');
      setShown(panel, panelId === activeTab);
    }
  };

  const detach: Array<() => void> = [];
  for (const tab of tabs) {
    const onClick = (): void => {
      const id = tab.getAttribute('data-lobby-tab');
      if (isLobbyTabId(id)) setTab(id);
    };
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      const idx = tabs.indexOf(tab);
      if (idx < 0) return;
      const step = ev.key === 'ArrowRight' ? 1 : -1;
      const nextTab = tabs[(idx + step + tabs.length) % tabs.length];
      const nextId = nextTab?.getAttribute('data-lobby-tab') ?? null;
      if (isLobbyTabId(nextId)) {
        setTab(nextId);
        nextTab?.focus();
      }
    };
    tab.addEventListener('click', onClick);
    tab.addEventListener('keydown', onKeyDown);
    detach.push(() => {
      tab.removeEventListener('click', onClick);
      tab.removeEventListener('keydown', onKeyDown);
    });
  }

  // Compact active ROM toggle inside `.kn-rom-card`
  const romCard = doc.querySelector?.('.kn-rom-card') ?? null;
  const romLibrary = doc.getElementById(PLAY_IDS.romLibrary);
  const romMismatch = doc.getElementById(PLAY_IDS.romMismatch);
  let toggleBtn: HTMLButtonElement | null = null;
  let wasCollapsible = false;
  let romExpanded = false;
  let lastActiveRomKey: string | null = null;

  if (romCard && typeof doc.createElement === 'function') {
    toggleBtn = doc.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'small-btn kn-rom-toggle-btn';
    toggleBtn.textContent = 'Change ROM';
    setShown(toggleBtn, false);
    romCard.appendChild(toggleBtn);
    const onToggleRom = (): void => {
      romExpanded = !romExpanded;
      syncRomCompact();
    };
    toggleBtn.addEventListener('click', onToggleRom);
    detach.push(() => {
      toggleBtn?.removeEventListener('click', onToggleRom);
      toggleBtn?.remove();
    });
  }

  const syncRomCompact = (): void => {
    if (disposed || !romCard) return;
    const activeRom = romLibrary?.querySelector?.('.rom-library-item.active') ?? null;
    const activeRomKey = activeRom?.textContent ?? null;
    const hasActiveRom = Boolean(activeRom);
    const hasMismatch = Boolean(romMismatch && !romMismatch.hidden);
    const collapsible = hasActiveRom && !hasMismatch;
    if (collapsible && (!wasCollapsible || activeRomKey !== lastActiveRomKey)) romExpanded = false;
    else if (!collapsible) romExpanded = true;
    wasCollapsible = collapsible;
    lastActiveRomKey = collapsible ? activeRomKey : null;

    romCard.classList.toggle('kn-rom-collapsed', collapsible && !romExpanded);
    if (toggleBtn) {
      setShown(toggleBtn, collapsible);
      toggleBtn.textContent = romExpanded ? 'Done' : 'Change ROM';
    }
  };

  const observer = typeof MutationObserver === 'function' ? new MutationObserver(() => syncRomCompact()) : null;
  if (observer && romLibrary) observer.observe(romLibrary, { childList: true, subtree: true, attributes: true });
  if (observer && romMismatch) observer.observe(romMismatch, { attributes: true, attributeFilter: ['hidden'] });

  setTab(activeTab);
  syncRomCompact();

  return {
    setTab,
    syncRomCompact,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      romCard?.classList.remove('kn-rom-collapsed');
      for (const off of detach.splice(0)) off();
    },
  };
}
