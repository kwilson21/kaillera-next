import { PLAY_IDS } from './play-ids.ts';
import {
  buildRomLibraryView,
  buildRomMismatchView,
  type RomLibraryEntryInput,
  type RomLibraryViewModel,
  type RomLibraryViewOptions,
  type RomMismatchView,
  type RomMismatchViewOptions,
} from './rom-library-view.ts';
import { setShown } from './shell-binder.ts';

export interface RomLibraryBinderOptions {
  readonly doc: Document;
  readonly onSelectRom: (sha256: string) => void;
  readonly onDeleteRom: (sha256: string) => void;
  readonly onChooseAnother?: (() => void) | undefined;
}

export interface RomLibraryBinderHandle {
  render(entries: readonly RomLibraryEntryInput[], opts: RomLibraryViewOptions): RomLibraryViewModel;
  setMismatch(opts: RomMismatchViewOptions): RomMismatchView;
  dispose(): void;
}

function isInsideDeleteBtn(target: EventTarget | null, delBtn: HTMLElement): boolean {
  if (target === delBtn) return true;
  return typeof Element !== 'undefined' && target instanceof Element && target.closest?.('.rom-delete') !== null;
}

/**
 * Renders `#rom-library` and `#rom-mismatch` strictly via `createElement` + `textContent` + `setShown`
 * (zero `innerHTML`, zero inline styles).
 */
export function bindRomLibraryDom(opts: RomLibraryBinderOptions): RomLibraryBinderHandle {
  const { doc } = opts;
  const container = doc.getElementById(PLAY_IDS.romLibrary);
  const mismatchEl = doc.getElementById(PLAY_IDS.romMismatch);
  const mismatchTextEl = doc.getElementById(PLAY_IDS.romMismatchText);
  const mismatchChooseBtn = doc.getElementById(PLAY_IDS.romMismatchChoose);

  const renderDetach: Array<() => void> = [];
  const clearRenderListeners = (): void => {
    for (const off of renderDetach.splice(0)) off();
  };
  const onChoose = (): void => opts.onChooseAnother?.();
  mismatchChooseBtn?.addEventListener('click', onChoose);

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const render = (entries: readonly RomLibraryEntryInput[], viewOpts: RomLibraryViewOptions): RomLibraryViewModel => {
    clearRenderListeners();
    const view = buildRomLibraryView(entries, viewOpts);
    if (!container) return view;
    if (!view.visible) {
      container.replaceChildren?.();
      setShown(container, false);
      return view;
    }

    container.className = PLAY_IDS.romLibrary;
    setShown(container, true);

    const header = el('div', 'rom-library-header');
    header.append(el('span', undefined, view.headerLabel), el('span', 'rom-count', view.countText));
    const list = el('div', 'rom-library-list'),
      children: HTMLElement[] = [header];
    if (view.persistWarning !== null) {
      const warn = el('p', 'rom-library-warning', view.persistWarning);
      warn.setAttribute('role', 'status');
      setShown(warn, true);
      children.push(warn);
    }

    const btn = (cls: string, text: string) => {
      const b = el('button', cls, text);
      b.type = 'button';
      return b;
    };
    for (const item of view.items) {
      const cls = `rom-library-item${item.active ? ' active' : ''}${item.matchesHost ? ' matches-host' : ''}`;
      const row = el('div', cls);
      row.setAttribute('data-hash', item.sha256);

      const metaEl = el('div', 'rom-meta'),
        verCls = item.verified ? 'verified' : 'unverified';
      metaEl.append(el('span', verCls, item.badgeText), el('span', undefined, item.sizeText));
      if (item.fromHost) metaEl.append(el('span', undefined, 'From host'));
      const info = el('div', 'rom-info');
      info.append(el('div', 'rom-name', item.name), metaEl);
      row.append(el('span', 'rom-check', '✓'), info);
      if (item.showUseButton) row.append(btn('rom-use small-btn', 'Use'));
      const delBtn = btn('rom-delete', '✕');
      delBtn.title = 'Remove from library';

      const onDel = (ev: Event): void => (ev.stopPropagation(), opts.onDeleteRom(item.sha256));
      const onSel = (ev: Event): void => {
        if (!item.active && !isInsideDeleteBtn(ev.target, delBtn)) opts.onSelectRom(item.sha256);
      };
      delBtn.addEventListener('click', onDel);
      row.addEventListener('click', onSel);
      renderDetach.push(() => (delBtn.removeEventListener('click', onDel), row.removeEventListener('click', onSel)));
      row.append(delBtn);
      list.append(row);
    }

    if (view.items.length > 0) children.push(list);
    if (typeof container.replaceChildren === 'function') container.replaceChildren(...children);
    else for (const child of children) container.appendChild(child);
    return view;
  };

  return {
    render,
    setMismatch: (mismatchOpts: RomMismatchViewOptions): RomMismatchView => {
      const view = buildRomMismatchView(mismatchOpts);
      if (mismatchTextEl) mismatchTextEl.textContent = view.message;
      setShown(mismatchEl, view.mismatch);
      return view;
    },
    dispose(): void {
      clearRenderListeners();
      mismatchChooseBtn?.removeEventListener('click', onChoose);
    },
  };
}
