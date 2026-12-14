import type { RoomView } from '../../shared/protocol/room-schemas.ts';
import type { SfuProviderKind } from '../transport/sfu-adapter.ts';
import { shareOrCopyInvite, type ClipboardTarget } from './clipboard.ts';
import { gameModeToHostMode } from './host-settings.ts';
import { buildInviteLinks, navigateToSpectate } from './invite-url.ts';
import { setShown, type VisibilityTarget } from './dom-visibility.ts';
import { PLAY_IDS } from './play-ids.ts';
import {
  initShellState,
  shellView,
  transitionShell,
  type PrimaryScreen,
  type ShellDialog,
  type ShellEvent,
  type ShellMode,
  type ShellOverlay,
  type ShellRole,
  type ShellState,
  type ShellViewModel,
} from './shell-machine.ts';

export { setShown, type VisibilityTarget };

export const DEBUG_DIAGNOSTIC_IDS = [PLAY_IDS.diagMeta, PLAY_IDS.perfReadout, PLAY_IDS.audioFlushBtn] as const;

export const HIDDEN_DEFAULT_EXTRA_IDS = [
  PLAY_IDS.sfuOnlyOption,
  PLAY_IDS.touchBar,
  PLAY_IDS.touchA,
  PLAY_IDS.touchB,
  PLAY_IDS.touchZ,
  PLAY_IDS.touchStart,
  PLAY_IDS.cachedRomRow,
] as const;

function syncMoreDropdownPopover(el: HTMLElement | null, open: boolean): void {
  if (!el) return;
  const pop = 'showPopover' in el && typeof el.showPopover === 'function';
  const clear = () => {
    const has =
      typeof el.hasAttribute === 'function' ? el.hasAttribute('popover') : el.getAttribute?.('popover') !== null;
    if (has) el.removeAttribute?.('popover');
  };
  if (!pop) return clear();
  try {
    const isOpen =
      typeof el.matches === 'function' ? el.matches(':popover-open') : el.getAttribute?.('popover') === 'manual';
    if (open && !isOpen) return void [el.setAttribute('popover', 'manual'), el.showPopover()];
    if (!open && isOpen && 'hidePopover' in el && typeof el.hidePopover === 'function') el.hidePopover();
  } catch {
    clear();
  }
  if (!open) clear();
}

/** Applies a pure `ShellViewModel` to the DOM using `setShown` only (zero inline styles). */
export function applyShellView(doc: Document, view: ShellViewModel, debugUi: boolean): void {
  for (const [id, shown] of Object.entries(view.shown)) setShown(doc.getElementById(id), shown);
  syncMoreDropdownPopover(doc.getElementById(PLAY_IDS.moreDropdown), Boolean(view.shown[PLAY_IDS.moreDropdown]));
  for (const id of DEBUG_DIAGNOSTIC_IDS) {
    setShown(
      doc.getElementById(id),
      debugUi && (id === PLAY_IDS.diagMeta ? view.screen === 'lobby' : view.screen === 'playing'),
    );
  }
  for (const id of HIDDEN_DEFAULT_EXTRA_IDS) {
    setShown(doc.getElementById(id), false);
  }
  const startBtn = doc.getElementById(PLAY_IDS.startBtn);
  if (typeof HTMLButtonElement !== 'undefined' && startBtn instanceof HTMLButtonElement) {
    startBtn.disabled = !view.startButton.enabled;
    startBtn.textContent = view.startButton.label;
  }
  const moreBtn = doc.getElementById(PLAY_IDS.toolbarMore);
  if (moreBtn && typeof moreBtn.setAttribute === 'function') {
    moreBtn.setAttribute('aria-expanded', String(Boolean(view.shown[PLAY_IDS.moreDropdown])));
  }
}

