/**
 * Entry point of the TypeScript core, bundled to web/static/dist/kn-core.js
 * and exposed to the plain-script pages as `window.KNCore`.
 */
import { addressMapFor } from './address-maps.ts';
import {
  answerApplies,
  candidateApplies,
  isOlderAttempt,
  newPageId,
  offerApplies,
  readAttemptId,
  shouldOfferOnHeal,
  signalApplies,
} from './attempt-id.ts';
import { bootTimedOut } from './boot.ts';
import { cLogDrain, cLogDroppedSince, cLogTail } from './c-log-tail.ts';
import { catchUpStep, tooOldStep } from './catch-up.ts';
import { CheckpointRecovery } from './checkpoint-recovery.ts';
import { CHECKPOINT_CAP, CHECKPOINT_MESSAGE } from './checkpoint-wire.ts';
import { MASK_CAP, canScheduleMask, createMaskSchedule, rosterMask } from './controller-mask-schedule.ts';
import {
  MASK_LEAD,
  changeInEffect,
  fileIndex,
  lateChange,
  matchScheduled,
  rosterScheduled,
} from './controller-mask.ts';
import { demo } from './demo/index.ts';
import { captureFrame } from './desync-capture.ts';
import { digestFrame } from './desync-confirm.ts';
import { decodeDesyncDigest } from './desync-digest.ts';
import { fieldsToFlag } from './desync-fields.ts';
import { audioTransition, hashPixels, measureCanvasHealth, screenshotCrop } from './diagnostics.ts';
import { canAlignHostStart, delayAtJoin, delayAtStart, guestStartStep, hostStartHoldMs } from './engine-start.ts';
import { analogScale, axisSign, digitalSnap, gamepadDisplayName, normalizeAxis } from './gamepad-axes.ts';
import { decodeGamepadProfile } from './gamepad-profile.ts';
import { hostGameConnected } from './host-game-link.ts';
import { framesToAskFor } from './input-ask.ts';
import { framesToSendAgain } from './input-resend.ts';
import { decodeInput, encodeInput, inputEqual, REPEATED_INPUT_HISTORY_CAP } from './input-wire.ts';
import { installKNState } from './kn-state.ts';
import {
  collectLateJoinInputBridge,
  decodeLateJoinInputBridge,
  lateJoinBootProgress,
} from './late-join-input-bridge.ts';
import { admittedLate, bridgeOffered, joinerHoldsOwnInput, legacyBootstrap } from './late-join-input-rule.ts';
import { startLateJoinWait } from './late-join-wait.ts';
import { lockstepStep } from './lockstep-wait.ts';
import { matchSave } from './match-save.ts';
import { createOwnerProofRelay } from './owner-proof-relay.ts';
import { captureAllowed as ownerInputCaptureAllowed, openProof as openOwnerInputProof } from './owner-proof.ts';
import { startAudio } from './page/audio.ts';
import * as canvasCadence from './page/canvas-cadence.ts';
import { startCapture } from './page/capture.ts';
import { startContextualReset } from './page/contextual-reset.ts';
import { startControllerSettings } from './page/controller-settings/panel.ts';
import { installDesyncDetector } from './page/desync-detector.ts';
import { installDiagnostics } from './page/diagnostics.ts';
import * as ejs from './page/ejs-globals.ts';
import { startFakePeer } from './page/fake-peer.ts';
import { installGamepadManager } from './page/gamepad-manager.ts';
import { createGameplayQuality } from './page/gameplay-quality.ts';
import { menuAutopilot } from './page/menu-autopilot.ts';
import { rollbackTimeline } from './page/rollback-timeline.ts';
import { installShared } from './page/shared.ts';
import { startSwitch2Usb } from './page/switch2-usb.ts';
import { startVirtualGamepad } from './page/virtual-gamepad/gamepad.ts';
import { rosterKey } from './peer-identity.ts';
import { checkPeerText, checkRelay } from './peer-protocol.ts';
import { keepsCoreSlot } from './peer-reset.ts';
import {
  disconnectDisposition,
  hasAttemptLeft,
  shouldInitiate,
  signalDisposition,
  staleHoldersOf,
} from './peer-signaling.ts';
import * as connect from './play/connect.ts';
import * as connectionNotices from './play/connection-notices.ts';
import { createDelayShadow } from './play/delay-recommendation.ts';
import * as delay from './play/delay.ts';
import { startEmulatorBoot } from './play/emulator-boot.ts';
import * as gameStart from './play/game-start.ts';
import * as hostReturnEffects from './play/host-return-effects.ts';
import * as hostReturn from './play/host-return.ts';
import { configureNeuralPredictor } from './play/input-predictor.ts';
import * as joinPlan from './play/join-plan.ts';
import { MatchReturn } from './play/match-return.ts';
import * as menus from './play/menus.ts';
import * as mode from './play/mode.ts';
import { createNetworkQualityShadow } from './play/network-quality-shadow.ts';
import * as notices from './play/notices.ts';
import * as remapWizard from './play/remap-wizard.ts';
import * as romIdentity from './play/rom-identity.ts';
import { newStoredRom, openRomLibrary, romLibraryHtml } from './play/rom-library.ts';
import * as romTransfer from './play/rom-transfer.ts';
import {
  fnvRomHash,
  formatRomSize,
  hashRom,
  hostRomFromData,
  hostRomIdentityKey,
  romFromArchive,
  romHashMismatch,
} from './play/rom.ts';
import { canRetryRoomIce, createRoomIceCache } from './play/room-ice.ts';
import { escapeHtml, inviteUrl, roomClosedMessage, rosterToasts } from './play/room-text.ts';
import * as roomView from './play/room-view.ts';
import { createInputTrainingCapture } from './play/training-capture.ts';
import { startInputTrainingConsent } from './play/training-consent.ts';
import { startAfter, startEvery } from './poll.ts';
import {
  decodeGameEnded,
  decodeGameStarted,
  decodeJoinRoomAck,
  decodeRomSharingUpdated,
  decodeTokenMessage,
  decodeUsersUpdated,
} from './protocol.ts';
import { createRbCheckBook } from './rb-check-book.ts';
import { pairVerdict } from './rb-check.ts';
import { createConnectTracker, shouldResumeRomTransfer } from './reconnect.ts';
import { createRecoveryManager } from './recovery-delivery.ts';
import { recoveryStep } from './recovery-resync.ts';
import { createRecoveryTransferPool } from './recovery-transfer.ts';
import { startRejoin, type RejoinOptions, type RejoinOutcome } from './rejoin-attempt.ts';
import { createRejoinController, type RejoinedRoom } from './rejoin-machine.ts';
import { reconcileRejoin, type RejoinVerdict } from './rejoin.ts';
import { checkRelayed } from './relay.ts';
import { cutInputAt, encodeRosterCut, packInput, parseRosterCut } from './removed-input-wire.ts';
import { admissionFloor, cutTag, firstDiffering, NO_INPUT_TAKEN, rerunStep, wordSpan } from './removed-input.ts';
import {
  acknowledgesDeliveredPush,
  answersAnOlderRequest,
  endsRequest,
  escalationForHole,
  isLateAnswerBehind,
  keepsAwaitedAnswer,
  lateJoinLostHostStep,
  missedDeliveryStep,
  overdueAskStep,
  pushDeadlineStep,
  resyncDeadlineStep,
  transferReportApplies,
} from './resync-request.ts';
import { tickDue as rollbackTickDue, tickEligibleAt as rollbackTickEligibleAt } from './rollback-tick-pacing.ts';
import { createRomResumeAnswerer } from './rom-resume.ts';
import { meshHealTargets, rosterPeers } from './roster.ts';
import { classifyRunnerStep } from './runner-step.ts';
import { sendSessionLogKeepalive, sessionLogKeepaliveBody } from './session-log-keepalive.ts';
import {
  initialSessionSnapshot,
  LATE_JOIN_REPORT_AFTER_MS,
  sessionFlag,
  transitionSession,
  type SessionCheck,
  type SessionEvent,
  type SessionReport,
  type SessionState,
} from './session.ts';
import { installSite, KNSite } from './site/index.ts';
import { installSafeStorage } from './site/storage.ts';
import { checkServerMessage, createBoundary, takeAck, takeServerMessage } from './socket-boundary.ts';
import { heldAsLateJoiner } from './start-cohort.ts';
import { sayUntilHeard, startDeadline } from './start-deadline.ts';
import {
  behindTheStart,
  countedByStartGates,
  leavesOut,
  leavesOutUnreachable,
  leftOutItself,
  missedLoadDeadline,
  rejoinsLate,
  startHasItsHost,
  startsAlone,
  takesLeftOut,
} from './start-group.ts';
import { createStickDeadband } from './stick-deadband.ts';
import * as streamingAttempt from './streaming/attempt.ts';
import * as streamingInput from './streaming/input.ts';
import * as streamingReoffer from './streaming/reoffer.ts';
import * as streamingRoster from './streaming/roster.ts';
import { startLogUpload } from './streaming/session-log.ts';
import * as streamingSignal from './streaming/signal.ts';
import * as streamingVideo from './streaming/video.ts';
import {
  changesWatchedFrame,
  correctionOwed,
  delayOfStateAt,
  directFollowUpDue,
  directWatchIsStale,
  followUpIsUnneeded,
} from './sync-follow-up.ts';
import { createSyncLogRing } from './sync-log-ring.ts';
import { mayHandChunk, mayReceiveState, sendPaced, transferStillFor } from './sync-send.ts';

