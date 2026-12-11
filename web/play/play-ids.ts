/**
 * Single source of truth for Play page DOM element IDs.
 *
 * Production `/static/play.css` IDs sit alongside classified v2 extras (`architectural`,
 * `debug-diagnostic`, `owner-gated-product`, `to-be-replaced`).
 */
export const PLAY_IDS = {
  // Stage, screens & canvas
  unsupportedBrowser: 'unsupported-browser',
  unsupportedDetail: 'unsupported-detail',
  unsupportedCopy: 'unsupported-copy',
  unsupportedWatch: 'unsupported-watch',
  gameLoading: 'game-loading',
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
  romMismatch: 'rom-mismatch',
  romMismatchText: 'rom-mismatch-text',
  romMismatchChoose: 'rom-mismatch-choose',
  roomDisplay: 'room-display',
  copyLink: 'copy-link',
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
  earlyVideoOption: 'early-video-option',
  optEarlyVideo: 'opt-early-video',
  classicModeHint: 'classic-mode-hint',
  startBtn: 'start-btn',
  playerControls: 'player-controls',
  guestStatus: 'guest-status',
  leaveBtn: 'leave-btn',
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
  infoOverlay: 'info-overlay',
  infoHeader: 'info-header',
  infoStats: 'info-stats',
  infoPeers: 'info-peers',
  ingameRemap: 'ingame-remap',
  toolbarRoom: 'toolbar-room',
  toolbarStatus: 'toolbar-status',
  toolbarLeave: 'toolbar-leave',
  toolbarMore: 'toolbar-more',
  moreDropdown: 'more-dropdown',
  toolbarInfo: 'toolbar-info',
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

  // Banners (recovery, notices, desync + 2-minute match-return)
  playNotices: 'play-notices',
  roomNotices: 'room-notices',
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
