import { PLAY_IDS } from './play-ids.ts';

export type ShellRecoveryEvent =
  | 'recovery:teardown-forced'
  | 'recovery:seal-timeout'
  | 'recovery:lockstep-absent-abort'
  | 'recovery:direct-fallback-sfu'
  | 'recovery:transfer-stall-cancel'
  | 'recovery:freeze-recover'
  | 'recovery:clipboard-toast'
  | 'recovery:ws-connect-timeout'
  | 'recovery:sfu-attach-timeout'
  | 'recovery:host-return-timeout';

export const PRIMARY_SCREENS = ['unsupported', 'lobby', 'loading', 'gesture', 'playing', 'error'] as const;
export type PrimaryScreen = (typeof PRIMARY_SCREENS)[number];

export const PRIMARY_SCREEN_ROOT_IDS = [
  PLAY_IDS.unsupportedBrowser,
  PLAY_IDS.overlay,
  PLAY_IDS.gameLoading,
  PLAY_IDS.gesturePrompt,
  PLAY_IDS.game,
  PLAY_IDS.errorMsg,
] as const;
export type PrimaryScreenRootId = (typeof PRIMARY_SCREEN_ROOT_IDS)[number];

export const HOST_ONLY_CONTROL_IDS = [
  PLAY_IDS.hostControls,
  PLAY_IDS.modeSelect,
  PLAY_IDS.optListed,
  PLAY_IDS.delayPicker,
  PLAY_IDS.rollbackOptions,
  PLAY_IDS.romSharingOptions,
  PLAY_IDS.earlyVideoOption,
  PLAY_IDS.startBtn,
  PLAY_IDS.toolbarEnd,
] as const;
export type HostOnlyControlId = (typeof HOST_ONLY_CONTROL_IDS)[number];

export type ShellRole = 'host' | 'guest' | 'spectator';
export type ShellMode = 'rollback' | 'classic' | 'streaming';
export type ShellDialog = 'none' | 'host-leave-dialog' | 'host-return-dialog' | 'training-consent-dialog';
export type ShellOverlay = 'none' | 'info-overlay' | 'ingame-remap' | 'more-dropdown';
export const SECONDARY_OVERLAY_IDS = [PLAY_IDS.infoOverlay, PLAY_IDS.ingameRemap, PLAY_IDS.moreDropdown] as const;
export type ShellBannerKey =
  | 'reconnecting'
  | 'matchRecovery'
  | 'hostWait'
  | 'desyncNotice'
  | 'matchSavePrompt'
  | 'unmutePrompt';

export interface ShellState {
  readonly screen: PrimaryScreen;
  readonly role: ShellRole;
  readonly mode: ShellMode;
  readonly playerCount: number;
  readonly readyCount: number;
  readonly ownRomHashed: boolean;
  readonly romSharing: boolean;
  readonly activeDialog: ShellDialog;
  readonly activeOverlay: ShellOverlay;
  readonly banners: Readonly<Record<ShellBannerKey, boolean>>;
}

export interface ShellInitOptions {
  readonly soloRequested?: boolean;
  readonly compatSupported?: boolean;
  readonly role?: ShellRole;
  readonly mode?: ShellMode;
}

export type ShellEvent =
  | { readonly type: 'COMPAT_UNSUPPORTED' }
  | { readonly type: 'SET_ROLE'; readonly role: ShellRole }
  | { readonly type: 'SET_MODE'; readonly mode: ShellMode }
  | {
      readonly type: 'SET_ROSTER';
      readonly playerCount: number;
      readonly readyCount: number;
      readonly ownRomHashed: boolean;
      readonly romSharing: boolean;
    }
  | { readonly type: 'START_CLICK' }
  | { readonly type: 'MATCH_STARTED' }
  | { readonly type: 'NEED_GESTURE' }
  | { readonly type: 'GESTURE_ACK' }
  | { readonly type: 'CORE_READY' }
  | { readonly type: 'RETURN_TO_LOBBY' }
  | { readonly type: 'FATAL_ERROR' }
  | { readonly type: 'OPEN_DIALOG'; readonly dialog: Exclude<ShellDialog, 'none'> }
  | { readonly type: 'CLOSE_DIALOG' }
  | { readonly type: 'TOGGLE_OVERLAY'; readonly overlay: Exclude<ShellOverlay, 'none'> }
  | { readonly type: 'OPEN_OVERLAY'; readonly overlay: Exclude<ShellOverlay, 'none'> }
  | { readonly type: 'CLOSE_OVERLAY' }
  | { readonly type: 'SET_BANNER'; readonly key: ShellBannerKey; readonly open: boolean }
  | { readonly type: ShellRecoveryEvent };

