/**
 * Shared Play page DOM element IDs and visibility writer.
 *
 * Lives in `web/site/` so `web/play/`, `web/ui/`, and `web/streaming/` can share
 * DOM tokens without bidirectional cross-package imports. Re-exported by
 * `web/play/play-ids.ts` and `web/play/dom-visibility.ts` for backward compatibility.
 */
export const PLAY_IDS = {
  // Stage, screens & canvas
  unsupportedBrowser: 'unsupported-browser',
  unsupportedDetail: 'unsupported-detail',
  unsupportedCopy: 'unsupported-copy',
  unsupportedWatch: 'unsupported-watch',
  gameLoading: 'game-loading',
  msBoot: 'ms-boot',
  gesturePrompt: 'gesture-prompt',
  game: 'game',
  errorMsg: 'error-msg',
  toolbar: 'toolbar',
  stage: 'v2-stage',
  playCanvas: 'v2-play-canvas',

  // Overlay & room controls
  overlay: 'overlay',
  playerNameInput: 'player-name-input',
  nameHint: 'name-hint',
  romDrop: 'rom-drop',
  romStatus: 'rom-status',
  romLibrary: 'rom-library',
  hostRomInfo: 'host-rom-info',
  romMismatch: 'rom-mismatch',
  romMismatchText: 'rom-mismatch-text',
  romMismatchChoose: 'rom-mismatch-choose',
  roomDisplay: 'room-display',
  copyLink: 'copy-link',
  inviteMenu: 'v2-invite-menu',
  invitePlay: 'v2-invite-play',
  inviteWatch: 'v2-invite-watch',
  hostControls: 'host-controls',
  modeSelect: 'mode-select',
  optListed: 'opt-listed',
  delayPicker: 'delay-picker',
  delayEffective: 'delay-effective',
  rollbackOptions: 'rollback-options',
  optResync: 'opt-resync',
  romSharingOptions: 'rom-sharing-options',
  optRomSharing: 'opt-rom-sharing',
  romSharingDisclaimer: 'rom-sharing-disclaimer',
  romSharingPrompt: 'rom-sharing-prompt',
  romAcceptBtn: 'rom-accept-btn',
  romTransferProgress: 'rom-transfer-progress',
  romProgressBar: 'rom-progress-bar',
  romProgressText: 'rom-progress-text',
  romTransferRetry: 'rom-transfer-retry',
  romTransferCancel: 'rom-transfer-cancel',
  classicModeHint: 'classic-mode-hint',
  startBtn: 'start-btn',
  overlaySettingsBtn: 'overlay-settings-btn',
  playerControls: 'player-controls',
  v2GuestAdvancedInfo: 'v2-guest-advanced-info',
  guestStatus: 'guest-status',
  leaveBtn: 'leave-btn',
  watchInsteadRow: 'watch-instead-row',
  watchInsteadBtn: 'watch-instead-btn',
  roomBtn: 'v2-room-btn',
  engineStatus: 'engine-status',

  // Dialogs, overlays & toolbar
  hostLeaveDialog: 'host-leave-dialog',
  confirmHostLeave: 'confirm-host-leave',
  hostReturnDialog: 'host-return-dialog',
  trainingConsentDialog: 'training-consent-dialog',
  trainingConsentSetting: 'training-consent-setting',
  trainingConsentStatus: 'training-consent-status',
  toolbarTrainingConsent: 'toolbar-training-consent',
  toolbarExportKrec: 'toolbar-export-krec',
  infoOverlay: 'info-overlay',
  infoHeader: 'info-header',
  infoStats: 'info-stats',
  infoPeers: 'info-peers',
  ingameRemap: 'ingame-remap',
  ingameRemapPrompt: 'ingame-remap-prompt',
  ingameRemapProgress: 'ingame-remap-progress',
  ingameRemapBack: 'ingame-remap-back',
  ingameRemapSkip: 'ingame-remap-skip',
  ingameRemapCancel: 'ingame-remap-cancel',
  toolbarRoom: 'toolbar-room',
  toolbarStatus: 'toolbar-status',
  toolbarLeave: 'toolbar-leave',
  toolbarMore: 'toolbar-more',
  moreDropdown: 'more-dropdown',
  toolbarInfo: 'toolbar-info',
  toolbarResync: 'toolbar-resync',
  toolbarFullscreen: 'toolbar-fullscreen',
  toolbarRemap: 'toolbar-remap',
  toolbarSettings: 'toolbar-settings',
  toolbarCustomizeTouch: 'v2-toolbar-customize-touch',
  vgpVisibilitySelect: 'v2-vgp-visibility',
  contextualReset: 'contextual-reset',
  toolbarLogs: 'toolbar-logs',
  dumpLogsBtn: 'dump-logs-btn',
  sharePlay: 'share-play',
  shareWatch: 'share-watch',
  toolbarEnd: 'toolbar-end',

  // Room meta & seats
  diagMeta: 'v2-diag-meta',
  phase: 'v2-phase',
  mode: 'v2-mode',
  delayReadout: 'v2-delay-readout',
  attemptId: 'v2-attempt-id',
  spectatorCount: 'v2-spectator-count',
  playerList: 'player-list',
  spectatorList: 'spectator-list',

  // Footer meta & actions
  knAbout: 'kn-about',
  knVersion: 'kn-version',

  // Lobby match history & .krec export
  matchHistory: 'v2-match-history',
  matchHistoryCount: 'v2-match-history-count',
  matchHistoryList: 'v2-match-history-list',
  matchHistoryEmpty: 'v2-match-history-empty',

  // ROM picker & library
  romFileInput: 'v2-rom-file-input',
  cachedRomRow: 'v2-cached-rom-row',
  cachedRomSelect: 'v2-cached-rom-select',
  cachedRomLoadBtn: 'v2-cached-rom-load-btn',

  // Match options & toolbar
  inputPredictorSetting: 'input-predictor-setting',
  optNeuralPrediction: 'opt-neural-prediction',
  delayAuto: 'delay-auto',
  delaySelect: 'delay-select',
  audioControls: 'v2-audio-controls',
  audioMuteBtn: 'v2-audio-mute-btn',
  audioVolume: 'v2-audio-volume',
  audioFlushBtn: 'v2-audio-flush-btn',
  perfReadout: 'v2-perf-readout',
  sfuOnlyOption: 'v2-sfu-only-option',
  optSfuOnly: 'opt-sfu-only',
  switch2ConnectBtn: 'switch2-connect-btn',
  switch2Status: 'switch2-status',
  lobbyGamepadBar: 'v2-lobby-gamepad-bar',
  lobbyGamepadText: 'v2-lobby-gamepad-text',
  lobbySwitch2Btn: 'v2-lobby-switch2-btn',
  lobbyGamepadSettingsBtn: 'v2-lobby-gamepad-settings-btn',
  optDiagnosticImages: 'opt-diagnostic-images',
  toolbarDiagnosticImages: 'toolbar-diagnostic-images',
  diagnosticImagesStatus: 'diagnostic-images-status',
  gamepadStatus: 'gamepad-status',
  gamepadIndicator: 'gamepad-indicator',
  gamepadControls: 'gamepad-controls',
  remapWizard: 'remap-wizard',
  remapPrompt: 'remap-prompt',
  remapProgress: 'remap-progress',
  remapBack: 'remap-back',
  remapSkip: 'remap-skip',
  remapCancel: 'remap-cancel',

  // Banners (recovery, notices, desync + 2-minute match-return)
  playNotices: 'play-notices',
  roomNotices: 'room-notices',
  hostReloadNotice: 'host-reload-notice',
  floatingNotices: 'floating-notices',
  toastContainer: 'toast-container',
  noticeAnnouncer: 'notice-announcer',
  reconnectingBanner: 'reconnecting-banner',
  reconnectingText: 'reconnecting-text',
  matchRecoveryBanner: 'match-recovery-banner',
  matchRecoveryText: 'match-recovery-text',
  hostWaitBanner: 'host-wait-banner',
  unmuteBanner: 'unmute-banner',
  desyncBanner: 'v2-desync-banner',
  desyncDetail: 'v2-desync-detail',
  manualResyncBtn: 'v2-manual-resync-btn',
  desyncDismissBtn: 'v2-desync-dismiss-btn',
  matchSaveBanner: 'v2-match-save-banner',
  matchSaveDetail: 'v2-match-save-detail',
  matchSaveResumeBtn: 'v2-match-save-resume-btn',
  matchSaveDiscardBtn: 'v2-match-save-discard-btn',
  stallBanner: 'v2-stall-banner',
  stallDetail: 'v2-stall-detail',
  stallRetryBtn: 'v2-stall-retry-btn',
  stallLobbyBtn: 'v2-stall-lobby-btn',

  // Mobile touch buttons
  touchBar: 'v2-touch-bar',
  touchA: 'v2-touch-a',
  touchB: 'v2-touch-b',
  touchZ: 'v2-touch-z',
  touchStart: 'v2-touch-start',
} as const;

export type PlayElementId = (typeof PLAY_IDS)[keyof typeof PLAY_IDS];

/** `#id` selector helper for `querySelector`. */
export function idSelector(id: PlayElementId): `#${PlayElementId}` {
  return `#${id}`;
}

export interface VisibilityTarget {
  hidden: boolean | string;
  classList?: {
    toggle(token: string, force?: boolean): boolean;
  };
}

/** Sole visibility writer across `web/play/`: syncs both `[hidden]` and prod `.hidden` class. */
export function setShown(el: VisibilityTarget | null | undefined, shown: boolean): void {
  if (!el) return;
  el.hidden = !shown;
  el.classList?.toggle('hidden', !shown);
}