type ReportSink = (report: SessionReport) => void;

/**
 * The page's session: synchronous lifecycle machine plus one timer for the
 * stranded late-joiner report and the rejoin controller.
 */
export const createSession = (
  sink: ReportSink,
  lateJoinReportAfterMs: number = LATE_JOIN_REPORT_AFTER_MS,
  onMatchJoined: (matchId: string) => void = () => undefined,
  onMatchChanged?: (matchId: string | null) => void,
) => {
  let snapshot = initialSessionSnapshot(lateJoinReportAfterMs);
  let stopped = false;
  let strandedTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStrandedTimer = (): void => {
    if (strandedTimer !== null) {
      clearTimeout(strandedTimer);
      strandedTimer = null;
    }
  };

  const state = (): SessionState => snapshot.value;
  const gameOn = (): boolean => sessionFlag(state(), 'gameRunning');

  let rejoinOptions: RejoinOptions<RejoinedRoom> | null = null;
  let rejoinListener: ((outcome: RejoinOutcome<RejoinedRoom>) => void) | null = null;

  const rejoinController = createRejoinController({
    options: () => {
      if (rejoinOptions === null) throw new Error('rejoin started with no request');
      return rejoinOptions;
    },
    deliver: (outcome) => {
      if (stopped) return;
      if (outcome.kind === 'dropped') send({ type: 'rejoinRefused' });
      rejoinListener?.(outcome);
    },
  });

  let joinedMidMatch = false;
  const joinedMatch = (): string | null =>
    joinedMidMatch && snapshot.value === 'running' ? snapshot.context.matchId : null;

  const send = (event: SessionEvent): void => {
    if (stopped) return;
    const before = joinedMatch();
    const prevValue = snapshot.value;
    const previousId = snapshot.context.matchId;
    snapshot = transitionSession(snapshot, event);

    if (previousId !== snapshot.context.matchId) onMatchChanged?.(snapshot.context.matchId);

    if (prevValue !== 'lateJoinSyncing' && snapshot.value === 'lateJoinSyncing') {
      clearStrandedTimer();
      strandedTimer = setTimeout(() => {
        strandedTimer = null;
        if (!stopped && snapshot.value === 'lateJoinSyncing') {
          sink({ type: 'late-join-stranded', matchId: snapshot.context.matchId });
        }
      }, snapshot.context.lateJoinReportAfterMs);
    } else if (prevValue === 'lateJoinSyncing' && snapshot.value !== 'lateJoinSyncing') {
      clearStrandedTimer();
    }

    if (snapshot.value === 'lobby') joinedMidMatch = false;
    else if (event.type === 'joined') joinedMidMatch = true;

    if (event.type === 'socketDown') rejoinController.send({ type: 'socketDown' });
    else if (snapshot.value === 'lobby') rejoinController.send({ type: 'gameOver' });

    const now = joinedMatch();
    if (now !== null && now !== before) onMatchJoined(now);
  };

  return {
    send,
    state,
    joinedMatch,
    /** A game is on for this page: it is anywhere but the lobby or waitingForHost. */
    gameOn,
    /**
     * One of the page's late-join questions, answered by the machine: is the
     * next engine start a late join (`lateJoin`), is the page waiting for a
     * ROM before it can late-join (`pendingLateJoin`).
     */
    flag: (name: SessionCheck): boolean => sessionFlag(state(), name),
    /** The signaling socket came back. */
    socketUp: (): void => send({ type: 'socketUp' }),
    /** Take this page's place in the room back after its socket returned. */
    startRejoin: (
      options: RejoinOptions<RejoinedRoom>,
      onOutcome: (outcome: RejoinOutcome<RejoinedRoom>) => void,
    ): boolean => {
      const playing = gameOn();
      if (playing) {
        rejoinOptions = options;
        rejoinListener = onOutcome;
      }
      rejoinController.send({ type: 'socketUp', gameOn: playing });
      return playing;
    },
    /** The server acknowledged a rejoin after a socket drop. */
    rejoined: (room: { playing: boolean; matchId: string | null }): RejoinVerdict => {
      const verdict = reconcileRejoin(gameOn(), snapshot.context.matchId ?? '', room.playing, room.matchId ?? '');
      send({ type: 'rejoined', playing: room.playing, matchId: room.matchId });
      return verdict === 'gameEnded' || verdict === 'matchReplaced' ? verdict : 'keep';
    },
    stop: (): Promise<void> => {
      stopped = true;
      clearStrandedTimer();
      rejoinController.stop();
      return Promise.resolve();
    },
  };
};