export interface ShellBinderOptions {
  readonly doc: Document;
  readonly localPid: string;
  readonly soloRequested: boolean;
  readonly debugUi: boolean;
  readonly compatSupported?: boolean;
  readonly origin?: string | undefined;
  readonly roomCode?: string | undefined;
  readonly sfuProvider?: SfuProviderKind | undefined;
  readonly clipboard?: ClipboardTarget | null | undefined;
  readonly onCopyStatus?: ((message: string) => void) | undefined;
  readonly onScreenChange?: ((screen: PrimaryScreen, inLobby: boolean) => void) | undefined;
  readonly onHostControlsRender?: ((hostShown: boolean, mode: ShellMode, authoritative: boolean) => void) | undefined;
  readonly onDialogChange?: ((dialog: ShellDialog) => void) | undefined;
  readonly onOverlayChange?: ((overlay: ShellOverlay) => void) | undefined;
  readonly onRemapOverlayClosed?: (() => void) | undefined;
  readonly onGestureAck?: (() => void) | undefined;
  readonly onGestureAudioUnlock?: (() => void) | undefined;
  readonly getAudioState?: (() => string) | undefined;
  readonly navigate?: ((url: string) => void) | undefined;
  readonly onWatchInstead?: (() => void) | undefined;
  readonly onEndMatch?: (() => void) | undefined;
  readonly onLeave?: () => void;
}

export interface ShellBinder {
  getState(): ShellState;
  setLocalPid?(pid: string): void;
  dispatch(event: ShellEvent): ShellState;
  getPreviewPhase(): 'none' | 'loading' | 'playing';
  isGameplayVisible(): boolean;
  getActiveOverlay(): ShellOverlay;
  setPreviewOverlayOpen(open: boolean): void;
  noteBootRejected(attemptId: number | null): void;
  noteBootRetry?(latestView: RoomView | null): void;
  noteOwnRom(ownRomHashed: boolean, latestView: RoomView | null): void;
  syncFromRoomView(view: RoomView, ownRomHashed: boolean): void;
  dispose(): void;
}