export type ShellEventType = ShellEvent['type'];

const SCREEN_TO_ROOT_ID = {
  unsupported: 'unsupported-browser',
  lobby: 'overlay',
  loading: 'game-loading',
  gesture: 'gesture-prompt',
  playing: 'game',
  error: 'error-msg',
} as const satisfies Record<PrimaryScreen, PrimaryScreenRootId>;

const EMPTY_BANNERS: Readonly<Record<ShellBannerKey, boolean>> = {
  reconnecting: false,
  matchRecovery: false,
  hostWait: false,
  desyncNotice: false,
  matchSavePrompt: false,
  unmutePrompt: false,
};

/**
 * Initial shell state; `?solo=1` and compat checks enter at the boundary (never by relaxing lobby Start).
 */
export function initShellState(opts: ShellInitOptions = {}): ShellState {
  const screen: PrimaryScreen =
    opts.compatSupported === false ? 'unsupported' : opts.soloRequested ? 'loading' : 'lobby';
  return {
    screen,
    role: opts.role ?? 'host',
    mode: opts.mode ?? 'rollback',
    playerCount: 1,
    readyCount: 0,
    ownRomHashed: false,
    romSharing: false,
    activeDialog: 'none',
    activeOverlay: 'none',
    banners: EMPTY_BANNERS,
  };
}

export interface StartButtonView {
  readonly enabled: boolean;
  readonly label: string;
}

/**
 * Exact lobby Start rule ported from `web/src/play/room-view.ts#startButton` (`playerCount`, `readyCount`,
 * `mode`, `romSharing`, `ownRomHashed`), gated additionally by host authority.
 */
export function computeStartButton(input: {
  readonly role: ShellRole;
  readonly playerCount: number;
  readonly readyCount: number;
  readonly mode: ShellMode;
  readonly romSharing: boolean;
  readonly ownRomHashed: boolean;
}): StartButtonView {
  if (input.role !== 'host' || input.playerCount < 1) return { enabled: false, label: 'Start Game' };
  if (!input.ownRomHashed) return { enabled: false, label: 'Checking your ROM…' };
  if (input.mode === 'streaming') {
    return input.playerCount < 2
      ? { enabled: false, label: 'Start Game (need 2+)' }
      : { enabled: true, label: 'Start Game' };
  }
  if (input.readyCount < input.playerCount && !input.romSharing) {
    return { enabled: false, label: `Waiting for ROMs (${input.readyCount}/${input.playerCount})` };
  }
  return { enabled: true, label: 'Start Game' };
}

export interface TransitionSpec {
  readonly from: PrimaryScreen;
  readonly event: ShellEventType;
  readonly to: PrimaryScreen;
  readonly guardLabel?: string;
  readonly guard?: (state: ShellState, event: ShellEvent) => boolean;
  readonly apply?: (state: ShellState, event: ShellEvent) => Partial<ShellState>;
}

const leavePlayingPatches = (): Partial<ShellState> => ({
  activeDialog: 'none',
  activeOverlay: 'none',
  banners: EMPTY_BANNERS,
});

const clampCount = (n: number, max: number): number => Math.max(0, Math.min(max, Math.trunc(n)));
const setRoleFor =
  (hostDialog: ShellDialog) =>
  (s: ShellState, e: ShellEvent): Partial<ShellState> =>
    e.type === 'SET_ROLE'
      ? { role: e.role, activeDialog: e.role !== 'host' && s.activeDialog === hostDialog ? 'none' : s.activeDialog }
      : {};
const applyBanner = (s: ShellState, e: ShellEvent): Partial<ShellState> =>
  e.type === 'SET_BANNER' ? { banners: { ...s.banners, [e.key]: e.open } } : {};
const clearBanner =
  (key: ShellBannerKey) =>
  (s: ShellState): Partial<ShellState> => ({ banners: { ...s.banners, [key]: false } });

