import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import {
  clampHostDelayFrames,
  DEFAULT_HOST_DELAY_FRAMES,
  deriveHostControlsView,
  isHostMode,
  isHostResyncMode,
  loadHostSettings,
  saveHostSettings,
  type HostMode,
  type HostSettings,
  type StorageLike,
} from './host-settings.ts';
import { PLAY_IDS } from './play-ids.ts';
import { mountHostPasswordControl, type HostPasswordControlHandle } from './room-password.ts';
import { setShown, type ShellBinder } from './shell-binder.ts';

export interface HostSettingsBinderOptions {
  readonly doc: Document;
  readonly storage?: StorageLike | null | undefined;
  readonly shellBinder?: Pick<ShellBinder, 'dispatch' | 'getState'> | null | undefined;
  readonly getAutoDelayFrames?: (() => number) | undefined;
  readonly onChange?: ((settings: HostSettings, changed: Partial<HostSettings>) => void) | undefined;
  readonly onPasswordChange?: ((password: string | null) => void) | undefined;
}

export interface HostSettingsBinderHandle {
  getSettings(): HostSettings;
  syncVisibility(hostShown?: boolean, mode?: HostMode, authoritative?: boolean): void;
  syncFromRoomView(view: RoomView): void;
  dispose(): void;
}

const readDefaultStorage = (): StorageLike | null => {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
};
const asInput = (el: HTMLElement | null): HTMLInputElement | null =>
  typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement ? el : null;
const asSelect = (el: HTMLElement | null): HTMLSelectElement | null =>
  typeof HTMLSelectElement !== 'undefined' && el instanceof HTMLSelectElement ? el : null;

