import { setShown } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SYNC_EVENT = 'kn-select-sync';

export interface CustomSelectOptions {
  readonly subtitles?: Readonly<Record<string, string>> | undefined;
  readonly placement?: 'down' | 'up' | undefined;
  readonly className?: string | undefined;
}

export interface CustomSelectHandle {
  sync(): void;
  dispose(): void;
}

let activeCloser: (() => void) | null = null;

function createSvgPath(doc: Document, className: string, d: string, strokeWidth: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', strokeWidth);
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

/**
 * Enhances a native `<select>` with a Style 1 custom popover dropdown trigger & listbox while keeping
 * the native `<select>` synced for form bindings and automated `selectOption()` calls.
 */
export function enhanceCustomSelect(
  doc: Document,
  select: HTMLSelectElement,
  opts: CustomSelectOptions = {},
): CustomSelectHandle {
  const parent = select.parentElement;
  if (!parent || typeof doc.createElement !== 'function' || typeof doc.createElementNS !== 'function') {
    return { sync() {}, dispose() {} };
  }
  if (parent.classList.contains('kn-cselect')) {
    select.dispatchEvent(new Event(SYNC_EVENT));
    return { sync: () => void select.dispatchEvent(new Event(SYNC_EVENT)), dispose() {} };
  }

  const wrapper = doc.createElement('div');
  wrapper.className = 'kn-cselect';
  if (opts.placement === 'up') wrapper.classList.add('kn-cselect-up');
  if (opts.className) wrapper.classList.add(opts.className);

  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'kn-cselect-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelEl = doc.createElement('span');
  labelEl.className = 'kn-cselect-label';
  const chevron = createSvgPath(doc, 'kn-cselect-chevron', 'M5.5 7.75L10 12.25L14.5 7.75', '1.8');
  trigger.append(labelEl, chevron);

  const popover = doc.createElement('div');
  popover.className = 'kn-cselect-popover';
  popover.setAttribute('role', 'listbox');
  setShown(popover, false);

  parent.insertBefore(wrapper, select);
  select.classList.add('kn-cselect-native');
  const prevTabIndex = select.getAttribute('tabindex');
  const prevAriaHidden = select.getAttribute('aria-hidden');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  wrapper.append(trigger, popover, select);

  const assocLabel =
    select.id && typeof doc.querySelector === 'function'
      ? doc.querySelector(
          `label[for="${typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(select.id) : select.id}"]`,
        )
      : null;

  let isOpen = false;
  let disposed = false;
  let pointerDownInside = false;
  let lastOptionsSig = '';

  const optionButtons = (): HTMLButtonElement[] =>
    Array.from(popover.querySelectorAll('.kn-cselect-option')).filter(
      (n): n is HTMLButtonElement => typeof HTMLButtonElement !== 'undefined' && n instanceof HTMLButtonElement,
    );

  const close = (focusTrigger = false): void => {
    pointerDownInside = false;
    if (!isOpen) return;
    isOpen = false;
    wrapper.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
    setShown(popover, false);
    if (activeCloser === closeCurrent) activeCloser = null;
    if (focusTrigger) trigger.focus();
  };
  const closeCurrent = (): void => close(false);

  const sync = (): void => {
    if (disposed) return;
    const ariaLabel = select.getAttribute('aria-label') || assocLabel?.textContent?.trim() || '';
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
    const describedBy = select.getAttribute('aria-describedby');
    if (describedBy) trigger.setAttribute('aria-describedby', describedBy);
    else trigger.removeAttribute('aria-describedby');

    trigger.disabled = Boolean(select.disabled);
    wrapper.classList.toggle('is-disabled', trigger.disabled);
    setShown(wrapper, !select.hidden);
    if ((trigger.disabled || select.hidden) && isOpen) close(false);

    const options = Array.from(select.options);
    const selectedIdx = select.selectedIndex >= 0 ? select.selectedIndex : 0;
    labelEl.textContent = options[selectedIdx]?.textContent ?? options[0]?.textContent ?? '';

    const sig = options
      .map((o) => `${o.value}\u0000${o.textContent ?? ''}\u0000${o.disabled ? '1' : '0'}`)
      .join('\u0001');
    if (sig !== lastOptionsSig) {
      lastOptionsSig = sig;
      const nodes: HTMLElement[] = [];
      for (const opt of options) {
        const selected = opt.value === select.value;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = selected ? 'kn-cselect-option is-selected' : 'kn-cselect-option';
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
        btn.setAttribute('data-value', opt.value);
        btn.disabled = Boolean(opt.disabled);

        const textWrap = doc.createElement('span');
        textWrap.className = 'kn-cselect-option-text';
        const titleSpan = doc.createElement('span');
        titleSpan.className = 'kn-cselect-option-title';
        titleSpan.textContent = opt.textContent ?? opt.value;
        textWrap.appendChild(titleSpan);

        const sub = opts.subtitles?.[opt.value];
        if (sub) {
          const subSpan = doc.createElement('span');
          subSpan.className = 'kn-cselect-sub';
          subSpan.textContent = sub;
          textWrap.appendChild(subSpan);
        }

        const checkWrap = doc.createElement('span');
        checkWrap.className = 'kn-cselect-check';
        if (selected) {
          checkWrap.appendChild(createSvgPath(doc, 'kn-cselect-check-icon', 'M4.5 10.5L8.2 14L15.5 6.5', '2'));
        }
        btn.append(textWrap, checkWrap);
        nodes.push(btn);
      }
      popover.replaceChildren(...nodes);
      return;
    }

    for (const btn of optionButtons()) {
      const selected = btn.getAttribute('data-value') === select.value;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      const checkWrap = btn.querySelector('.kn-cselect-check');
      if (!checkWrap) continue;
      const hasIcon = Boolean(checkWrap.querySelector('.kn-cselect-check-icon'));
      if (selected && !hasIcon) {
        checkWrap.replaceChildren(createSvgPath(doc, 'kn-cselect-check-icon', 'M4.5 10.5L8.2 14L15.5 6.5', '2'));
      } else if (!selected && hasIcon) {
        checkWrap.replaceChildren();
      }
    }
  };

  const open = (): void => {
    if (disposed || trigger.disabled || select.hidden || isOpen) return;
    if (activeCloser && activeCloser !== closeCurrent) activeCloser();
    sync();
    isOpen = true;
    wrapper.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    setShown(popover, true);
    activeCloser = closeCurrent;
  };

  const toggle = (): void => {
    if (isOpen) close(false);
    else open();
  };

  const pickValue = (value: string): void => {
    if (disposed) return;
    const changed = select.value !== value;
    select.value = value;
    sync();
    close(true);
    if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const onTriggerClick = (ev: MouseEvent): void => {
    ev.stopPropagation();
    toggle();
  };

  const onAssocLabelClick = (ev: Event): void => {
    ev.preventDefault();
    if (disposed || trigger.disabled) return;
    trigger.focus();
    toggle();
  };

  const onTriggerKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape' && isOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
    } else if (ev.key === 'Tab') {
      close(false);
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!isOpen) open();
      const btns = optionButtons().filter((b) => !b.disabled);
      const selected = btns.find((b) => b.getAttribute('aria-selected') === 'true') ?? btns[0];
      selected?.focus();
    }
  };

  const onPopoverClick = (ev: MouseEvent): void => {
    ev.stopPropagation();
    const target = ev.target instanceof Element ? ev.target.closest('.kn-cselect-option') : null;
    if (!target || (target instanceof HTMLButtonElement && target.disabled)) return;
    const val = target.getAttribute('data-value');
    if (val !== null) pickValue(val);
  };

  const onPopoverKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
      return;
    }
    if (ev.key === 'Tab') {
      close(false);
      return;
    }
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Home' && ev.key !== 'End') return;
    ev.preventDefault();
    const btns = optionButtons().filter((b) => !b.disabled);
    if (btns.length === 0) return;
    if (ev.key === 'Home') {
      btns[0]?.focus();
      return;
    }
    if (ev.key === 'End') {
      btns.at(-1)?.focus();
      return;
    }
    const curIdx = doc.activeElement instanceof HTMLButtonElement ? btns.indexOf(doc.activeElement) : -1;
    const step = ev.key === 'ArrowDown' ? 1 : -1;
    const nextIdx = curIdx < 0 ? 0 : (curIdx + step + btns.length) % btns.length;
    btns[nextIdx]?.focus();
  };

  const onWrapperPointerDown = (): void => {
    pointerDownInside = true;
  };

  const onDocPointerEnd = (): void => {
    pointerDownInside = false;
  };

  const onDocPointerDown = (ev: Event): void => {
    if (!isOpen) return;
    if (wrapper.hidden || select.hidden) {
      close(false);
      return;
    }
    if (ev.target instanceof Node && wrapper.contains(ev.target)) {
      pointerDownInside = true;
      return;
    }
    pointerDownInside = false;
    close(false);
  };

  const onDocKeyDown = (ev: KeyboardEvent): void => {
    if (!isOpen) return;
    if (wrapper.hidden || select.hidden) {
      close(false);
      return;
    }
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    close(true);
  };

  const onWrapperFocusOut = (ev: FocusEvent): void => {
    if (!isOpen) return;
    const nextTarget = ev.relatedTarget;
    if (nextTarget === null && pointerDownInside && !wrapper.hidden && !select.hidden) return;
    if (typeof Node !== 'undefined' && nextTarget instanceof Node && wrapper.contains(nextTarget)) return;
    close(false);
  };

  const moreMenu = typeof wrapper.closest === 'function' ? wrapper.closest(`#${PLAY_IDS.moreDropdown}`) : null;
  const onMenuToggle = (ev: Event): void => {
    if (!isOpen || !moreMenu) return;
    // SAFETY: Popover `toggle` events carry `newState` (`'open' | 'closed'`) when `'newState' in ev`.
    const closedByState = 'newState' in ev && (ev as Event & { readonly newState?: unknown }).newState === 'closed';
    const menuEl = typeof HTMLElement !== 'undefined' && moreMenu instanceof HTMLElement ? moreMenu : null;
    const popoverClosed =
      typeof moreMenu.matches === 'function'
        ? !moreMenu.matches(':popover-open') && Boolean(menuEl?.hidden)
        : Boolean(menuEl?.hidden);
    if (closedByState || popoverClosed) close(false);
  };

  const onSelectSync = (): void => sync();

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeyDown);
  popover.addEventListener('click', onPopoverClick);
  popover.addEventListener('keydown', onPopoverKeyDown);
  wrapper.addEventListener('pointerdown', onWrapperPointerDown, true);
  wrapper.addEventListener('focusout', onWrapperFocusOut);
  assocLabel?.addEventListener('click', onAssocLabelClick);
  moreMenu?.addEventListener('toggle', onMenuToggle);
  select.addEventListener('change', onSelectSync);
  select.addEventListener(SYNC_EVENT, onSelectSync);
  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('pointerup', onDocPointerEnd, true);
  doc.addEventListener('pointercancel', onDocPointerEnd, true);
  doc.addEventListener('keydown', onDocKeyDown, true);

  const observer = typeof MutationObserver === 'function' ? new MutationObserver(() => sync()) : null;
  observer?.observe(select, {
    attributes: true,
    attributeFilter: ['disabled', 'hidden', 'aria-describedby'],
    childList: true,
    subtree: true,
  });

  sync();

  return {
    sync,
    dispose(): void {
      if (disposed) return;
      close(false);
      disposed = true;
      observer?.disconnect();
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeyDown);
      popover.removeEventListener('click', onPopoverClick);
      popover.removeEventListener('keydown', onPopoverKeyDown);
      wrapper.removeEventListener('pointerdown', onWrapperPointerDown, true);
      wrapper.removeEventListener('focusout', onWrapperFocusOut);
      assocLabel?.removeEventListener('click', onAssocLabelClick);
      moreMenu?.removeEventListener('toggle', onMenuToggle);
      select.removeEventListener('change', onSelectSync);
      select.removeEventListener(SYNC_EVENT, onSelectSync);
      doc.removeEventListener('pointerdown', onDocPointerDown, true);
      doc.removeEventListener('pointerup', onDocPointerEnd, true);
      doc.removeEventListener('pointercancel', onDocPointerEnd, true);
      doc.removeEventListener('keydown', onDocKeyDown, true);

      select.classList.remove('kn-cselect-native');
      if (prevTabIndex === null) select.removeAttribute('tabindex');
      else select.setAttribute('tabindex', prevTabIndex);
      if (prevAriaHidden === null) select.removeAttribute('aria-hidden');
      else select.setAttribute('aria-hidden', prevAriaHidden);

      if (wrapper.parentElement) wrapper.parentElement.insertBefore(select, wrapper);
      wrapper.remove();
    },
  };
}