export const SHELL_TRANSITIONS = [
  { from: 'lobby', event: 'COMPAT_UNSUPPORTED', to: 'unsupported', apply: leavePlayingPatches },
  { from: 'lobby', event: 'SET_ROLE', to: 'lobby', apply: setRoleFor('host-return-dialog') },
  { from: 'lobby', event: 'SET_MODE', to: 'lobby', apply: (_s, e) => (e.type === 'SET_MODE' ? { mode: e.mode } : {}) },
  {
    from: 'lobby',
    event: 'SET_ROSTER',
    to: 'lobby',
    apply: (_s, e) => {
      if (e.type !== 'SET_ROSTER') return {};
      const playerCount = clampCount(e.playerCount, 4);
      return {
        playerCount,
        readyCount: clampCount(e.readyCount, playerCount),
        ownRomHashed: e.ownRomHashed,
        romSharing: e.romSharing,
      };
    },
  },
  {
    from: 'lobby',
    event: 'START_CLICK',
    to: 'loading',
    guardLabel: 'host && startEnabled',
    guard: (s) => computeStartButton(s).enabled,
    apply: () => ({ activeDialog: 'none', banners: EMPTY_BANNERS }),
  },
  {
    from: 'lobby',
    event: 'MATCH_STARTED',
    to: 'loading',
    guardLabel: 'role !== host',
    guard: (s) => s.role !== 'host',
    apply: () => ({ activeDialog: 'none', banners: EMPTY_BANNERS }),
  },
  {
    from: 'lobby',
    event: 'OPEN_DIALOG',
    to: 'lobby',
    guardLabel: 'host-return or training-consent',
    guard: (_s, e) =>
      e.type === 'OPEN_DIALOG' && (e.dialog === 'training-consent-dialog' || e.dialog === 'host-return-dialog'),
    apply: (_s, e) => (e.type === 'OPEN_DIALOG' ? { activeDialog: e.dialog } : {}),
  },
  { from: 'lobby', event: 'CLOSE_DIALOG', to: 'lobby', apply: () => ({ activeDialog: 'none' }) },
  {
    from: 'lobby',
    event: 'SET_BANNER',
    to: 'lobby',
    guard: (_s, e) =>
      e.type === 'SET_BANNER' && (e.key === 'reconnecting' || e.key === 'desyncNotice' || e.key === 'matchSavePrompt'),
    apply: applyBanner,
  },
  { from: 'lobby', event: 'FATAL_ERROR', to: 'error', apply: leavePlayingPatches },
  { from: 'lobby', event: 'recovery:transfer-stall-cancel', to: 'lobby', apply: clearBanner('reconnecting') },
  { from: 'lobby', event: 'recovery:clipboard-toast', to: 'lobby' },
  { from: 'lobby', event: 'recovery:ws-connect-timeout', to: 'lobby', apply: clearBanner('reconnecting') },
  { from: 'lobby', event: 'recovery:sfu-attach-timeout', to: 'lobby', apply: clearBanner('reconnecting') },
  { from: 'lobby', event: 'recovery:host-return-timeout', to: 'lobby', apply: clearBanner('reconnecting') },
  { from: 'loading', event: 'NEED_GESTURE', to: 'gesture' },
  { from: 'loading', event: 'CORE_READY', to: 'playing', apply: () => ({ activeDialog: 'none' }) },
  { from: 'loading', event: 'RETURN_TO_LOBBY', to: 'lobby', apply: leavePlayingPatches },
  { from: 'loading', event: 'FATAL_ERROR', to: 'error', apply: leavePlayingPatches },
  {
    from: 'loading',
    event: 'SET_BANNER',
    to: 'loading',
    guard: (_s, e) => e.type === 'SET_BANNER' && e.key === 'reconnecting',
    apply: applyBanner,
  },
  { from: 'loading', event: 'recovery:teardown-forced', to: 'lobby', apply: leavePlayingPatches },
  { from: 'loading', event: 'recovery:direct-fallback-sfu', to: 'loading', apply: clearBanner('matchRecovery') },
  { from: 'loading', event: 'recovery:transfer-stall-cancel', to: 'lobby', apply: leavePlayingPatches },
  { from: 'loading', event: 'recovery:ws-connect-timeout', to: 'lobby', apply: leavePlayingPatches },
  { from: 'loading', event: 'recovery:sfu-attach-timeout', to: 'lobby', apply: leavePlayingPatches },
  { from: 'gesture', event: 'GESTURE_ACK', to: 'loading' },
  { from: 'gesture', event: 'RETURN_TO_LOBBY', to: 'lobby', apply: leavePlayingPatches },
  { from: 'gesture', event: 'FATAL_ERROR', to: 'error', apply: leavePlayingPatches },
  { from: 'playing', event: 'RETURN_TO_LOBBY', to: 'lobby', apply: leavePlayingPatches },
  { from: 'playing', event: 'FATAL_ERROR', to: 'error', apply: leavePlayingPatches },
  { from: 'playing', event: 'SET_ROLE', to: 'playing', apply: setRoleFor('host-leave-dialog') },
  {
    from: 'playing',
    event: 'OPEN_DIALOG',
    to: 'playing',
    guardLabel: 'host && host-leave-dialog',
    guard: (s, e) => e.type === 'OPEN_DIALOG' && e.dialog === 'host-leave-dialog' && s.role === 'host',
    apply: () => ({ activeDialog: 'host-leave-dialog', activeOverlay: 'none' }),
  },
  { from: 'playing', event: 'CLOSE_DIALOG', to: 'playing', apply: () => ({ activeDialog: 'none' }) },
  {
    from: 'playing',
    event: 'TOGGLE_OVERLAY',
    to: 'playing',
    guardLabel: 'activeDialog === none',
    guard: (s) => s.activeDialog === 'none',
    apply: (s, e) =>
      e.type === 'TOGGLE_OVERLAY' ? { activeOverlay: s.activeOverlay === e.overlay ? 'none' : e.overlay } : {},
  },
  { from: 'playing', event: 'CLOSE_OVERLAY', to: 'playing', apply: () => ({ activeOverlay: 'none' }) },
  { from: 'playing', event: 'recovery:clipboard-toast', to: 'playing' },
  {
    from: 'playing',
    event: 'SET_BANNER',
    to: 'playing',
    guard: (_s, e) => e.type === 'SET_BANNER' && e.key !== 'matchSavePrompt',
    apply: applyBanner,
  },
  { from: 'playing', event: 'recovery:teardown-forced', to: 'lobby', apply: leavePlayingPatches },
  { from: 'playing', event: 'recovery:seal-timeout', to: 'playing', apply: clearBanner('hostWait') },
  { from: 'playing', event: 'recovery:lockstep-absent-abort', to: 'lobby', apply: leavePlayingPatches },
  { from: 'playing', event: 'recovery:direct-fallback-sfu', to: 'playing', apply: clearBanner('matchRecovery') },
  { from: 'playing', event: 'recovery:freeze-recover', to: 'playing', apply: clearBanner('matchRecovery') },
  { from: 'playing', event: 'recovery:ws-connect-timeout', to: 'lobby', apply: leavePlayingPatches },
  { from: 'error', event: 'RETURN_TO_LOBBY', to: 'lobby', apply: leavePlayingPatches },
] as const satisfies readonly TransitionSpec[];