/** Wires `shell-machine.ts` state transitions and visibility onto the play-v2 DOM. */
export function createShellBinder(opts: ShellBinderOptions): ShellBinder {
  const { doc, localPid, soloRequested, debugUi, compatSupported = true, onLeave } = opts;
  let activePid = localPid;
  // Solo mode still waits on the ROM picker overlay until a local ROM is supplied/booting starts.
  let state = initShellState({ soloRequested: false, compatSupported });
  let previewPhase: 'none' | 'loading' | 'playing' = 'none';
  let previewOverlayOpen = false;
  let previewOverlay: ShellOverlay = 'none';
  let rejectedAttemptId: number | null = null;
  let [latestAttemptId, lastIsWatchReceiver, pendingCoreReadyWhileGesture, gestureAcked] = [0, false, false, false];
  let lastScreen: PrimaryScreen | null = null;
  let lastInLobby: boolean | null = null;
  let lastDialog: ShellDialog | null = null;
  let lastOverlay: ShellOverlay | null = null;
  let lastIngameRemapOpen = false;
  let inviteMenuOpen = false;

  const setInviteMenuOpen = (open: boolean): void => {
    inviteMenuOpen = open;
    setShown(doc.getElementById(PLAY_IDS.inviteMenu), open);
    const copyBtn = doc.getElementById(PLAY_IDS.copyLink);
    if (copyBtn && typeof copyBtn.setAttribute === 'function') {
      copyBtn.setAttribute('aria-expanded', String(open));
    }
  };

  const applyAndNotify = (effectiveView: ShellViewModel, authoritativeMode?: ShellMode): void => {
    applyShellView(doc, effectiveView, debugUi);
    const prevRemap = lastIngameRemapOpen;
    lastIngameRemapOpen = Boolean(effectiveView.shown[PLAY_IDS.ingameRemap]);
    if (prevRemap && !lastIngameRemapOpen) opts.onRemapOverlayClosed?.();
    const inLobby = Boolean(effectiveView.shown[PLAY_IDS.overlay]);
    if (effectiveView.screen !== lastScreen || inLobby !== lastInLobby) {
      lastScreen = effectiveView.screen;
      lastInLobby = inLobby;
      opts.onScreenChange?.(effectiveView.screen, inLobby);
    }
    const activeDialog: ShellDialog =
      effectiveView.screen === 'lobby' && previewPhase !== 'none' ? 'none' : state.activeDialog;
    if (activeDialog !== lastDialog) {
      lastDialog = activeDialog;
      opts.onDialogChange?.(activeDialog);
    }
    const curOverlay = state.screen === 'lobby' && previewPhase === 'playing' ? previewOverlay : state.activeOverlay;
    doc.getElementById(PLAY_IDS.toolbarInfo)?.classList?.toggle?.('active', curOverlay === PLAY_IDS.infoOverlay);
    if (curOverlay !== lastOverlay) {
      lastOverlay = curOverlay;
      opts.onOverlayChange?.(curOverlay);
    }
    opts.onHostControlsRender?.(
      Boolean(effectiveView.shown[PLAY_IDS.hostControls]),
      authoritativeMode ?? state.mode,
      authoritativeMode !== undefined,
    );
  };

  const render = (authoritativeMode?: ShellMode): void => {
    if (state.screen !== 'lobby' && inviteMenuOpen) setInviteMenuOpen(false);
    const view = shellView(state);
    if (state.screen === 'lobby' && previewPhase !== 'none') {
      const showingPreview = previewPhase === 'playing';
      const shown = {
        ...view.shown,
        [PLAY_IDS.overlay]: showingPreview && previewOverlayOpen,
        [PLAY_IDS.gameLoading]: previewPhase === 'loading',
        [PLAY_IDS.game]: showingPreview && !previewOverlayOpen,
        [PLAY_IDS.toolbar]: showingPreview,
        [PLAY_IDS.audioControls]: showingPreview,
        [PLAY_IDS.audioMuteBtn]: showingPreview,
        [PLAY_IDS.audioVolume]: showingPreview,
        [PLAY_IDS.infoOverlay]: showingPreview && previewOverlay === PLAY_IDS.infoOverlay,
        [PLAY_IDS.ingameRemap]: showingPreview && previewOverlay === PLAY_IDS.ingameRemap,
        [PLAY_IDS.moreDropdown]: showingPreview && previewOverlay === PLAY_IDS.moreDropdown,
        [PLAY_IDS.toolbarResetCombo]: showingPreview && state.role !== 'spectator',
        [PLAY_IDS.roomBtn]: showingPreview && latestAttemptId === 0,
        [PLAY_IDS.toolbarResync]: false,
        [PLAY_IDS.toolbarEnd]: false,
      };
      applyAndNotify({ ...view, screen: previewPhase, shown }, authoritativeMode);
      return;
    }
    applyAndNotify(view, authoritativeMode);
  };

  const resetPreview = (): void => void ([previewPhase, previewOverlayOpen, previewOverlay] = ['none', false, 'none']);

  const dispatch = (event: ShellEvent): ShellState => {
    if (event.type === 'CORE_READY' && state.screen === 'lobby' && previewPhase !== 'none')
      return ((previewPhase = 'playing'), render(), state);
    if (event.type === 'CORE_READY' && state.screen === 'gesture')
      return ((pendingCoreReadyWhileGesture = true), state);
    let effectiveEvent: ShellEvent = event;
    const isLocalPlayer = !lastIsWatchReceiver && state.role !== 'spectator';
    if (state.screen === 'loading' && isLocalPlayer) {
      const a = event.type === 'CORE_READY' && !gestureAcked ? opts.getAudioState?.() : null;
      if (a === 'suspended' || a === 'interrupted')
        [pendingCoreReadyWhileGesture, effectiveEvent] = [true, { type: 'NEED_GESTURE' }];
      else if (event.type === 'NEED_GESTURE' && opts.onGestureAudioUnlock) pendingCoreReadyWhileGesture = true;
    }
    if (state.screen === 'lobby' && previewPhase === 'playing') {
      if (event.type === 'OPEN_OVERLAY') return ((previewOverlay = event.overlay), render(), state);
      if (event.type === 'TOGGLE_OVERLAY')
        return ((previewOverlay = previewOverlay === event.overlay ? 'none' : event.overlay), render(), state);
      if (event.type === 'CLOSE_OVERLAY') return ((previewOverlay = 'none'), render(), state);
    }
    if (effectiveEvent.type === 'RETURN_TO_LOBBY' || effectiveEvent.type === 'FATAL_ERROR') {
      [pendingCoreReadyWhileGesture, gestureAcked] = [false, false];
      resetPreview();
    }
    const next = transitionShell(state, effectiveEvent);
    return ((state = next), render(), next);
  };

  const detach: Array<() => void> = [];
  const listenClick = (id: string, fn: () => void): void => {
    const el = doc.getElementById(id);
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener('click', fn);
    detach.push(() => el.removeEventListener('click', fn));
  };

  const isMoreOpen = (): boolean =>
    state.screen === 'lobby' && previewPhase === 'playing'
      ? previewOverlay === PLAY_IDS.moreDropdown
      : state.screen === 'playing' && state.activeOverlay === PLAY_IDS.moreDropdown;

  const copyInvite = (spectate: boolean, closeMore: boolean): void => {
    if (closeMore) dispatch({ type: 'CLOSE_OVERLAY' });
    else setInviteMenuOpen(false);
    if (!opts.origin || !opts.roomCode) return;
    let links: ReturnType<typeof buildInviteLinks>;
    try {
      links = buildInviteLinks(opts.origin, opts.roomCode, opts.sfuProvider);
    } catch {
      return;
    }
    const entry = spectate ? links.watch : links.play;
    const label = spectate ? 'Watch' : 'Play';
    void shareOrCopyInvite(entry, {
      doc,
      clipboard: opts.clipboard,
      onCopied: () => opts.onCopyStatus?.(`${label} link copied!`),
      onFallback: (fallbackUrl: string) => {
        dispatch({ type: 'recovery:clipboard-toast' });
        opts.onCopyStatus?.(`Copy ${label.toLowerCase()} link: ${fallbackUrl}`);
      },
    });
  };

  const requestHostLeave = (): void => {
    if (state.screen === 'playing' && state.role === 'host' && !soloRequested) {
      dispatch({ type: 'OPEN_DIALOG', dialog: PLAY_IDS.hostLeaveDialog });
      return;
    }
    onLeave?.();
    dispatch({ type: 'RETURN_TO_LOBBY' });
  };
  const endMatchClick = (): void => {
    dispatch({ type: 'CLOSE_OVERLAY' });
    if (state.screen === 'playing' && state.role === 'host' && !soloRequested) {
      if (opts.onEndMatch) opts.onEndMatch();
      else dispatch({ type: 'RETURN_TO_LOBBY' });
    }
  };
  listenClick(PLAY_IDS.toolbarLeave, requestHostLeave);
  listenClick(PLAY_IDS.toolbarEnd, () => {
    endMatchClick();
  });
  listenClick(PLAY_IDS.watchInsteadBtn, () => {
    if (opts.onWatchInstead) return opts.onWatchInstead();
    navigateToSpectate({
      origin: opts.origin,
      roomCode: opts.roomCode,
      sfuProvider: opts.sfuProvider,
      navigate: opts.navigate,
    });
  });

  const ackGesture = (): void => {
    if (state.screen !== 'gesture') return;
    gestureAcked = true;
    opts.onGestureAudioUnlock?.();
    const replayCoreReady = pendingCoreReadyWhileGesture;
    pendingCoreReadyWhileGesture = false;
    const nextAfterAck = dispatch({ type: 'GESTURE_ACK' });
    opts.onGestureAck?.();
    if (replayCoreReady && nextAfterAck.screen === 'loading') dispatch({ type: 'CORE_READY' });
  };
  listenClick(PLAY_IDS.gesturePrompt, ackGesture);
  const gestureEl = doc.getElementById(PLAY_IDS.gesturePrompt);
  if (gestureEl && typeof gestureEl.addEventListener === 'function') {
    const onGestureKeyDown = (ev: Event): void => {
      if (!('key' in ev) || (ev.key !== 'Enter' && ev.key !== ' ')) return;
      if ('preventDefault' in ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      ackGesture();
    };
    gestureEl.addEventListener('keydown', onGestureKeyDown);
    detach.push(() => gestureEl.removeEventListener('keydown', onGestureKeyDown));
  }
  listenClick(PLAY_IDS.toolbarMore, () => {
    dispatch({ type: 'TOGGLE_OVERLAY', overlay: PLAY_IDS.moreDropdown });
  });
  listenClick(PLAY_IDS.toolbarInfo, () => {
    dispatch({ type: 'TOGGLE_OVERLAY', overlay: PLAY_IDS.infoOverlay });
  });
  listenClick(PLAY_IDS.copyLink, () => {
    if (!doc.getElementById(PLAY_IDS.inviteMenu)) {
      copyInvite(false, false);
      return;
    }
    setInviteMenuOpen(!inviteMenuOpen);
  });
  listenClick(PLAY_IDS.invitePlay, () => copyInvite(false, false));
  listenClick(PLAY_IDS.inviteWatch, () => copyInvite(true, false));
  listenClick(PLAY_IDS.sharePlay, () => copyInvite(false, true));
  listenClick(PLAY_IDS.shareWatch, () => copyInvite(true, true));

  if (typeof doc.addEventListener === 'function') {
    const onDocKeyDown = (ev: Event): void => {
      if (!('key' in ev) || ev.key !== 'Escape') return;
      if (isMoreOpen()) dispatch({ type: 'CLOSE_OVERLAY' });
      if (inviteMenuOpen) setInviteMenuOpen(false);
    };
    const onDocClick = (ev: Event): void => {
      const target = ev.target;
      const inTarget = (el: HTMLElement | null): boolean =>
        el !== null &&
        (target === el ||
          (typeof Node !== 'undefined' &&
            target instanceof Node &&
            typeof el.contains === 'function' &&
            el.contains(target)));
      if (
        isMoreOpen() &&
        !inTarget(doc.getElementById(PLAY_IDS.toolbarMore)) &&
        !inTarget(doc.getElementById(PLAY_IDS.moreDropdown))
      ) {
        dispatch({ type: 'CLOSE_OVERLAY' });
      }
      if (
        inviteMenuOpen &&
        !inTarget(doc.getElementById(PLAY_IDS.copyLink)) &&
        !inTarget(doc.getElementById(PLAY_IDS.inviteMenu))
      ) {
        setInviteMenuOpen(false);
      }
    };
    doc.addEventListener('keydown', onDocKeyDown);
    doc.addEventListener('click', onDocClick);
    detach.push(() => {
      doc.removeEventListener?.('keydown', onDocKeyDown);
      doc.removeEventListener?.('click', onDocClick);
    });
  }

  setInviteMenuOpen(false);
  render();

  const syncFromRoomView = (view: RoomView, ownRomHashed: boolean): void => {
    const role: ShellRole =
      view.roomOwnerId === activePid ? 'host' : view.seats.some((s) => s.pid === activePid) ? 'guest' : 'spectator';
    const viewMode: ShellMode = gameModeToHostMode(view.mode);
    const preserveHostLobbyMode = role === 'host' && view.state === 'lobby' && state.screen === 'lobby';
    const connected = view.seats.filter((s) => s.pid !== null && s.connected);
    const readyCount = connected.filter((s) => s.romReady || (ownRomHashed && s.pid === activePid)).length;
    const romSharing =
      Boolean(view.romSharing) && view.mode !== 'streaming' && (!preserveHostLobbyMode || state.mode !== 'streaming');

    let next = transitionShell(state, { type: 'SET_ROLE', role });
    next = transitionShell(next, {
      type: 'SET_ROSTER',
      playerCount: connected.length,
      readyCount,
      ownRomHashed,
      romSharing,
    });
    if (view.attemptId !== latestAttemptId) gestureAcked = false;
    latestAttemptId = view.attemptId;
    if (view.state !== 'playing' || (rejectedAttemptId !== null && view.attemptId !== rejectedAttemptId)) {
      rejectedAttemptId = null;
    }
    if (
      view.state !== 'playing' &&
      (next.screen === 'playing' || next.screen === 'loading' || next.screen === 'gesture')
    ) {
      [pendingCoreReadyWhileGesture, gestureAcked] = [false, false];
      resetPreview();
      next = transitionShell(next, { type: 'RETURN_TO_LOBBY' });
    }
    if (!preserveHostLobbyMode) {
      next = transitionShell(next, { type: 'SET_MODE', mode: viewMode });
    }
    const isMatchHost = view.matchHostSlot !== null && view.seats[view.matchHostSlot]?.pid === activePid;
    const inAttempt = view.attemptSlots
      ? view.attemptSlots.some((slot) => view.seats[slot]?.pid === activePid)
      : view.seats.some((s) => s.pid === activePid);
    const isWatchReceiver = role === 'spectator' || !inAttempt || (view.mode === 'streaming' && !isMatchHost);
    lastIsWatchReceiver = isWatchReceiver;
    if (view.state === 'playing' && (ownRomHashed || isWatchReceiver) && rejectedAttemptId === null) {
      resetPreview();
      if (next.screen === 'lobby') {
        if (next.role !== 'host') next = transitionShell(next, { type: 'MATCH_STARTED' });
        else if (ownRomHashed) next = transitionShell(next, { type: 'START_CLICK' });
      }
    }
    state = next;
    render(preserveHostLobbyMode ? undefined : viewMode);
  };

  return {
    getState: () => state,
    setLocalPid(pid: string): void {
      activePid = pid;
    },
    dispatch,
    getPreviewPhase: () => previewPhase,
    isGameplayVisible: () =>
      state.screen === 'playing' || (state.screen === 'lobby' && previewPhase === 'playing' && !previewOverlayOpen),
    getActiveOverlay: () =>
      state.screen === 'lobby' && previewPhase === 'playing' ? previewOverlay : state.activeOverlay,
    setPreviewOverlayOpen(open: boolean): void {
      if (state.screen !== 'lobby' || previewPhase !== 'playing') return;
      previewOverlayOpen = open;
      render();
    },
    noteBootRejected(attemptId: number | null): void {
      rejectedAttemptId = attemptId;
      [pendingCoreReadyWhileGesture, gestureAcked] = [false, false];
      resetPreview();
      state = transitionShell(state, { type: 'RETURN_TO_LOBBY' });
      render();
    },
    noteBootRetry(latestView: RoomView | null): void {
      rejectedAttemptId = null;
      resetPreview();
      if (latestView?.state === 'playing') {
        syncFromRoomView(latestView, true);
      } else {
        render();
      }
    },
    noteOwnRom(ownRomHashed: boolean, latestView: RoomView | null): void {
      if (!ownRomHashed) return;
      rejectedAttemptId = null;
      if (latestView) {
        syncFromRoomView(latestView, ownRomHashed);
        return;
      }
      if (!soloRequested) {
        state = transitionShell(state, {
          type: 'SET_ROSTER',
          playerCount: Math.max(1, state.playerCount),
          readyCount: Math.max(1, state.readyCount),
          ownRomHashed: true,
          romSharing: state.romSharing,
        });
        render();
        return;
      }
      let next = transitionShell(state, {
        type: 'SET_ROSTER',
        playerCount: 1,
        readyCount: 1,
        ownRomHashed: true,
        romSharing: false,
      });
      if (next.screen === 'lobby') {
        next = transitionShell(next, { type: 'START_CLICK' });
      }
      state = next;
      render();
    },
    syncFromRoomView,
    dispose(): void {
      syncMoreDropdownPopover(doc.getElementById(PLAY_IDS.moreDropdown), false);
      for (const off of detach.splice(0)) off();
    },
  };
}
