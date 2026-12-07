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
  return (
    typeof Element !== 'undefined' &&
    target instanceof Element &&
    typeof target.closest === 'function' &&
    target.closest('.rom-delete') !== null
  );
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

  const onChoose = (): void => {
    opts.onChooseAnother?.();
  };
  mismatchChooseBtn?.addEventListener('click', onChoose);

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

    const header = doc.createElement('div');
    header.className = 'rom-library-header';
    const titleSpan = doc.createElement('span');
    titleSpan.textContent = view.headerLabel;
    const countSpan = doc.createElement('span');
    countSpan.className = 'rom-count';
    countSpan.textContent = view.countText;
    header.append(titleSpan, countSpan);

    const list = doc.createElement('div');
    list.className = 'rom-library-list';

    const children: HTMLElement[] = [header];
    if (view.persistWarning !== null) {
      const warn = doc.createElement('p');
      warn.className = 'rom-library-warning';
      warn.setAttribute('role', 'status');
      warn.textContent = view.persistWarning;
      setShown(warn, true);
      children.push(warn);
    }

    for (const item of view.items) {
      const row = doc.createElement('div');
      row.className = `rom-library-item${item.active ? ' active' : ''}${item.matchesHost ? ' matches-host' : ''}`;
      row.setAttribute('data-hash', item.sha256);

      const check = doc.createElement('span');
      check.className = 'rom-check';
      check.textContent = '✓';

      const info = doc.createElement('div');
      info.className = 'rom-info';
      const nameEl = doc.createElement('div');
      nameEl.className = 'rom-name';
      nameEl.textContent = item.name;
      const metaEl = doc.createElement('div');
      metaEl.className = 'rom-meta';
      const badgeEl = doc.createElement('span');
      badgeEl.className = item.verified ? 'verified' : 'unverified';
      badgeEl.textContent = item.badgeText;
      const sizeEl = doc.createElement('span');
      sizeEl.textContent = item.sizeText;
      metaEl.append(badgeEl, sizeEl);
      if (item.fromHost) {
        const hostEl = doc.createElement('span');
        hostEl.textContent = 'From host';
        metaEl.append(hostEl);
      }
      info.append(nameEl, metaEl);
      row.append(check, info);

      if (item.showUseButton) {
        const useBtn = doc.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'rom-use small-btn';
        useBtn.textContent = 'Use';
        row.append(useBtn);
      }

      const delBtn = doc.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rom-delete';
      delBtn.title = 'Remove from library';
      delBtn.textContent = '✕';

      const onDelete = (ev: Event): void => {
        ev.stopPropagation();
        opts.onDeleteRom(item.sha256);
      };
      const onSelect = (ev: Event): void => {
        if (item.active || isInsideDeleteBtn(ev.target, delBtn)) return;
        opts.onSelectRom(item.sha256);
      };
      delBtn.addEventListener('click', onDelete);
      row.addEventListener('click', onSelect);
      renderDetach.push(() => {
        delBtn.removeEventListener('click', onDelete);
        row.removeEventListener('click', onSelect);
      });

      row.append(delBtn);
      list.append(row);
    }

    if (view.items.length > 0) children.push(list);
    if (typeof container.replaceChildren === 'function') {
      container.replaceChildren(...children);
    } else {
      for (const child of children) container.appendChild(child);
    }
    return view;
  };

  const setMismatch = (mismatchOpts: RomMismatchViewOptions): RomMismatchView => {
    const view = buildRomMismatchView(mismatchOpts);
    if (mismatchTextEl) mismatchTextEl.textContent = view.message;
    setShown(mismatchEl, view.mismatch);
    return view;
  };

  return {
    render,
    setMismatch,
    dispose(): void {
      clearRenderListeners();
      mismatchChooseBtn?.removeEventListener('click', onChoose);
    },
  };
}