/** Enhances Play lobby & toolbar `<select>` controls with Style 1 custom popover dropdowns. */
export function mountPlayCustomSelects(doc: Document): CustomSelectHandle {
  const specs: Array<{ id: string; opts: CustomSelectOptions }> = [
    {
      id: PLAY_IDS.modeSelect,
      opts: {
        subtitles: {
          rollback: 'Low-latency rollback netplay',
          classic: 'Original Kaillera lockstep',
          streaming: 'Host video stream for guests',
        },
      },
    },
    {
      id: PLAY_IDS.optResync,
      opts: {
        subtitles: {
          auto: 'Show notice + resync button',
          manual: 'Resync from toolbar menu only',
          off: 'Suppress desync notices',
        },
      },
    },
    { id: PLAY_IDS.delaySelect, opts: { className: 'kn-cselect-compact' } },
    {
      id: PLAY_IDS.vgpVisibilitySelect,
      opts: {
        placement: 'up',
        subtitles: {
          auto: 'Show on touch screens',
          show: 'Always show touch controls',
          hide: 'Hide touch controls',
        },
      },
    },
  ];
  const handles: CustomSelectHandle[] = [];
  for (const spec of specs) {
    const el = doc.getElementById(spec.id);
    if (typeof HTMLSelectElement !== 'undefined' && el instanceof HTMLSelectElement) {
      handles.push(enhanceCustomSelect(doc, el, spec.opts));
    }
  }
  return {
    sync(): void {
      for (const h of handles) h.sync();
    },
    dispose(): void {
      for (const h of handles.splice(0)) h.dispose();
    },
  };
}
