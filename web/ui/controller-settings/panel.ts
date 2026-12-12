import { createSafeGamepadStorage } from '../../input/gamepad-manager.ts';
import { resolveEventKeyCode } from '../../input/remap-step.ts';
import {
  capturedInput,
  formatSlotPadOptions,
  gamepadBindingName,
  gameSettingKey,
  groupLabel,
  invertKeyMap,
  keyMapWithKey,
  keyName,
  listeningText,
  padStatusText,
  profileAfterCapture,
  resetStorageKeys,
  savedKeyboardMap,
  settingScope,
} from './logic.ts';
import {
  type ControllerSettingsPanel,
  DEFAULT_LEGACY_KEYMAP,
  KEYBOARD_MAP_KEY,
  type KeyMap,
  N64_BUTTONS,
  RANGE_KEY,
  type TimerHandle,
} from './model.ts';
import { buildVgpSection, type ControllerSettingsPanelHost } from './panel-vgp-section.ts';
import { buildAnalogTuningSection, buildDeadzonesSection, createDomEl, createStickPreview } from './viz.ts';

function clearChildren(node: HTMLElement): void {
  if (typeof node.replaceChildren === 'function') node.replaceChildren();
  else while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * Mount a CSP-clean Controller Settings modal controller onto `host.document`.
 * Pure DOM (`createElement` + `textContent` + CSS classes), zero window globals, zero explicit `any`.
 */
export function mountControllerSettingsPanel(host: ControllerSettingsPanelHost): ControllerSettingsPanel {
  const doc = host.document;
  const gamepads = host.gamepadManager;
  const storage = host.storage ?? createSafeGamepadStorage();
  const baseKeyMap: KeyMap = host.defaultKeyMap ?? DEFAULT_LEGACY_KEYMAP;
  const ac = new AbortController();

  type Child = Node | string | null | undefined;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string | null, ...children: Child[]) =>
    createDomEl(doc, tag, className ? { className } : null, ...children);
  const btn = (className: string, label: string, onClick: () => void): HTMLButtonElement =>
    createDomEl(doc, 'button', { type: 'button', className, onClick }, label);

  const raf =
    host.requestAnimationFrame ??
    ((cb: () => void) =>
      typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame(cb) : 0);
  const cancelRaf =
    host.cancelAnimationFrame ??
    ((id: number) => {
      if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id);
    });
  const setTimer = host.setTimeout ?? ((cb: () => void, ms: number): TimerHandle => globalThis.setTimeout(cb, ms));
  const clearTimer = host.clearTimeout ?? ((id: TimerHandle) => globalThis.clearTimeout(id));
  const confirmFn =
    host.confirm ?? ((msg: string) => (typeof globalThis.confirm === 'function' ? globalThis.confirm(msg) : true));
  const setGpListener = (add: boolean, fn: () => void): void => {
    const custom = add ? host.addGamepadEventListener : host.removeGamepadEventListener;
    const globalFn = add ? globalThis.addEventListener : globalThis.removeEventListener;
    const target = custom ?? (typeof globalFn === 'function' ? globalFn : null);
    target?.('gamepadconnected', fn);
    target?.('gamepaddisconnected', fn);
  };

  const localSlot = (): number => {
    const slot = host.getSlot?.();
    return typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 ? slot : 0;
  };
  const romHash = (): string | null => host.getRomHash?.() ?? null;
  const safeStore = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  let panel: HTMLElement | null = null;
  let backdrop: HTMLElement | null = null;
  let mapGrid: HTMLElement | null = null;
  let perGameCheckbox: HTMLInputElement | null = null;
  let unsubSwitch2: (() => void) | null = null;
  let openState = false;
  let disposed = false;
  let vizRafId: number | null = null;
  let hotPlugTimer: TimerHandle | null = null;
  const toastTimers = new Set<TimerHandle>();
  const activeToasts = new Set<HTMLElement>();
  let rebindCell: HTMLButtonElement | null = null;
  let rebindPrevText = '—';
  let rebindKeyHandler: ((ev: KeyboardEvent) => void) | null = null;
  let rebindPollId: number | null = null;
  const stickViz = createStickPreview(doc, gamepads);

  const scheduleToastTimer = (cb: () => void, ms: number): void => {
    const id = setTimer(() => {
      toastTimers.delete(id);
      if (!disposed && !ac.signal.aborted) cb();
    }, ms);
    toastTimers.add(id);
  };

  const showSavedToast = (): void => {
    if (disposed) return;
    if (host.onToast) {
      host.onToast('Settings saved');
      return;
    }
    const toast = el('div', 'cs-toast', 'Settings saved');
    doc.body?.appendChild(toast);
    activeToasts.add(toast);
    scheduleToastTimer(() => {
      toast.classList.add('cs-toast-fading');
      scheduleToastTimer(() => {
        activeToasts.delete(toast);
        toast.remove();
      }, 300);
    }, 1500);
  };

  const getKeyboardMap = (): KeyMap =>
    savedKeyboardMap(safeStore(() => storage.getItem(KEYBOARD_MAP_KEY), null)) ?? { ...baseKeyMap };
  const saveKeyboardMap = (next: KeyMap): void => {
    safeStore(() => storage.setItem(KEYBOARD_MAP_KEY, JSON.stringify(next)), undefined);
    host.onKeyMapChanged?.(next);
  };

  const cancelRebind = (): void => {
    if (rebindCell) {
      rebindCell.classList.remove('listening');
      rebindCell.textContent = rebindPrevText || '—';
    }
    if (rebindKeyHandler) {
      doc.removeEventListener('keydown', rebindKeyHandler, true);
      rebindKeyHandler = null;
    }
    if (rebindPollId !== null) {
      cancelRaf(rebindPollId);
      rebindPollId = null;
    }
    rebindCell = null;
    host.onRemapActiveChange?.(openState);
  };

  const populateMappingGrid = (grid: HTMLElement): void => {
    grid.appendChild(
      el(
        'div',
        'cs-map-header-row',
        el('span'),
        el('span', 'cs-map-col-label', 'Gamepad'),
        el('span', 'cs-map-col-label', 'Keyboard'),
      ),
    );
    const keyByBit = invertKeyMap(getKeyboardMap());
    const profile = gamepads.getActiveProfile(localSlot())?.profile ?? null;
    let lastGroup: string | null = null;
    for (const button of N64_BUTTONS) {
      if (button.group !== lastGroup && button.group !== 'face') {
        grid.appendChild(el('div', 'cs-map-group', groupLabel(button.group)));
        lastGroup = button.group;
      }
      if (button.group === 'face' && lastGroup === null) lastGroup = 'face';
      const onAxis = button.group === 'cbutton' || button.group === 'stick';
      const padClass = profile === null ? 'cs-map-bind disabled' : onAxis ? 'cs-map-bind axis-bind' : 'cs-map-bind';
      const padBtn = btn(padClass, gamepadBindingName(button.bit, profile), () =>
        startRebind(padBtn, 'gamepad', button.bit),
      );
      if (profile === null) {
        padBtn.disabled = true;
        padBtn.setAttribute('aria-disabled', 'true');
      }
      const boundCode = keyByBit[String(button.bit)];
      const keyBtn = btn('cs-map-bind', boundCode !== undefined ? keyName(boundCode) : '—', () =>
        startRebind(keyBtn, 'keyboard', button.bit),
      );
      grid.append(el('span', 'cs-map-label', button.label), padBtn, keyBtn);
    }
  };

  const refreshGrid = (): void => {
    if (!mapGrid || disposed) return;
    clearChildren(mapGrid);
    populateMappingGrid(mapGrid);
  };

  const startRebind = (cell: HTMLButtonElement, type: 'gamepad' | 'keyboard', bit: number): void => {
    if (disposed) return;
    if (type === 'gamepad' && !gamepads.getActiveProfile(localSlot())) return;
    cancelRebind();
    rebindCell = cell;
    rebindPrevText = cell.textContent ?? '—';
    cell.textContent = listeningText(type, bit);
    cell.classList.add('listening');
    host.onRemapActiveChange?.(true);

    if (type === 'keyboard') {
      const onKey = (ev: KeyboardEvent): void => {
        if (!rebindCell || disposed) return;
        ev.preventDefault();
        ev.stopPropagation();
        const code = resolveEventKeyCode(ev);
        if (ev.key === 'Escape' || code === 27) {
          cancelRebind();
          return;
        }
        if (code <= 0) return;
        saveKeyboardMap(keyMapWithKey(getKeyboardMap(), code, bit));
        cancelRebind();
        refreshGrid();
      };
      rebindKeyHandler = onKey;
      doc.addEventListener('keydown', onKey, true);
      return;
    }

    const slot = localSlot();
    const initialPads = gamepads.nativeGetGamepads();
    const assignedIdx = gamepads.getAssignments()[String(slot)]?.gamepadIndex;
    const assignedPad =
      (assignedIdx === undefined ? undefined : initialPads[assignedIdx]) ?? Array.from(initialPads).find(Boolean);
    const baseline = assignedPad ? Array.from(assignedPad.axes) : [];
    const baselineButtons = new Set<number>();
    if (assignedPad)
      for (let i = 0; i < assignedPad.buttons.length; i += 1)
        if (assignedPad.buttons[i]?.pressed) baselineButtons.add(i);

    const pollRebind = (): void => {
      if (!rebindCell || disposed || ac.signal.aborted) return;
      rebindPollId = raf(pollRebind);
      const pads = gamepads.nativeGetGamepads();
      const curSlot = localSlot();
      const idx = gamepads.getAssignments()[String(curSlot)]?.gamepadIndex;
      let pad = idx === undefined ? null : (pads[idx] ?? null);
      if (!pad) {
        for (let i = 0; i < pads.length; i += 1) {
          if (pads[i]) {
            pad = pads[i] ?? null;
            break;
          }
        }
      }
      if (!pad) return;
      const captured = capturedInput(bit, pad.buttons, pad.axes, baseline, baselineButtons);
      if (!captured) return;
      const active = gamepads.getActiveProfile(curSlot);
      if (active) gamepads.saveGamepadProfile(active.id, profileAfterCapture(active.profile, bit, captured));
      cancelRebind();
      refreshGrid();
    };
    rebindPollId = raf(pollRebind);
  };

  const stopVizLoop = (): void => {
    if (vizRafId !== null) {
      cancelRaf(vizRafId);
      vizRafId = null;
    }
  };
  const updateVizLoop = (): void => {
    if (!openState || disposed || ac.signal.aborted) return;
    vizRafId = raf(updateVizLoop);
    stickViz.update(localSlot());
  };
  const getScope = (): 'game' | 'global' => settingScope(perGameCheckbox?.checked);

  const setModalHidden = (hidden: boolean): void => {
    if (panel) panel.hidden = hidden;
    if (backdrop) backdrop.hidden = hidden;
  };
  const close = (): void => {
    unsubSwitch2?.();
    unsubSwitch2 = null;
    panel?.classList.remove('open');
    backdrop?.classList.remove('visible');
    setModalHidden(true);
    openState = false;
    stopVizLoop();
    cancelRebind();
    host.onRemapActiveChange?.(false);
  };

  const startQuickSetup = (): void => {
    if (disposed) return;
    if (openState) close();
    host.onStartRemap?.();
  };

  const removePanelNodes = (): void => {
    panel?.remove();
    backdrop?.remove();
    panel = null;
    backdrop = null;
    mapGrid = null;
    perGameCheckbox = null;
    stickViz.reset();
  };

  const onReset = (): void => {
    if (disposed) return;
    if (!confirmFn('Reset all controller settings to defaults?')) return;
    for (const key of resetStorageKeys(romHash())) safeStore(() => storage.removeItem(key), undefined);
    host.onKeyMapChanged?.(getKeyboardMap());
    const active = gamepads.getActiveProfile(localSlot());
    if (active) gamepads.clearGamepadProfile(active.id);
    if (openState) open();
  };

  const buildSlotSection = (parent: HTMLElement): void => {
    const slot = localSlot();
    const detected = gamepads.getDetected();
    if (detected.length === 0) return;
    const assigned = gamepads.getAssignments()[String(slot)]?.gamepadIndex;
    const select = createDomEl(doc, 'select', {
      className: 'cs-slot-select',
      onChange: () => {
        const idx = Number(select.value);
        if (Number.isInteger(idx)) {
          gamepads.reassignSlot(slot, idx);
          if (openState) open();
        }
      },
    });
    for (const opt of formatSlotPadOptions(detected, (id) => gamepads.displayName(id))) {
      const optionEl = createDomEl(doc, 'option', { value: String(opt.index) }, opt.label);
      if (opt.index === assigned) optionEl.selected = true;
      select.appendChild(optionEl);
    }
    if (assigned !== undefined) select.value = String(assigned);
    parent.appendChild(el('div', 'cs-slot-row', el('span', null, `P${slot + 1} Controller`), select));
  };

  const buildSwitch2Section = (parent: HTMLElement): void => {
    const s2 = host.switch2;
    if (!s2?.isSupported()) return;
    const statusEl = el('span', 'cs-switch2-status');
    const connectBtn = btn('cs-quick-btn', 'Connect Switch 2 Pro', () => void s2.connect().catch(() => undefined));
    const sync = (st: ReturnType<typeof s2.getState>): void => {
      statusEl.textContent = st.status || 'Switch 2 Pro (USB-C)';
      connectBtn.hidden = !st.connectVisible;
      connectBtn.classList.toggle('hidden', !st.connectVisible);
    };
    sync(s2.getState());
    unsubSwitch2 = s2.subscribe?.(sync) ?? null;
    parent.appendChild(el('div', 'cs-switch2-row', statusEl, connectBtn));
  };

  const buildPanel = (): void => {
    removePanelNodes();
    unsubSwitch2?.();
    unsubSwitch2 = null;
    const newBackdrop = createDomEl(doc, 'div', { id: 'cs-backdrop', onClick: close });
    const newPanel = createDomEl(doc, 'div', { id: 'controller-settings' });
    newPanel.setAttribute('role', 'dialog');
    newPanel.setAttribute('aria-modal', 'true');
    newPanel.setAttribute('aria-label', 'Controller Settings');
    newPanel.hidden = true;
    newBackdrop.hidden = true;
    backdrop = newBackdrop;
    panel = newPanel;
    const active = gamepads.getActiveProfile(localSlot());
    const s2Hint = host.switch2?.isSupported()
      ? ' Switch 2 Pro (experimental): USB-C cable only; the first time, press Connect Switch 2 Pro before starting.'
      : '';
    const padHint =
      'Tested: a modern Xbox controller. Other gamepads your browser recognizes should work; if buttons land in the wrong place, use Quick Setup below.' +
      s2Hint;
    const checkbox = createDomEl(doc, 'input', { type: 'checkbox' });
    const hash = romHash();
    if (hash) checkbox.checked = safeStore(() => storage.getItem(gameSettingKey(hash, RANGE_KEY)), null) !== null;
    perGameCheckbox = checkbox;
    mapGrid = el('div', 'cs-map-grid');
    populateMappingGrid(mapGrid);

    newPanel.append(
      el('div', 'cs-header', el('span', 'cs-title', 'Controller Settings'), btn('cs-close', '×', close)),
      el(
        'div',
        active ? 'cs-pad-status cs-pad-status-active' : 'cs-pad-status cs-pad-status-idle',
        active ? padStatusText(gamepads.displayName(active.id), active.profileName) : 'No controller detected',
      ),
      el('div', 'cs-pad-hint', padHint),
    );
    buildSlotSection(newPanel);
    buildSwitch2Section(newPanel);
    newPanel.append(
      el(
        'div',
        'cs-map-top',
        el('div', 'cs-section-label cs-section-label-inline', 'Button Mapping'),
        btn('cs-quick-btn', 'Quick Setup ▸', startQuickSetup),
      ),
      mapGrid,
      el('div', 'cs-sep'),
    );
    stickViz.build(newPanel);
    newPanel.appendChild(el('div', 'cs-sep'));
    buildAnalogTuningSection(doc, newPanel, gamepads, getScope);
    newPanel.appendChild(el('div', 'cs-sep'));
    buildDeadzonesSection(doc, newPanel, gamepads, getScope);
    buildVgpSection(doc, newPanel, host.vgp, close);
    newPanel.appendChild(
      el(
        'div',
        'cs-footer',
        el('label', null, checkbox, 'Save for this game only'),
        el(
          'div',
          'cs-footer-actions',
          btn('cs-footer-reset', 'Reset', onReset),
          btn('cs-quick-btn', 'Done', () => {
            showSavedToast();
            close();
          }),
        ),
      ),
    );
    doc.body?.append(newBackdrop, newPanel);
  };

  const open = (): void => {
    if (disposed) return;
    cancelRebind();
    stopVizLoop();
    buildPanel();
    setModalHidden(false);
    panel?.classList.add('open');
    backdrop?.classList.add('visible');
    openState = true;
    host.onRemapActiveChange?.(true);
    updateVizLoop();
  };
  const toggle = (): void => (openState ? close() : open());

  const onGamepadChange = (): void => {
    if (disposed) return;
    if (hotPlugTimer !== null) clearTimer(hotPlugTimer);
    hotPlugTimer = setTimer(() => {
      hotPlugTimer = null;
      if (!disposed && openState) open();
    }, 0);
  };
  const onDocKeyDown = (ev: KeyboardEvent): void => {
    if (disposed || !openState || host.isRemapWizardActive?.()) return;
    if (ev.key === 'Escape' || resolveEventKeyCode(ev) === 27) {
      ev.preventDefault();
      ev.stopPropagation();
      if (rebindCell) cancelRebind();
      else close();
    }
  };

  setGpListener(true, onGamepadChange);
  doc.addEventListener('keydown', onDocKeyDown, true);

  return {
    open,
    close,
    toggle,
    startQuickSetup,
    refreshGrid,
    isOpen: () => openState,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      ac.abort();
      close();
      removePanelNodes();
      if (hotPlugTimer !== null) {
        clearTimer(hotPlugTimer);
        hotPlugTimer = null;
      }
      for (const id of toastTimers) clearTimer(id);
      toastTimers.clear();
      for (const toast of activeToasts) toast.remove();
      activeToasts.clear();
      doc.removeEventListener('keydown', onDocKeyDown, true);
      setGpListener(false, onGamepadChange);
    },
  };
}

export const createControllerSettingsPanel = mountControllerSettingsPanel;