/** Pure closed-world transition step: returns unchanged state if no rule matches or guard rejects. */
export function transitionShell(state: ShellState, event: ShellEvent): ShellState {
  if (event.type === 'OPEN_OVERLAY') {
    return state.screen === 'playing' && state.activeDialog === 'none'
      ? { ...state, activeOverlay: event.overlay }
      : state;
  }
  for (const spec of SHELL_TRANSITIONS) {
    if (spec.from !== state.screen || spec.event !== event.type) continue;
    const rule: TransitionSpec = spec;
    if (rule.guard && !rule.guard(state, event)) continue;
    const patch = rule.apply ? rule.apply(state, event) : {};
    const resetOverlay = rule.to !== state.screen ? { activeOverlay: 'none' as const } : {};
    return { ...state, ...resetOverlay, ...patch, screen: rule.to };
  }
  return state;
}

function buildShown(state: ShellState, activePrimary: PrimaryScreenRootId) {
  const inLobby = state.screen === 'lobby';
  const inPlaying = state.screen === 'playing';
  const isHost = state.role === 'host';
  const hostLobby = inLobby && isHost;

  return {
    [PLAY_IDS.unsupportedBrowser]: activePrimary === PLAY_IDS.unsupportedBrowser,
    [PLAY_IDS.overlay]: activePrimary === PLAY_IDS.overlay,
    [PLAY_IDS.gameLoading]: activePrimary === PLAY_IDS.gameLoading,
    [PLAY_IDS.gesturePrompt]: activePrimary === PLAY_IDS.gesturePrompt,
    [PLAY_IDS.game]: activePrimary === PLAY_IDS.game,
    [PLAY_IDS.errorMsg]: activePrimary === PLAY_IDS.errorMsg,
    [PLAY_IDS.toolbar]: inPlaying,
    [PLAY_IDS.audioControls]: inPlaying,
    [PLAY_IDS.audioMuteBtn]: inPlaying,
    [PLAY_IDS.audioVolume]: inPlaying,
    [PLAY_IDS.hostControls]: hostLobby,
    [PLAY_IDS.modeSelect]: hostLobby,
    [PLAY_IDS.optListed]: hostLobby,
    [PLAY_IDS.delayPicker]: hostLobby,
    [PLAY_IDS.rollbackOptions]: hostLobby,
    [PLAY_IDS.romSharingOptions]: hostLobby,
    [PLAY_IDS.earlyVideoOption]: hostLobby,
    [PLAY_IDS.startBtn]: hostLobby,
    [PLAY_IDS.toolbarEnd]: inPlaying && isHost,
    [PLAY_IDS.toolbarResetCombo]: inPlaying && state.role !== 'spectator',
    [PLAY_IDS.toolbarResync]: inPlaying && state.mode !== 'streaming' && state.role !== 'spectator',
    [PLAY_IDS.roomBtn]: Boolean(false),
    [PLAY_IDS.guestStatus]: inLobby && !isHost,
    [PLAY_IDS.playerControls]: inLobby && state.role === 'guest',
    [PLAY_IDS.watchInsteadRow]: inLobby && state.role === 'guest',
    [PLAY_IDS.hostLeaveDialog]: inPlaying && state.activeDialog === PLAY_IDS.hostLeaveDialog,
    [PLAY_IDS.hostReturnDialog]: inLobby && state.activeDialog === PLAY_IDS.hostReturnDialog,
    [PLAY_IDS.trainingConsentDialog]: inLobby && state.activeDialog === PLAY_IDS.trainingConsentDialog,
    [PLAY_IDS.infoOverlay]: inPlaying && state.activeOverlay === PLAY_IDS.infoOverlay,
    [PLAY_IDS.ingameRemap]: inPlaying && state.activeOverlay === PLAY_IDS.ingameRemap,
    [PLAY_IDS.moreDropdown]: inPlaying && state.activeOverlay === PLAY_IDS.moreDropdown,
    [PLAY_IDS.toolbarCustomizeTouch]: state.role !== 'spectator',
    [PLAY_IDS.vgpVisibilitySelect]: state.role !== 'spectator',
    [PLAY_IDS.reconnectingBanner]: state.banners.reconnecting,
    [PLAY_IDS.matchRecoveryBanner]: inPlaying && state.banners.matchRecovery,
    [PLAY_IDS.hostWaitBanner]: inPlaying && state.banners.hostWait,
    [PLAY_IDS.desyncBanner]: (inLobby || inPlaying) && state.banners.desyncNotice,
    [PLAY_IDS.matchSaveBanner]: inLobby && state.banners.matchSavePrompt,
    [PLAY_IDS.unmuteBanner]: inPlaying && state.banners.unmutePrompt,
  } satisfies Record<string, boolean>;
}

