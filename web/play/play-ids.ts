/**
 * Single source of truth for Play page DOM element IDs.
 *
 * Production `/static/play.css` IDs sit alongside classified v2 extras (`architectural`,
 * `debug-diagnostic`, `owner-gated-product`, `to-be-replaced`).
 */
export const PLAY_IDS = {
  // Stage & canvas
  game: 'game',
  toolbar: 'toolbar',
  stage: 'v2-stage',
  playCanvas: 'v2-play-canvas',

  // Overlay & room controls
  overlay: 'overlay',
  romDrop: 'rom-drop',
  roomDisplay: 'room-display',
  copyLink: 'copy-link',
  hostControls: 'host-controls',
  startBtn: 'start-btn',
  leaveBtn: 'leave-btn',
  roomBtn: 'v2-room-btn',
  engineStatus: 'engine-status',

  // Room meta & seats
  diagMeta: 'v2-diag-meta',
  phase: 'v2-phase',
  mode: 'v2-mode',
  delayReadout: 'v2-delay-readout',
  attemptId: 'v2-attempt-id',
  spectatorCount: 'v2-spectator-count',
  playerList: 'player-list',

  // ROM picker & library
  romFileInput: 'v2-rom-file-input',
  cachedRomRow: 'v2-cached-rom-row',
  cachedRomSelect: 'v2-cached-rom-select',
  cachedRomLoadBtn: 'v2-cached-rom-load-btn',

  // Match options & toolbar
  delayAuto: 'delay-auto',
  delaySelect: 'delay-select',
  audioControls: 'v2-audio-controls',
  audioMuteBtn: 'v2-audio-mute-btn',
  audioVolume: 'v2-audio-volume',
  audioFlushBtn: 'v2-audio-flush-btn',
  perfReadout: 'v2-perf-readout',
  sfuOnlyOption: 'v2-sfu-only-option',
  optSfuOnly: 'opt-sfu-only',

  // Banners (desync + 2-minute match-return)
  desyncBanner: 'v2-desync-banner',
  desyncDetail: 'v2-desync-detail',
  manualResyncBtn: 'v2-manual-resync-btn',
  desyncDismissBtn: 'v2-desync-dismiss-btn',
  matchSaveBanner: 'v2-match-save-banner',
  matchSaveDetail: 'v2-match-save-detail',
  matchSaveResumeBtn: 'v2-match-save-resume-btn',
  matchSaveDiscardBtn: 'v2-match-save-discard-btn',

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
