import { createSafeGamepadStorage, type GamepadManager, type GamepadStorageLike } from './gamepad-manager.ts';
import { decodeGamepadProfileJson, type PadProfile } from './gamepad-profile.ts';
import {
  finishedProfile,
  KEYBOARD_MAP_KEY,
  loadSavedWizardKeyMap,
  resolveEventKeyCode,
  startWizardState,
  wizardInput,
  wizardProfileFromPadProfile,
  wizardPrompt,
  type WizardInput,
  type WizardKeyMap,
  type WizardPadProfile,
  type WizardState,
} from './remap-step.ts';

export {
  DEFAULT_KEY_MAP,
  finishedProfile,
  KEYBOARD_MAP_KEY,
  loadSavedWizardKeyMap,
  resolveEventKeyCode,
  startWizardState,
  stepAfter,
  stepVerdict,
  WIZARD_STEPS,
  wizardInput,
  wizardProfileFromPadProfile,
  wizardPrompt,
  type AxisButtons,
  type InputKind,
  type StepKind,
  type StepVerdict,
  type StickAxis,
  type StickGroup,
  type WizardInput,
  type WizardKeyMap,
  type WizardOutcome,
  type WizardPadProfile,
  type WizardPrompt,
  type WizardState,
  type WizardStep,
} from './remap-step.ts';

export interface RemapWizardBinderOptions {
  readonly doc: Document;
  readonly gamepadManager?: Pick<
    GamepadManager,
    | 'getAssignments'
    | 'getDetected'
    | 'hasCustomProfile'
    | 'getDefaultProfile'
    | 'saveGamepadProfile'
    | 'nativeGetGamepads'
  > | null;
  readonly storage?: GamepadStorageLike | undefined;
  readonly getLocalSlot?: (() => number) | undefined;
  readonly now?: (() => number) | undefined;
  readonly onActiveChange?: ((active: boolean) => void) | undefined;
  readonly onSaved?:
    | ((saved: { readonly profile: WizardPadProfile | null; readonly keyMap: WizardKeyMap }) => void)
    | undefined;
  readonly onToast?: ((message: string, tone: 'success' | 'warn') => void) | undefined;
}

export interface RemapWizardBinder {
  start(inGame?: boolean): void;
  cancel(): void;
  back(): void;
  skip(): void;
  isActive(): boolean;
  getState(): WizardState | null;
  handleInput(input: WizardInput): void;
  dispose(): void;
}

function toManagerPadProfile(p: WizardPadProfile): PadProfile {
  const buttonsEntries: [string, number][] = [];
  for (const [k, v] of Object.entries(p.buttons)) buttonsEntries.push([String(k), v]);
  const axisButtonEntries: [string, { readonly pos: number; readonly neg: number }][] = [];
  for (const [k, v] of Object.entries(p.axisButtons ?? {})) axisButtonEntries.push([String(k), v]);
  return {
    name: p.name,
    buttons: Object.fromEntries(buttonsEntries),
    axes: {
      stickX: p.axes['stickX'] ?? null,
      stickY: p.axes['stickY'] ?? null,
    },
    axisButtons: Object.fromEntries(axisButtonEntries),
    axisRange: p.axisRange ?? null,
    axisCenter: p.axisCenter ?? null,
    deadzone: p.deadzone ?? null,
  };
}

/**
 * Binds `#remap-wizard` (overlay) and `#ingame-remap` (in-game modal) DOM
 * controls, keyboard capture, gamepad polling, and localStorage persistence.
 */
