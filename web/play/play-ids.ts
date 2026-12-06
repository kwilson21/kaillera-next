/**
 * Single source of truth for Play page DOM element IDs.
 *
 * Stage 1 Slice 2B-i centralizes today's `v2-*` IDs here so Slice 2B-ii can flip them to
 * production `/static/play.css` IDs in one place without hunting string literals across modules.
 */
export const PLAY_IDS = {
  // Stage & canvas
  stage: 'v2-stage',
  playCanvas: 'v2-play-canvas',

  // Overlay & room controls
  romOverlay: 'v2-rom-overlay',
  romDropzone: 'v2-rom-dropzone',
  roomId: 'v2-room-id',
  copyInviteBtn: 'v2-copy-invite-btn',
  startMatchBtn: 'v2-start-match-btn',
  leaveBtn: 'v2-leave-btn',
  roomBtn: 'v2-room-btn',
  statusLine: 'v2-status-line',

  // Room meta & seats
  phase: 'v2-phase',
  mode: 'v2-mode',
  delayReadout: 'v2-delay-readout',
  attemptId: 'v2-attempt-id',
  spectatorCount: 'v2-spectator-count',
  seatsList: 'v2-seats-list',

  // ROM picker & library
  romFileInput: 'v2-rom-file-input',
  cachedRomSelect: 'v2-cached-rom-select',
  cachedRomLoadBtn: 'v2-cached-rom-load-btn',

  // Match options & toolbar
  delaySelect: 'v2-delay-select',
  audioMuteBtn: 'v2-audio-mute-btn',
  audioVolume: 'v2-audio-volume',
  audioFlushBtn: 'v2-audio-flush-btn',
  perfReadout: 'v2-perf-readout',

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
