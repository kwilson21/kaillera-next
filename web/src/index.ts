import { CheckpointRecovery } from './checkpoint-recovery.ts';
import { CHECKPOINT_CAP, CHECKPOINT_MESSAGE } from './checkpoint-wire.ts';
import { createOwnerProofRelay } from './owner-proof-relay.ts';
import { openProof as openOwnerInputProof, captureAllowed as ownerInputCaptureAllowed } from './owner-proof.ts';
import { createRecoveryManager } from './recovery-delivery.ts';
import { createRecoveryTransferPool } from './recovery-transfer.ts';
/**
 * Entry point of the TypeScript core, bundled to web/static/dist/kn-core.js
 * and exposed to the plain-script pages as `window.KNCore`.
 */
import { Effect, Exit, Scope } from 'effect';
import { createEffectActor } from '@xstate/effect';
import { initialTransition, transition } from 'xstate';
import { addressMapFor } from './address-maps.ts';
import { bootTimedOut } from './boot.ts';
import { demo } from './demo/index.ts';
import * as ejs from './page/ejs-globals.ts';
import { decodeDesyncDigest } from './desync-digest.ts';
import { fieldsToFlag } from './desync-fields.ts';
import { lockstepStep } from './lockstep-wait.ts';
import { tickDue as rollbackTickDue, tickEligibleAt as rollbackTickEligibleAt } from './rollback-tick-pacing.ts';
import { canAlignHostStart, delayAtJoin, delayAtStart, guestStartStep, hostStartHoldMs } from './engine-start.ts';
import { cLogDrain, cLogDroppedSince, cLogTail } from './c-log-tail.ts';
import { audioTransition, hashPixels, measureCanvasHealth, screenshotCrop } from './diagnostics.ts';
import { installDiagnostics } from './page/diagnostics.ts';
import { decodeGamepadProfile } from './gamepad-profile.ts';
import { installGamepadManager } from './page/gamepad-manager.ts';
import { analogScale, axisSign, digitalSnap, gamepadDisplayName, normalizeAxis } from './gamepad-axes.ts';
import { captureFrame } from './desync-capture.ts';
import { framesToAskFor } from './input-ask.ts';
import { catchUpStep, tooOldStep } from './catch-up.ts';
import {
  MASK_LEAD,
  changeInEffect,
  fileIndex,
  lateChange,
  matchScheduled,
  rosterScheduled,
} from './controller-mask.ts';
import { MASK_CAP, canScheduleMask, createMaskSchedule, rosterMask } from './controller-mask-schedule.ts';
import { admissionFloor, cutTag, firstDiffering, NO_INPUT_TAKEN, rerunStep, wordSpan } from './removed-input.ts';
import { cutInputAt, encodeRosterCut, packInput, parseRosterCut } from './removed-input-wire.ts';
import { framesToSendAgain } from './input-resend.ts';
import { admittedLate, bridgeOffered, joinerHoldsOwnInput, legacyBootstrap } from './late-join-input-rule.ts';
import { keepsCoreSlot } from './peer-reset.ts';
import {
  collectLateJoinInputBridge,
  decodeLateJoinInputBridge,
  lateJoinBootProgress,
} from './late-join-input-bridge.ts';
import { digestFrame } from './desync-confirm.ts';
import { createRbCheckBook } from './rb-check-book.ts';
import { pairVerdict } from './rb-check.ts';
import { decodeInput, encodeInput, inputEqual, REPEATED_INPUT_HISTORY_CAP } from './input-wire.ts';
import {
  decodeGameEnded,
  decodeGameStarted,
  decodeJoinRoomAck,
  decodeRomSharingUpdated,
  decodeTokenMessage,
  decodeUsersUpdated,
} from './protocol.ts';
import { startAudio } from './page/audio.ts';
import { startCapture } from './page/capture.ts';
import { createGameplayQuality } from './page/gameplay-quality.ts';
import * as canvasCadence from './page/canvas-cadence.ts';
import { startFakePeer } from './page/fake-peer.ts';
import { menuAutopilot } from './page/menu-autopilot.ts';
import { rollbackTimeline } from './page/rollback-timeline.ts';
import { startSwitch2Usb } from './page/switch2-usb.ts';
import { startControllerSettings } from './page/controller-settings/panel.ts';
import { startVisionClient } from './page/vision-client.ts';
import { startContextualReset } from './page/contextual-reset.ts';
import { startResetCombo } from './page/reset-combo.ts';
import { startVirtualGamepad } from './page/virtual-gamepad/gamepad.ts';
import { checkPeerText, checkRelay } from './peer-protocol.ts';
import * as connect from './play/connect.ts';
import * as roomIdentity from './play/host-return.ts';
import * as hostReturnEffects from './play/host-return-effects.ts';
import { matchSave } from './match-save.ts';
import { startAfter, startEvery } from './poll.ts';
import { MatchReturn } from './play/match-return.ts';
import * as connectionNotices from './play/connection-notices.ts';
import { installShared } from './page/shared.ts';
import * as delay from './play/delay.ts';
import * as gameStart from './play/game-start.ts';
import { createNetworkQualityShadow } from './play/network-quality-shadow.ts';
import { configureNeuralPredictor } from './play/input-predictor.ts';
import { startInputTrainingConsent } from './play/training-consent.ts';
import { createInputTrainingCapture } from './play/training-capture.ts';
import { createDelayShadow } from './play/delay-recommendation.ts';
import { startEmulatorBoot } from './play/emulator-boot.ts';
import * as joinPlan from './play/join-plan.ts';
import { canRetryRoomIce, createRoomIceCache } from './play/room-ice.ts';
import * as mode from './play/mode.ts';
import * as menus from './play/menus.ts';
import * as notices from './play/notices.ts';
import * as observe from './play/observe.ts';
import * as remapWizard from './play/remap-wizard.ts';
import * as romTransfer from './play/rom-transfer.ts';
import * as roomView from './play/room-view.ts';
import { newStoredRom, openRomLibrary, romLibraryHtml } from './play/rom-library.ts';
import * as romIdentity from './play/rom-identity.ts';
import { escapeHtml, inviteUrl, roomClosedMessage, rosterToasts } from './play/room-text.ts';
import {
  formatRomSize,
  hashRom,
  hostRomFromData,
  hostRomIdentityKey,
  romFromArchive,
  romHashMismatch,
} from './play/rom.ts';
import { createConnectTracker, shouldResumeRomTransfer } from './reconnect.ts';
import { checkServerMessage, createBoundary, takeAck, takeServerMessage } from './socket-boundary.ts';
import { startLateJoinWait } from './late-join-wait.ts';
import { sendSessionLogKeepalive, sessionLogKeepaliveBody } from './session-log-keepalive.ts';
import { mayHandChunk, mayReceiveState, sendPaced, transferStillFor } from './sync-send.ts';
import {
  changesWatchedFrame,
  correctionOwed,
  delayOfStateAt,
  directFollowUpDue,
  directWatchIsStale,
  followUpIsUnneeded,
} from './sync-follow-up.ts';
import { recoveryStep } from './recovery-resync.ts';
import { hostGameConnected } from './host-game-link.ts';
import { rosterKey } from './peer-identity.ts';
import { createPeerConnection, PEER_TIMING, peerFacts } from './peer-connection.ts';
import { isOlderAttempt, newPageId, readAttemptId } from './attempt-id.ts';
import { createPeerDriver } from './peer-driver.ts';
import {
  disconnectDisposition,
  hasAttemptLeft,
  shouldInitiate,
  signalDisposition,
  staleHoldersOf,
} from './peer-signaling.ts';
import { installKNState } from './kn-state.ts';
import { reconcileRejoin, type RejoinVerdict } from './rejoin.ts';
import { startRejoin, type RejoinOptions, type RejoinOutcome } from './rejoin-attempt.ts';
import { rejoinMachine, RejoinResults, RejoinTransport, type RejoinedRoom } from './rejoin-machine.ts';
import { checkRelayed } from './relay.ts';
import {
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
} from './resync-request.ts';
import { meshHealTargets, rosterPeers } from './roster.ts';
import { classifyRunnerStep } from './runner-step.ts';
import { installSite, KNSite } from './site/index.ts';
import { installSafeStorage } from './site/storage.ts';
import { createStickDeadband } from './stick-deadband.ts';
import * as streamingAttempt from './streaming/attempt.ts';
import * as streamingInput from './streaming/input.ts';
import * as streamingReoffer from './streaming/reoffer.ts';
import { startLogUpload } from './streaming/session-log.ts';
import * as streamingRoster from './streaming/roster.ts';
import * as streamingSignal from './streaming/signal.ts';
import * as streamingVideo from './streaming/video.ts';
import { createSyncLogRing } from './sync-log-ring.ts';
import { createRomResumeAnswerer } from './rom-resume.ts';
import { heldAsLateJoiner } from './start-cohort.ts';
import {
  countedByStartGates,
  leavesOut,
  leavesOutUnreachable,
  behindTheStart,
  leftOutItself,
  missedLoadDeadline,
  rejoinsLate,
  startHasItsHost,
  startsAlone,
  takesLeftOut,
} from './start-group.ts';
import { sayUntilHeard, startDeadline } from './start-deadline.ts';
import { installDesyncDetector } from './page/desync-detector.ts';
import {
  LATE_JOIN_REPORT_AFTER_MS,
  sessionFlag,
  sessionMachine,
  Telemetry,
  type SessionCheck,
  type SessionReport,
  type SessionState,
} from './session.ts';