export function createRemapWizardBinder(opts: RemapWizardBinderOptions): RemapWizardBinder {
  const { doc } = opts;
  const storage = opts.storage ?? createSafeGamepadStorage();
  const now = opts.now ?? (() => Date.now());
  let active = false;
  let inGameMode = false;
  let state: WizardState | null = null;
  let gamepadId: string | null = null;
  let debounceUntil = 0;
  let pollTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let wrongStickTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let keyHandler: ((ev: KeyboardEvent) => void) | null = null;
  let baselineButtons = new Set<string>();
  let baselineAxes = new Set<string>();
  let hadGamepad = false;
  let hotPlugTick = 0;
  let disposed = false;

  const setElVisible = (el: Element | null, visible: boolean): void => {
    if (!el) return;
    if ('hidden' in el) {
      // SAFETY: Element inherits HTMLElement.hidden in DOM; guarded by `'hidden' in el`.
      (el as HTMLElement).hidden = !visible;
    }
    el.classList.toggle('hidden', !visible);
  };

  const resolveGamepadId = (): string | null => {
    const gm = opts.gamepadManager;
    if (!gm) return null;
    const slot = opts.getLocalSlot?.() ?? 0;
    const assigned = gm.getAssignments()[String(slot)]?.gamepadId;
    if (assigned) return assigned;
    const detected = gm.getDetected();
    return detected.length > 0 ? (detected[0]?.id ?? null) : null;
  };

  const attachHotPlugPad = (
    gps: ArrayLike<{ readonly id: string; readonly connected?: boolean | undefined } | null | undefined>,
  ): void => {
    const gm = opts.gamepadManager;
    if (gamepadId !== null || !gm) return;
    let nextId = resolveGamepadId();
    for (let i = 0; !nextId && i < gps.length; i += 1) if (gps[i]?.connected !== false) nextId = gps[i]?.id ?? null;
    if (!nextId) return;
    gamepadId = nextId;
    if (state?.profile !== null) return;
    let base: PadProfile | null = null;
    try {
      const raw = gm.hasCustomProfile(nextId) ? storage.getItem(`gamepad-profile:${nextId}`) : null;
      if (raw) base = decodeGamepadProfileJson(raw);
    } catch {
      /* storage blocked */
    }
    const seeded = wizardProfileFromPadProfile(base ?? gm.getDefaultProfile(nextId));
    state = {
      ...state,
      profile: seeded,
      history: state.history.map((h) => (h.profile === null ? { ...h, profile: seeded } : h)),
    };
  };

  const captureHeldButtons = (): Set<string> => {
    const held = new Set<string>();
    const gps = opts.gamepadManager?.nativeGetGamepads() ?? [];
    for (let gi = 0; gi < gps.length; gi += 1) {
      const gp = gps[gi];
      if (!gp) continue;
      for (let bi = 0; bi < gp.buttons.length; bi += 1) {
        if (gp.buttons[bi]?.pressed) held.add(`${gi}:${bi}`);
      }
    }
    return held;
  };

  const captureHeldAxes = (): Set<string> => {
    const held = new Set<string>();
    const gps = opts.gamepadManager?.nativeGetGamepads() ?? [];
    for (let gi = 0; gi < gps.length; gi += 1) {
      const gp = gps[gi];
      if (!gp) continue;
      for (let ai = 0; ai < gp.axes.length; ai += 1) {
        const val = gp.axes[ai] ?? 0;
        if (Number.isFinite(val) && Math.abs(val) > 0.5) held.add(`${gi}:${ai}:${val > 0 ? '+' : '-'}`);
      }
    }
    return held;
  };

  const elementsForMode = (inGame: boolean) => {
    const prefix = inGame ? 'ingame-remap' : 'remap';
    return {
      promptEl: doc.getElementById(`${prefix}-prompt`),
      progressEl: doc.getElementById(`${prefix}-progress`),
      backBtn: doc.getElementById(`${prefix}-back`),
      skipBtn: doc.getElementById(`${prefix}-skip`),
      cancelBtn: doc.getElementById(`${prefix}-cancel`),
    };
  };

  const updatePrompt = (): void => {
    if (!active || !state) return;
    const { promptEl, progressEl, backBtn } = elementsForMode(inGameMode);
    const info = wizardPrompt(state);
    if (promptEl) promptEl.textContent = info.prompt;
    if (progressEl) progressEl.textContent = info.progress;
    if (backBtn && 'disabled' in backBtn) {
      // SAFETY: `#remap-back` / `#ingame-remap-back` are `<button>` elements.
      (backBtn as HTMLButtonElement).disabled = !info.canGoBack;
    }
  };

  const clearTimers = (): void => {
    if (pollTimer !== null) {
      globalThis.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (wrongStickTimer !== null) {
      globalThis.clearTimeout(wrongStickTimer);
      wrongStickTimer = null;
    }
  };

  const cancel = (): void => {
    if (!active) return;
    const wasInGame = inGameMode;
    active = false;
    state = null;
    gamepadId = null;
    inGameMode = false;
    clearTimers();
    if (keyHandler) {
      doc.removeEventListener('keydown', keyHandler, true);
      keyHandler = null;
    }
    if (wasInGame) {
      setElVisible(doc.getElementById('ingame-remap'), false);
    } else {
      setElVisible(doc.getElementById('remap-wizard'), false);
      setElVisible(doc.getElementById('gamepad-controls'), true);
      setElVisible(doc.getElementById('gamepad-status'), true);
    }
    opts.onActiveChange?.(false);
  };

  const saveAndClose = (finalState: WizardState): void => {
    const id = gamepadId ?? resolveGamepadId();
    const profile = finishedProfile(finalState);
    if (id && profile && opts.gamepadManager) {
      opts.gamepadManager.saveGamepadProfile(id, toManagerPadProfile(profile));
    }
    try {
      storage.setItem(KEYBOARD_MAP_KEY, JSON.stringify(finalState.keyMap));
    } catch {
      /* storage blocked */
    }
    opts.onSaved?.({ profile, keyMap: finalState.keyMap });
    cancel();
  };

  const applyInput = (input: WizardInput): 'advanced' | 'done' | 'ignored' | 'wrong-stick' | 'inactive' => {
    if (!active || !state) return 'inactive';
    const outcome = wizardInput(state, input);
    state = outcome.state;
    if (outcome.result === 'ignored') return 'ignored';
    if (outcome.result === 'wrong-stick') {
      const { promptEl } = elementsForMode(inGameMode);
      if (promptEl) {
        promptEl.textContent = `Must use same stick as ${outcome.pairName} — try again`;
        if (wrongStickTimer !== null) globalThis.clearTimeout(wrongStickTimer);
        wrongStickTimer = globalThis.setTimeout(() => {
          wrongStickTimer = null;
          updatePrompt();
        }, 1000);
      }
      return 'wrong-stick';
    }
    debounceUntil = now() + 150;
    if (outcome.result === 'done') {
      saveAndClose(state);
      return 'done';
    }
    baselineButtons = captureHeldButtons();
    baselineAxes = captureHeldAxes();
    updatePrompt();
    return outcome.result;
  };

  const handleInput = (input: WizardInput): void => {
    void applyInput(input);
  };

  const pollGamepads = (): void => {
    if (!active || disposed) return;
    pollTimer = globalThis.setTimeout(pollGamepads, 16);
    if (now() < debounceUntil) return;
    const gps = opts.gamepadManager?.nativeGetGamepads() ?? [];
    hotPlugTick += 1;
    if (hotPlugTick % 30 === 0) {
      let hasNow = false;
      for (let i = 0; i < gps.length; i += 1) {
        if (gps[i] && gps[i]?.connected !== false) {
          hasNow = true;
          break;
        }
      }
      if (hasNow && !hadGamepad) {
        attachHotPlugPad(gps);
        [baselineButtons, baselineAxes, hadGamepad] = [captureHeldButtons(), captureHeldAxes(), true];
        updatePrompt();
        opts.onToast?.('Controller connected', 'success');
      } else if (!hasNow && hadGamepad) {
        opts.onToast?.('Controller disconnected', 'warn');
        hadGamepad = false;
      }
    }
    for (let gi = 0; gi < gps.length; gi += 1) {
      const gp = gps[gi];
      if (!gp) continue;
      for (let bi = 0; bi < gp.buttons.length; bi += 1) {
        const key = `${gi}:${bi}`;
        if (!gp.buttons[bi]?.pressed) baselineButtons.delete(key);
        else if (!baselineButtons.has(key)) {
          baselineButtons.add(key);
          if (applyInput({ kind: 'button', index: bi }) !== 'ignored') return;
        }
      }
      for (let ai = 0; ai < gp.axes.length; ai += 1) {
        const val = gp.axes[ai] ?? 0;
        if (!Number.isFinite(val) || Math.abs(val) <= 0.5) {
          baselineAxes.delete(`${gi}:${ai}:+`);
          baselineAxes.delete(`${gi}:${ai}:-`);
        } else {
          const sign = val > 0 ? '+' : '-';
          baselineAxes.delete(`${gi}:${ai}:${val > 0 ? '-' : '+'}`);
          const axisKey = `${gi}:${ai}:${sign}`;
          if (!baselineAxes.has(axisKey)) {
            baselineAxes.add(axisKey);
            if (applyInput({ kind: 'axis', index: ai, positive: val > 0 }) !== 'ignored') return;
          }
        }
      }
    }
  };

  const onOverlayBack = (): void => handleInput({ kind: 'back' });
  const onOverlaySkip = (): void => handleInput({ kind: 'skip' });
  const onOverlayCancel = (): void => cancel();

  for (const mode of [false, true]) {
    const els = elementsForMode(mode);
    els.backBtn?.addEventListener('click', onOverlayBack);
    els.skipBtn?.addEventListener('click', onOverlaySkip);
    els.cancelBtn?.addEventListener('click', onOverlayCancel);
  }

  return {
    start(inGame = false): void {
      if (disposed) return;
      if (active) cancel();
      const gm = opts.gamepadManager;
      const id = resolveGamepadId();
      gamepadId = id;

      let profile: WizardPadProfile | null = null;
      if (id && gm) {
        let baseProfile: PadProfile | null = null;
        if (gm.hasCustomProfile(id)) {
          const raw = storage.getItem(`gamepad-profile:${id}`);
          baseProfile = raw ? decodeGamepadProfileJson(raw) : null;
        }
        profile = wizardProfileFromPadProfile(baseProfile ?? gm.getDefaultProfile(id));
      }
      state = startWizardState(profile, loadSavedWizardKeyMap(storage));
      active = true;
      inGameMode = inGame;
      debounceUntil = 0;
      opts.onActiveChange?.(true);

      if (inGameMode) {
        setElVisible(doc.getElementById('ingame-remap'), true);
      } else {
        setElVisible(doc.getElementById('remap-wizard'), true);
        setElVisible(doc.getElementById('gamepad-controls'), false);
        setElVisible(doc.getElementById('gamepad-status'), false);
      }

      hadGamepad = Array.from(gm?.nativeGetGamepads() ?? []).some((gp) => Boolean(gp && gp.connected !== false));
      baselineButtons = hadGamepad ? captureHeldButtons() : new Set<string>();
      baselineAxes = hadGamepad ? captureHeldAxes() : new Set<string>();
      hotPlugTick = 0;

      keyHandler = (ev: KeyboardEvent): void => {
        if (!active) return;
        const keyCode = resolveEventKeyCode(ev);
        if (keyCode === 27 || ev.key === 'Escape') {
          cancel();
          return;
        }
        ev.preventDefault();
        if (now() < debounceUntil || keyCode <= 0) return;
        handleInput({ kind: 'key', keyCode });
      };
      doc.addEventListener('keydown', keyHandler, true);
      updatePrompt();
      pollGamepads();
    },
    cancel,
    back: onOverlayBack,
    skip: onOverlaySkip,
    isActive: () => active,
    getState: () => state,
    handleInput,
    dispose(): void {
      if (disposed) return;
      if (active) cancel();
      disposed = true;
      for (const mode of [false, true]) {
        const els = elementsForMode(mode);
        els.backBtn?.removeEventListener('click', onOverlayBack);
        els.skipBtn?.removeEventListener('click', onOverlaySkip);
        els.cancelBtn?.removeEventListener('click', onOverlayCancel);
      }
    },
  };
}