export const KNCore = {
  canvasCadence,
  createGameplayQuality,
  rollbackTickDue,
  rollbackTickEligibleAt,
  canAlignHostStart,
  hostStartHoldMs,
  matchSave,
  startAfter,
  startEvery,
  checkpoint: { CheckpointRecovery, CHECKPOINT_CAP, CHECKPOINT_MESSAGE },
  analogScale,
  audioTransition,
  axisSign,
  bootTimedOut,
  classifyRunnerStep,
  addressMapFor,
  captureFrame,
  /** A host state from before this guest's frame: apply, catch up or refuse it, and what then (catch-up.ts, proved). */
  catchUp: { catchUpStep, tooOldStep },
  /**
   * The controller-present mask by frame: a roster's mask takes effect at its
   * roster frame + MASK_LEAD on every page (controller-mask.ts, proved;
   * specs/controller_mask.qnt).
   */
  controllerMask: {
    MASK_LEAD,
    MASK_CAP,
    changeInEffect,
    fileIndex,
    lateChange,
    matchScheduled,
    rosterScheduled,
    canScheduleMask,
    createMaskSchedule,
    rosterMask,
  },
  /**
   * A removed player's input: neutral from the host's roster frame on every
   * page, the host's inputs below it, and a page that ran otherwise runs
   * again (removed-input.ts, proved; specs/removed_input.qnt).
   */
  removedInput: {
    NO_INPUT_TAKEN,
    admissionFloor,
    cutTag,
    firstDiffering,
    rerunStep,
    wordSpan,
    cutInputAt,
    encodeRosterCut,
    packInput,
    parseRosterCut,
  },
  /**
   * Around a join every page applies the same input for every slot: no
   * placeholder and no held window but the joiner's own, derived from the
   * host's roster frame (late-join-input-rule.ts, proved;
   * specs/late_join_input_agreement.qnt).
   */
  lateJoinInput: { admittedLate, bridgeOffered, joinerHoldsOwnInput, legacyBootstrap },
  /**
   * Whether a peer's reset keeps the C engine's slot: the same player goes on
   * in the same slot, so its late real inputs are still checked against what
   * this page predicted (peer-reset.ts, proved; specs/reconnect_inputs.qnt,
   * reconnect_history).
   */
  peerReset: { keepsCoreSlot },
  framesToAskFor,
  framesToSendAgain,
  collectLateJoinInputBridge,
  lateJoinBootProgress,
  decodeLateJoinInputBridge,
  checkRelayed,
  createConnectTracker,
  createSession,
  createStickDeadband,
  createSyncLogRing,
  decodeDesyncDigest,
  decodeGamepadProfile,
  decodeInput,
  desyncFieldsToFlag: fieldsToFlag,
  digitalSnap,
  encodeInput,
  repeatedInputHistoryCap: REPEATED_INPUT_HISTORY_CAP,
  gamepadDisplayName,
  hashPixels,
  inputEqual,
  /** Lockstep mode: what a tick does while an input is missing (web/src/lockstep-wait.ts). */
  lockstepStep,
  /** What a guest does while it waits for the host's delay and start frame (web/src/engine-start.ts, specs/engine_start.qnt). */
  guestStartStep,
  /** The delay a match runs at once a player joins it: its first player moves a match at 0 to a match delay (web/src/engine-start.ts). */
  delayAtJoin,
  delayAtStart,
  /** The part of the C engine's debug log not yet drained; a buffer shorter than what was drained is a new one (web/src/c-log-tail.ts). */
  cLogTail,
  /** What one drain of the C log sends, and whether it empties the buffer (web/src/c-log-tail.ts). */
  cLogDrain,
  /** Lines the C log dropped since the last drain (web/src/c-log-tail.ts). */
  cLogDroppedSince,
  measureCanvasHealth,
  digestFrame,
  /** RB-CHECK: the rollback engine's cross-peer check of confirmed gameplay hashes (web/src/rb-check.ts, specs/rb_check.qnt). */
  rbCheck: { createBook: createRbCheckBook, pairVerdict },
  createRomResumeAnswerer,
  disconnectDisposition,
  hasAttemptLeft,
  heldAsLateJoiner,
  /** Who a page waits for before its match runs (web/src/start-group.ts, specs/start_group.qnt). */
  startGroup: {
    countedByStartGates,
    leavesOut,
    startsAlone,
    takesLeftOut,
    leftOutItself,
    leavesOutUnreachable,
    behindTheStart,
    missedLoadDeadline,
    rejoinsLate,
    startHasItsHost,
    startDeadline,
    sayUntilHeard,
  },
  meshHealTargets,
  /** Which roster entries are this page's peers: never its own, by socket id, slot or player id (roster.ts, proved). */
  rosterPeers,
  normalizeAxis,
  /** Pure `attemptId` guard for WebRTC signaling (attempt-id.ts); both engines use it. */
  attemptId: {
    isOlderAttempt,
    newPageId,
    readAttemptId,
    offerApplies,
    answerApplies,
    candidateApplies,
    signalApplies,
    shouldOfferOnHeal,
  },
  recovery: {
    createRecoveryManager,
    createRecoveryTransferPool,
    createOwnerProofRelay,
    openOwnerInputProof,
    ownerInputCaptureAllowed,
  },
  /** The guest's resync request rules (resync-request.ts). */
  resyncRequest: {
    answersAnOlderRequest,
    endsRequest,
    isLateAnswerBehind,
    keepsAwaitedAnswer,
    lateJoinLostHostStep,
    overdueAskStep,
    pushDeadlineStep,
    escalationForHole,
    transferReportApplies,
    acknowledgesDeliveredPush,
    missedDeliveryStep,
    resyncDeadlineStep,
  },
  rosterKey,
  hostGameConnected,
  screenshotCrop,
  shouldInitiate,
  signalDisposition,
  staleHoldersOf,
  startLateJoinWait,
  sendSessionLogKeepalive,
  sessionLogKeepaliveBody,
  /** The host's resync state, a chunk at a time (sync-send.ts). */
  syncSend: { mayHandChunk, mayReceiveState, sendPaced, transferStillFor },
  /** Whether the host's follow-up to an unconfirmed answer is needed (sync-follow-up.ts). */
  syncFollowUp: {
    changesWatchedFrame,
    correctionOwed,
    delayOfStateAt,
    directFollowUpDue,
    directWatchIsStale,
    followUpIsUnneeded,
  },
  recoveryResync: { recoveryStep },
  startRejoin,
  shouldResumeRomTransfer,
  /** The demo page's own logic, moving here from web/static/demo.js piece by piece. */
  demo,
  ejs,
  /** The play and demo pages' own scripts; each is started by a small caller in web/static. */
  page: {
    menuAutopilot,
    rollbackTimeline,
    startAudio,
    startCapture,
    startSwitch2Usb,
    startControllerSettings,
    startVirtualGamepad,
    startContextualReset,
    startFakePeer,
  },
  /** What these pages share with the front page; the same object is `window.KNSite` on both. */
  site: KNSite,
  /** The play page's own logic, moving here from web/static/play.js piece by piece. */
  play: {
    escapeHtml,
    inviteUrl,
    roomClosedMessage,
    rosterToasts,
    formatRomSize,
    fnvRomHash,
    hashRom,
    hostRomFromData,
    hostRomIdentityKey,
    romFromArchive,
    romHashMismatch,
    romIdentity,
    newStoredRom,
    openRomLibrary,
    romLibraryHtml,
    delay,
    createDelayShadow,
    connect,
    hostReturn: { ...hostReturn, ...hostReturnEffects },
    MatchReturn,
    connectionNotices,
    joinPlan,
    canRetryRoomIce,
    createRoomIceCache,
    mode,
    gameStart,
    configureNeuralPredictor,
    createNetworkQualityShadow,
    startInputTrainingConsent,
    createInputTrainingCapture,
    startEmulatorBoot,
    remapWizard,
    romTransfer,
    roomView,
    notices,
    menus,
  },
  /** The streaming engine's decisions. */
  streaming: {
    ...streamingRoster,
    ...streamingSignal,
    ...streamingAttempt,
    ...streamingReoffer,
    startLogUpload,
    ...streamingInput,
    ...streamingVideo,
  },
  protocol: {
    decodeUsersUpdated,
    decodeGameStarted,
    decodeGameEnded,
    decodeJoinRoomAck,
    decodeRomSharingUpdated,
    decodeTokenMessage,
    checkServerMessage,
    checkPeerText,
    checkRelay,
    createBoundary,
    takeServerMessage,
    takeAck,
  },
};

declare global {
  interface Window {
    KNCore?: typeof KNCore;
  }
}

if (typeof window !== 'undefined') {
  window.KNCore = KNCore;
  // First: KNState, built next, carries the storage helpers.
  installSafeStorage();
  installKNState(window);
  installShared();
  installGamepadManager();
  installDiagnostics();
  installDesyncDetector();
  installSite();
}