/** Binds host lobby match settings (`#mode-select`, `#opt-*`, `#delay-*`) to `host-settings.ts` and `setShown`. */
export function bindHostSettingsDom(opts: HostSettingsBinderOptions): HostSettingsBinderHandle {
  const { doc, shellBinder, onChange, onPasswordChange } = opts;
  const storage = opts.storage === undefined ? readDefaultStorage() : opts.storage;
  const byId = (id: (typeof PLAY_IDS)[keyof typeof PLAY_IDS]): HTMLElement | null => doc.getElementById(id);
  const modeSelect = asSelect(byId(PLAY_IDS.modeSelect));
  const optResync = asSelect(byId(PLAY_IDS.optResync));
  const delaySelect = asSelect(byId(PLAY_IDS.delaySelect));
  const delayEffective = byId(PLAY_IDS.delayEffective);
  const classicModeHint = byId(PLAY_IDS.classicModeHint);
  const rollbackOptions = byId(PLAY_IDS.rollbackOptions);
  const delayPicker = byId(PLAY_IDS.delayPicker);
  const optRomSharing = asInput(byId(PLAY_IDS.optRomSharing));
  const romSharingDisclaimer = byId(PLAY_IDS.romSharingDisclaimer);
  const toggles = [
    ['listed', asInput(byId(PLAY_IDS.optListed))],
    ['earlyVideo', asInput(byId(PLAY_IDS.optEarlyVideo))],
    ['delayAuto', asInput(byId(PLAY_IDS.delayAuto))],
    ['sfuOnly', asInput(byId(PLAY_IDS.optSfuOnly))],
  ] as const;

  let settings = loadHostSettings(storage);
  let disposed = false;

  const isHostVisible = (): boolean => {
    const state = shellBinder?.getState();
    if (state) return state.screen === 'lobby' && state.role === 'host';
    return byId(PLAY_IDS.hostControls)?.hidden !== true;
  };

  const syncVisibility = (hostShown = isHostVisible(), mode?: HostMode, authoritative = false): void => {
    if (disposed) return;
    if (authoritative && mode && mode !== settings.mode) {
      settings = { ...settings, mode };
      applyControlsDom();
    }
    const autoFrames = opts.getAutoDelayFrames?.() ?? DEFAULT_HOST_DELAY_FRAMES;
    const view = deriveHostControlsView(settings, autoFrames);
    setShown(classicModeHint, hostShown && view.showClassicHint);
    setShown(rollbackOptions, hostShown && view.showRollbackOptions);
    setShown(delayPicker, hostShown && view.showDelayPicker);
    if (delayEffective) delayEffective.textContent = view.effectiveDelayText;
    if (optRomSharing && settings.mode === 'streaming') {
      optRomSharing.checked = false;
      optRomSharing.disabled = true;
      setShown(romSharingDisclaimer, false);
    }
  };

  const applyControlsDom = (): void => {
    const autoFrames = opts.getAutoDelayFrames?.() ?? DEFAULT_HOST_DELAY_FRAMES;
    const view = deriveHostControlsView(settings, autoFrames);
    if (modeSelect) {
      modeSelect.value = settings.mode;
      if (view.showClassicHint && classicModeHint)
        modeSelect.setAttribute?.('aria-describedby', PLAY_IDS.classicModeHint);
      else modeSelect.removeAttribute?.('aria-describedby');
      if (typeof Event === 'function') modeSelect.dispatchEvent?.(new Event('kn-select-sync'));
    }
    if (optResync) {
      optResync.value = settings.resync;
      if (typeof Event === 'function') optResync.dispatchEvent?.(new Event('kn-select-sync'));
    }
    for (const [key, input] of toggles) if (input) input.checked = settings[key];
    if (delaySelect) {
      delaySelect.value = String(settings.delayFrames);
      delaySelect.disabled = view.delaySelectDisabled;
      if (typeof Event === 'function') delaySelect.dispatchEvent?.(new Event('kn-select-sync'));
    }
    if (delayEffective) delayEffective.textContent = view.effectiveDelayText;
    if (optRomSharing && settings.mode === 'streaming') {
      optRomSharing.checked = false;
      optRomSharing.disabled = true;
      setShown(romSharingDisclaimer, false);
    }
  };

  const update = (patch: Partial<HostSettings>, dispatchMode: boolean): void => {
    if (disposed) return;
    settings = { ...settings, ...patch };
    saveHostSettings(storage, settings);
    if (dispatchMode) shellBinder?.dispatch({ type: 'SET_MODE', mode: settings.mode });
    applyControlsDom();
    syncVisibility();
    onChange?.(settings, patch);
  };

  const syncFromRoomView = (view: RoomView): void => {
    if (disposed) return;
    passwordCtrl?.sync(view.hasPassword);
    const listedEl = toggles[0][1];
    if (listedEl) listedEl.disabled = view.hasPassword;
    if (settings.listed !== view.listed) {
      settings = { ...settings, listed: view.listed };
      applyControlsDom();
    }
    if (optRomSharing && view.mode === 'streaming') {
      optRomSharing.checked = false;
      optRomSharing.disabled = true;
      setShown(romSharingDisclaimer, false);
    } else if (optRomSharing && 'romSharing' in view && typeof view.romSharing === 'boolean') {
      optRomSharing.checked = view.romSharing;
    }
  };

  const detach: Array<() => void> = [];
  const listenChange = (el: HTMLElement | null, fn: () => void): void => {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener('change', fn);
    detach.push(() => el.removeEventListener('change', fn));
  };

  listenChange(modeSelect, () => {
    if (modeSelect && isHostMode(modeSelect.value)) update({ mode: modeSelect.value }, true);
  });
  listenChange(optResync, () => {
    if (optResync && isHostResyncMode(optResync.value)) update({ resync: optResync.value }, false);
  });
  listenChange(delaySelect, () => {
    if (delaySelect) update({ delayFrames: clampHostDelayFrames(delaySelect.value) }, false);
  });
  for (const [key, input] of toggles) listenChange(input, () => input && update({ [key]: input.checked }, false));

  const passwordCtrl: HostPasswordControlHandle | null = onPasswordChange
    ? mountHostPasswordControl({
        doc,
        onSetPassword: (pw) => onPasswordChange(pw),
        onClearPassword: () => onPasswordChange(null),
      })
    : null;

  if (settings.mode !== 'rollback') shellBinder?.dispatch({ type: 'SET_MODE', mode: settings.mode });
  applyControlsDom();
  syncVisibility();

  return {
    getSettings: () => settings,
    syncVisibility,
    syncFromRoomView,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      passwordCtrl?.dispose();
      for (const off of detach.splice(0)) off();
    },
  };
}