export type ShellShownMap = ReturnType<typeof buildShown>;

export interface ShellViewModel {
  readonly screen: PrimaryScreen;
  readonly visiblePrimaryIds: readonly PrimaryScreenRootId[];
  readonly shown: ShellShownMap;
  readonly startButton: StartButtonView;
}

/** Invariant 5: at most one secondary chrome overlay is open, only in `playing` and never alongside a dialog. */
export function checkSecondaryChromeInvariant(state: ShellState, shown: ShellShownMap): boolean {
  const openCount = SECONDARY_OVERLAY_IDS.filter((id) => shown[id]).length;
  if (openCount > 1) return false;
  if (state.screen !== 'playing' && (state.activeOverlay !== 'none' || openCount > 0)) return false;
  if (state.activeDialog !== 'none' && openCount > 0) return false;
  return true;
}

/** Pure DOM view-model derived from `ShellState`. */
export function shellView(state: ShellState): ShellViewModel {
  const activePrimary = SCREEN_TO_ROOT_ID[state.screen];
  const visiblePrimaryIds = PRIMARY_SCREEN_ROOT_IDS.filter((id) => id === activePrimary);
  return {
    screen: state.screen,
    visiblePrimaryIds,
    shown: buildShown(state, activePrimary),
    startButton: computeStartButton(state),
  };
}