type ReportSink = (report: SessionReport) => void;
type SessionEvent = Parameters<Awaited<ReturnType<typeof startActor>>['send']>[0];

const startActor = (sink: ReportSink, scope: Scope.Scope, lateJoinReportAfterMs: number) =>
  Effect.runPromise(
    createEffectActor(sessionMachine, { input: { lateJoinReportAfterMs } }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(Telemetry, {
        report: (report) => Effect.sync(() => sink(report)),
      }),
    ),
  );

/**
 * The page's session: the lifecycle machine the page reads its state from.
 *
 * The page needs the state in the same tick as the event that changed it, and
 * the Effect actor processes events on a later one. So the state is kept
 * here with XState's pure `transition`, and the actor receives the same
 * events in the same order only to run the machine's effects (the stranded
 * late-joiner timer and its report). Events sent before the actor is up are
 * held for it and delivered in order.
 */
export const createSession = (
  sink: ReportSink,
  lateJoinReportAfterMs: number = LATE_JOIN_REPORT_AFTER_MS,
  /**
   * Called when a page that joined a match in play gets into it (running,
   * or let into its start). The page tells the server, which until then
   * counts this player as waiting and ends a match only waiting players
   * are left in (`match-joined`; specs/room_lifecycle.qnt,
   * anAbandonedMatchIsEnded).
   */
  onMatchJoined: (matchId: string) => void = () => undefined,
  onMatchChanged?: (matchId: string | null) => void,
) => {
  const scope = Effect.runSync(Scope.make());
  const ready = startActor(sink, scope, lateJoinReportAfterMs);
  let actor: Awaited<typeof ready> | undefined;
  const held: SessionEvent[] = [];
  void ready.then((a) => {
    actor = a;
    for (const event of held.splice(0)) a.send(event);
  });

  let [snapshot] = initialTransition(sessionMachine, { lateJoinReportAfterMs });
  const state = (): SessionState => snapshot.value;
  const gameOn = (): boolean => sessionFlag(state(), 'gameRunning');
  // The rejoin is its own machine (rejoin-machine.ts), run by an actor in
  // this session's scope. The session gives it the request of the current
  // connection, sends it the events it shares with the lifecycle machine,
  // and hears each finished rejoin's outcome.
  let rejoinOptions: RejoinOptions<RejoinedRoom> | null = null;
  let rejoinListener: ((outcome: RejoinOutcome<RejoinedRoom>) => void) | null = null;
  type RejoinEvent = Parameters<Awaited<typeof rejoinReady>['send']>[0];
  const rejoinReady = Effect.runPromise(
    createEffectActor(rejoinMachine).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(RejoinTransport, {
        options: () => {
          if (rejoinOptions === null) throw new Error('rejoin started with no request');
          return rejoinOptions;
        },
      }),
      Effect.provideService(RejoinResults, {
        deliver: (outcome) =>
          Effect.sync(() => {
            // A refusal ends the game in the lifecycle machine before the page hears of it.
            if (outcome.kind === 'dropped') send({ type: 'rejoinRefused' });
            rejoinListener?.(outcome);
          }),
      }),
    ),
  );
  let rejoinActor: Awaited<typeof rejoinReady> | undefined;
  const rejoinHeld: RejoinEvent[] = [];
  void rejoinReady.then((a) => {
    rejoinActor = a;
    for (const event of rejoinHeld.splice(0)) a.send(event);
  });
  const sendRejoin = (event: RejoinEvent): void => {
    if (rejoinActor) rejoinActor.send(event);
    else rejoinHeld.push(event);
  };

  // This page came into its match by joining one already in play.
  let joinedMidMatch = false;
  /** The match this page joined in play and is now in; null otherwise. */
  const joinedMatch = (): string | null =>
    joinedMidMatch && snapshot.value === 'running' ? snapshot.context.matchId : null;
  const send = (event: SessionEvent): void => {
    const before = joinedMatch();
    const previousId = snapshot.context.matchId;
    [snapshot] = transition(sessionMachine, snapshot, event);
    if (previousId !== snapshot.context.matchId) onMatchChanged?.(snapshot.context.matchId);
    if (snapshot.value === 'lobby') joinedMidMatch = false;
    else if (event.type === 'joined') joinedMidMatch = true;
    // A rejoin in flight belongs to the socket and the game it started
    // under; its machine leaves `rejoining` when either goes.
    if (event.type === 'socketDown') sendRejoin({ type: 'socketDown' });
    else if (snapshot.value === 'lobby') sendRejoin({ type: 'gameOver' });
    if (actor) actor.send(event);
    else held.push(event);
    const now = joinedMatch();
    if (now !== null && now !== before) onMatchJoined(now);
  };

  return {
    send,
    state,
    joinedMatch,
    gameOn,
    /**
     * One of the page's late-join questions, answered by the machine: is the
     * next engine start a late join (`lateJoin`), is the page waiting for a
     * ROM before it can late-join (`pendingLateJoin`).
     */
    flag: (name: SessionCheck): boolean => sessionFlag(state(), name),
    /** The signaling socket came back. */
    socketUp: (): void => send({ type: 'socketUp' }),
    /**
     * Take this page's place in the room back after its socket returned:
     * starts the rejoin machine (rejoin-machine.ts) with this connection's
     * request. Does nothing in the lobby, where there is no game to resume.
     * A newer call, a socket that drops again, or a game that ends takes the
     * machine out of `rejoining`, and that rejoin's outcome is then never
     * delivered. A refusal moves the lifecycle machine to the lobby
     * (`rejoinRefused`) before `onOutcome` hears of it, so the page only has
     * to clean up and join again; on `resumed` the page reports what the
     * room is doing with `rejoined`.
     */
    startRejoin: (
      options: RejoinOptions<RejoinedRoom>,
      onOutcome: (outcome: RejoinOutcome<RejoinedRoom>) => void,
    ): boolean => {
      const playing = gameOn();
      if (playing) {
        rejoinOptions = options;
        rejoinListener = onOutcome;
      }
      sendRejoin({ type: 'socketUp', gameOn: playing });
      return playing;
    },
    /**
     * The server acknowledged a rejoin after a socket drop. Moves the machine
     * if the page is out of step and says what the page must do about it.
     */
    rejoined: (room: { playing: boolean; matchId: string | null }): RejoinVerdict => {
      const verdict = reconcileRejoin(gameOn(), snapshot.context.matchId ?? '', room.playing, room.matchId ?? '');
      send({ type: 'rejoined', playing: room.playing, matchId: room.matchId });
      return verdict === 'gameEnded' || verdict === 'matchReplaced' ? verdict : 'keep';
    },
    stop: (): Promise<void> => Effect.runPromise(Scope.close(scope, Exit.void)),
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
  /** The per-peer connection machine (peer-connection.ts). The engine drives it, through `peerDriver`. */
  createPeerConnection,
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
    /** A start wait with a deadline, an Effect program (web/src/start-deadline.ts). */
    startDeadline,
    sayUntilHeard,
  },
  meshHealTargets,
  /** Which roster entries are this page's peers: never its own, by socket id, slot or player id (roster.ts, proved). */
  rosterPeers,
  normalizeAxis,
  peerFacts,
  peerTiming: PEER_TIMING,
  /** Which connection attempt a WebRTC signal belongs to (attempt-id.ts); both engines use it. */
  attemptId: { isOlderAttempt, newPageId, readAttemptId },
  /** The per-peer machine, driven from the rollback engine's events (peer-driver.ts). */
  peerDriver: { createPeerDriver },
  /** The guest's resync request rules (resync-request.ts); the rollback engine runs them observing. */
  recovery: {
    createRecoveryManager,
    createRecoveryTransferPool,
    createOwnerProofRelay,
    openOwnerInputProof,
    ownerInputCaptureAllowed,
  },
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
  /** The play and demo pages' own scripts (Stage 6); each is started by a small caller in web/static. */
  page: {
    menuAutopilot,
    rollbackTimeline,
    startAudio,
    startCapture,
    startSwitch2Usb,
    startControllerSettings,
    startVisionClient,
    startVirtualGamepad,
    startResetCombo,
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
    hostReturn: { ...roomIdentity, ...hostReturnEffects },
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
    observe,
    remapWizard,
    romTransfer,
    roomView,
    notices,
    menus,
  },
  /**
   * The streaming engine's decisions: web/static/netplay-streaming.js asks
   * these at each one and carries out the answer (the roster, signals, open
   * channels, input, capture, the encoder, the host's deadline to offer again).
   */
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
